using System;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;

namespace PlayLink
{
    // One outbound loopback connection per authorized session. No listening
    // socket, user-supplied host, or remote Editor commands.
    internal sealed class Link : IGameStream
    {
#pragma warning disable CS0649 // Populated by JsonUtility.
        [Serializable] sealed class Config
        {
            public int port, fps, quality, maxEdge;
            public bool flipY;
            public string key, mode;

            public bool IsValid()
            {
                if (port < 1 || port > 65535 || key == null || key.Length != 64 ||
                    (mode != "touch" && mode != "view") || fps < 1 || fps > 60 ||
                    quality < 10 || quality > 95 || maxEdge < 256 || maxEdge > 1920)
                    return false;
                foreach (char c in key)
                    if (!(c >= '0' && c <= '9' || c >= 'a' && c <= 'f')) return false;
                return true;
            }
        }

        [Serializable] sealed class Message
        {
            public string type, phase;
            public int id;
            public float x, y;
            public bool active;
        }
#pragma warning restore CS0649

        static Link current;
        readonly string authorization;
        readonly bool allowTouch;
        readonly TcpClient client = new TcpClient(AddressFamily.InterNetwork) { NoDelay = true };
        readonly ConcurrentQueue<string> messages = new ConcurrentQueue<string>();
        volatile bool watching, closed;
        int queued;
        NetworkStream stream;
        FramePump pump;
        RemoteInput input;

        Link(string json, Config config)
        {
            authorization = json;
            allowTouch = config.mode == "touch";
        }

        bool Authorized => !closed && authorization == PlayLinkSession.ConfigJson;
        public static bool IsRunning => current != null && current.pump && current.Authorized;

        public static bool Start()
        {
            if (IsRunning) return true;
            Stop();
            string json = PlayLinkSession.ConfigJson;
            if (!Application.isPlaying || string.IsNullOrEmpty(json)) return false;
            try
            {
                var config = JsonUtility.FromJson<Config>(json);
                if (config == null || !config.IsValid()) return false;
                var link = current = new Link(json, config);
                link.pump = FramePump.Create(link, config.fps, config.maxEdge, config.quality, config.flipY);
                _ = link.ReceiveAsync(config, link.pump.Lifetime);
                return true;
            }
            catch (Exception)
            {
                // Do not log the authorization string or parser diagnostics.
                Stop();
                return false;
            }
        }

        public static void Stop()
        {
            var link = current;
            current = null;
            if (link == null) return;
            if (link.pump) link.pump.Shutdown();
            else link.Dispose();
        }

        public bool Tick()
        {
            if (!Authorized) return false;
            if (EditorApplication.isPaused) input?.Reset();
            for (int n = 0; n < 128 && messages.TryDequeue(out string line); ++n)
            {
                Interlocked.Decrement(ref queued);
                var msg = JsonUtility.FromJson<Message>(line);
                if (msg == null) continue;
                if (msg.type == "watch")
                {
                    watching = msg.active;
                    if (!watching) input?.Reset();
                }
                else if (msg.type == "reset") input?.Reset();
                else if (msg.type == "pointer" && allowTouch && watching && !EditorApplication.isPaused)
                {
                    if (input == null && msg.phase == "down") input = new RemoteInput();
                    input?.Apply(msg.id, msg.phase, msg.x, msg.y);
                }
            }
            return true;
        }

        public bool WantsFrame => watching && Authorized;

        // Socket continuations never access Unity objects. Closing the TCP client
        // also interrupts outstanding reads on platforms without token support.
        async Task ReceiveAsync(Config config, CancellationToken token)
        {
            try
            {
                await client.ConnectAsync(IPAddress.Loopback, config.port).ConfigureAwait(false);
                stream = client.GetStream();
                await WritePacketAsync(Encoding.ASCII.GetBytes(config.key), token).ConfigureAwait(false);

                byte[] chunk = new byte[2048], line = new byte[512];
                int length = 0;
                while (!closed && !token.IsCancellationRequested)
                {
                    int size = await stream.ReadAsync(chunk, 0, chunk.Length, token).ConfigureAwait(false);
                    if (size == 0) break;
                    for (int i = 0; i < size; ++i)
                    {
                        if (chunk[i] == '\n')
                        {
                            if (Interlocked.Increment(ref queued) > 256) return;
                            messages.Enqueue(Encoding.UTF8.GetString(line, 0, length));
                            length = 0;
                        }
                        else if (length == line.Length) return;
                        else line[length++] = chunk[i];
                    }
                }
            }
            catch (Exception) { /* Socket closed or relay unavailable. */ }
            finally { Disconnect(); }
        }

        public async Task SendAsync(byte[] jpeg, CancellationToken token)
        {
            if (closed || !watching || token.IsCancellationRequested) return;
            try { await WritePacketAsync(jpeg, token).ConfigureAwait(false); }
            catch (Exception) { Disconnect(); }
        }

        async Task WritePacketAsync(byte[] data, CancellationToken token)
        {
            byte[] length = BitConverter.GetBytes(IPAddress.HostToNetworkOrder(data.Length));
            await stream.WriteAsync(length, 0, length.Length, token).ConfigureAwait(false);
            await stream.WriteAsync(data, 0, data.Length, token).ConfigureAwait(false);
        }

        void Disconnect()
        {
            closed = true;
            client.Close();
        }

        public void Dispose()
        {
            if (current == this) current = null;
            Disconnect();
            input?.Dispose();
            input = null;
        }
    }
}

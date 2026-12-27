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
            public bool flipY, audio;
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
            public int id, fps, maxEdge, quality;
            public float x, y;
            public bool active;
        }
#pragma warning restore CS0649

        static Link current;
        readonly string authorization;
        readonly bool allowTouch, allowAudio;
        readonly TcpClient client = new TcpClient(AddressFamily.InterNetwork) { NoDelay = true };
        readonly ConcurrentQueue<(string json, int generation)> messages = new ConcurrentQueue<(string, int)>();
        readonly SemaphoreSlim writer = new SemaphoreSlim(1, 1);
        volatile bool watching, closed, paused;
        int queued, generation, sentGeneration = -1;
        NetworkStream stream;
        FramePump pump;
        RemoteInput input;
        bool audioRequested;
        double nextListenerCheck;
        GameAudioTap tap;
        volatile AudioPackets audioPackets;
        Task draining = Task.CompletedTask;

        Link(string json, Config config)
        {
            authorization = json;
            allowTouch = config.mode == "touch";
            allowAudio = config.audio;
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
                link.paused = EditorApplication.isPaused;
                EditorApplication.pauseStateChanged += link.PauseChanged;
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

        void PauseChanged(PauseState state)
        {
            // Update does not run while paused. Invalidate queued touches and
            // in-flight frames on both edges, even if the pause was very brief.
            paused = state == PauseState.Paused;
            Interlocked.Increment(ref generation);
            StopAudio();
            input?.Dispose();
            input = null;
        }

        public bool Tick()
        {
            if (!Authorized) return false;
            for (int n = 0; n < 128 && messages.TryDequeue(out var message); ++n)
            {
                Interlocked.Decrement(ref queued);
                var msg = JsonUtility.FromJson<Message>(message.json);
                if (msg == null) continue;
                if (msg.type == "watch")
                {
                    if (watching != msg.active) Interlocked.Increment(ref generation);
                    watching = msg.active;
                    if (!watching)
                    {
                        input?.Dispose();
                        input = null;
                        audioRequested = false;
                        StopAudio();
                    }
                }
                else if (msg.type == "reset")
                {
                    input?.Reset();
                    StopAudio();
                }
                else if (msg.type == "quality")
                    pump.SetQuality(msg.fps, msg.maxEdge, msg.quality);
                else if (msg.type == "audio")
                {
                    audioRequested = allowAudio && watching && msg.active;
                    if (!audioRequested) StopAudio();
                }
                else if (msg.type == "pointer" && allowTouch && message.generation == Generation && WantsFrame)
                {
                    if (input == null && msg.phase == "down") input = new RemoteInput();
                    input?.Apply(msg.id, msg.phase, msg.x, msg.y);
                }
            }
            if (audioRequested && WantsFrame) TickAudio();
            else if (tap || audioPackets != null) StopAudio();
            return true;
        }

        public int Generation => Volatile.Read(ref generation);
        public bool WantsFrame => watching && !paused && Authorized && PlayLinkSession.GameReady;

        void TickAudio()
        {
            if (!tap || !tap.Listening)
            {
                if (tap || audioPackets != null) StopAudio();
                double now = Time.realtimeSinceStartupAsDouble;
                if (now < nextListenerCheck) return;
                nextListenerCheck = now + .5;
                tap = GameAudioTap.Attach();
                if (!tap) return;
            }
            var packets = tap.GetPackets();
            audioPackets = packets;
            if (packets != null && packets.HasData && draining.IsCompleted)
                draining = DrainAudioAsync(packets, pump.Lifetime);
        }

        void StopAudio()
        {
            audioPackets = null;
            if (tap) tap.Detach();
            tap = null;
            nextListenerCheck = 0;
        }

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
                            messages.Enqueue((Encoding.UTF8.GetString(line, 0, length),
                                Volatile.Read(ref sentGeneration)));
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

        public async Task SendAsync(byte[] jpeg, int frameGeneration, CancellationToken token)
        {
            if (closed || !watching || paused || token.IsCancellationRequested) return;
            await writer.WaitAsync(token).ConfigureAwait(false);
            try
            {
                if (closed || !watching || paused || frameGeneration != Generation) return;
                await WritePacketAsync(jpeg, token).ConfigureAwait(false);
                Volatile.Write(ref sentGeneration, frameGeneration);
            }
            catch (Exception) { Disconnect(); }
            finally { writer.Release(); }
        }

        // A complete length-prefixed packet owns the socket. Never wait behind
        // a JPEG for audio; old samples would only increase playback latency.
        async Task DrainAudioAsync(AudioPackets packets, CancellationToken token)
        {
            while (!closed && watching && !paused && !token.IsCancellationRequested && packets == audioPackets)
            {
                var packet = packets.Peek();
                if (packet == null) break;
                if (!writer.Wait(0))
                {
                    packets.Pop();
                    continue;
                }
                try
                {
                    if (packets != audioPackets) return;
                    await WritePacketAsync(packet, token).ConfigureAwait(false);
                }
                catch (Exception) { Disconnect(); }
                finally
                {
                    packets.Pop();
                    writer.Release();
                }
            }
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
            EditorApplication.pauseStateChanged -= PauseChanged;
            Disconnect();
            StopAudio();
            input?.Dispose();
            input = null;
        }
    }
}

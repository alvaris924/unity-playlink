#if UNITY_EDITOR
using System;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using UnityEngine;
using UnityEngine.Experimental.Rendering;
using UnityEngine.Rendering;

[assembly: InternalsVisibleTo("PlayLink.Editor")]

namespace PlayLink
{
    internal interface IGameStream : IDisposable
    {
        bool Tick();
        bool WantsFrame { get; }
        Task SendAsync(byte[] jpeg, CancellationToken token);
    }

    // Unity needs the component outside an Editor folder to attach it. The
    // assembly constraint keeps the entire capture implementation out of builds.
    [AddComponentMenu("")]
    public sealed class FramePump : MonoBehaviour
    {
        IGameStream stream;
        CancellationTokenSource lifetime;
        AsyncGPUReadbackRequest readback;
        RenderTexture screen, scaled;
        Texture2D fallback;
        byte[] rgba;
        double interval, nextFrame;
        int maxEdge, quality;
        bool flipY, useAsync, reading, previousBackground;

        internal static FramePump Create(IGameStream stream, int fps, int maxEdge, int quality, bool flipY)
        {
            var host = new GameObject("PlayLink") { hideFlags = HideFlags.HideAndDontSave };
            DontDestroyOnLoad(host);
            try
            {
                var pump = host.AddComponent<FramePump>();
                pump.stream = stream;
                pump.previousBackground = Application.runInBackground;
                pump.lifetime = CancellationTokenSource.CreateLinkedTokenSource(pump.destroyCancellationToken);
                pump.interval = 1.0 / fps;
                pump.maxEdge = maxEdge;
                pump.quality = quality;
                pump.flipY = flipY;
                pump.useAsync = SystemInfo.supportsAsyncGPUReadback;
                Application.runInBackground = true;
                return pump;
            }
            catch
            {
                Destroy(host);
                throw;
            }
        }

        internal CancellationToken Lifetime => lifetime.Token;

        internal void Shutdown()
        {
            // OnDisable closes the socket and releases virtual touches immediately,
            // even though Unity destroys the object at the end of the frame.
            enabled = false;
            Destroy(gameObject);
        }

        void Update()
        {
            try
            {
                if (stream == null || !stream.Tick()) Shutdown();
            }
            catch (Exception e)
            {
                Debug.LogWarning("[PlayLink] Stream stopped. " + e.Message);
                Shutdown();
            }
        }

        async void Start()
        {
            var token = Lifetime;
            try
            {
                while (!token.IsCancellationRequested)
                {
                    // After Game View cameras and screen-space overlay canvases.
                    await Awaitable.EndOfFrameAsync(token);
                    double now = Time.realtimeSinceStartupAsDouble;
                    if (now < nextFrame || !stream.WantsFrame || Screen.width < 1 || Screen.height < 1)
                        continue;
                    nextFrame = now + interval;
                    try
                    {
                        Capture();
                        if (reading)
                        {
                            try
                            {
                                while (!readback.done) await Awaitable.NextFrameAsync(token);
                                if (readback.hasError) { UseFallback(); continue; }
                                readback.GetData<byte>().CopyTo(rgba);
                            }
                            catch (Exception) when (!token.IsCancellationRequested)
                            {
                                UseFallback();
                                continue;
                            }
                            finally { reading = false; }
                        }
                        if (stream.WantsFrame)
                            await EncodeAndSendAsync(stream, rgba, (uint)scaled.width, (uint)scaled.height, quality, token);
                    }
                    catch (Exception e) when (!token.IsCancellationRequested)
                    {
                        Debug.LogWarning("[PlayLink] Capture paused for two seconds. " + e.Message);
                        nextFrame = Time.realtimeSinceStartupAsDouble + 2;
                    }
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        }

        // One frame can own the pixel buffer at a time. Never queue old frames
        // while the network is slow. Only the thread-safe encoder and socket run here.
        static async Awaitable EncodeAndSendAsync(IGameStream destination, byte[] pixels, uint width,
            uint height, int quality, CancellationToken token)
        {
            await Awaitable.BackgroundThreadAsync();
            try
            {
                token.ThrowIfCancellationRequested();
                byte[] jpeg = ImageConversion.EncodeArrayToJPG(pixels,
                    GraphicsFormat.R8G8B8A8_UNorm, width, height, 0, quality);
                if (jpeg != null && jpeg.Length > 0 && !token.IsCancellationRequested)
                    await destination.SendAsync(jpeg, token).ConfigureAwait(false);
            }
            finally { await Awaitable.MainThreadAsync(); }
        }

        void Capture()
        {
            int w = Screen.width, h = Screen.height;
            float scale = Mathf.Min(1f, (float)maxEdge / Mathf.Max(w, h));
            int sw = Mathf.Max(1, Mathf.RoundToInt(w * scale));
            int sh = Mathf.Max(1, Mathf.RoundToInt(h * scale));
            EnsureTarget(ref screen, w, h);
            EnsureTarget(ref scaled, sw, sh);
            if (rgba == null || rgba.Length != sw * sh * 4) rgba = new byte[sw * sh * 4];

            var previous = RenderTexture.active;
            bool previousSRGB = GL.sRGBWrite;
            try
            {
                ScreenCapture.CaptureScreenshotIntoRenderTexture(screen);
                GL.sRGBWrite = scaled.sRGB;
                Graphics.Blit(screen, scaled, flipY ? new Vector2(1, -1) : Vector2.one,
                    flipY ? Vector2.up : Vector2.zero);
                if (useAsync)
                {
                    try
                    {
                        readback = AsyncGPUReadback.Request(scaled, 0, TextureFormat.RGBA32);
                        reading = true;
                        return;
                    }
                    catch (Exception) { UseFallback(); }
                }
                if (!fallback || fallback.width != sw || fallback.height != sh)
                {
                    if (fallback) DestroyImmediate(fallback);
                    fallback = new Texture2D(sw, sh, TextureFormat.RGBA32, false)
                        { hideFlags = HideFlags.HideAndDontSave };
                }
                RenderTexture.active = scaled;
                fallback.ReadPixels(new Rect(0, 0, sw, sh), 0, 0, false);
                fallback.GetRawTextureData<byte>().CopyTo(rgba);
            }
            finally
            {
                RenderTexture.active = previous;
                GL.sRGBWrite = previousSRGB;
            }
        }

        void UseFallback()
        {
            useAsync = false;
            Debug.LogWarning("[PlayLink] GPU readback failed. Switching to synchronous capture.");
        }

        static void EnsureTarget(ref RenderTexture target, int w, int h)
        {
            if (target && target.width == w && target.height == h && target.IsCreated()) return;
            Release(ref target);
            target = new RenderTexture(w, h, 0, RenderTextureFormat.ARGB32)
                { hideFlags = HideFlags.HideAndDontSave, filterMode = FilterMode.Bilinear };
            if (!target.Create()) throw new InvalidOperationException("Cannot create capture texture.");
        }

        static void Release(ref RenderTexture target)
        {
            if (!target) return;
            target.Release();
            DestroyImmediate(target);
            target = null;
        }

        void OnDisable()
        {
            if (lifetime == null) return;
            Application.runInBackground = previousBackground;
            // Canceling may synchronously resume the loop. Retain the readback
            // handle until the GPU is finished with the render texture.
            bool pending = reading;
            lifetime.Cancel();
            lifetime.Dispose();
            lifetime = null;
            try { stream.Dispose(); }
            finally
            {
                try { if (pending && !readback.done) readback.WaitForCompletion(); }
                catch (Exception e) { Debug.LogWarning("[PlayLink] Readback stopped. " + e.Message); }
                Release(ref screen);
                Release(ref scaled);
                if (fallback) DestroyImmediate(fallback);
            }
        }
    }
}
#endif

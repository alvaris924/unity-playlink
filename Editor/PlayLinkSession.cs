using System;
using System.Diagnostics;
using System.IO;
using UnityEditor;
using PackageInfo = UnityEditor.PackageManager.PackageInfo;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace PlayLink
{
    // Only a local, explicit start creates this capability. Files under Library
    // alone cannot opt a project into streaming or trigger Play Mode.
    [InitializeOnLoad]
    public static class PlayLinkSession
    {
        const string Owner = "PlayLink.Active";
        const string Phase = "PlayLink.Phase";
        const string Started = "PlayLink.Started";
        const string Requested = "PlayLink.Requested";
        const string Target = "PlayLink.Target";
        const string Manual = "PlayLink.Manual";
        const string Signalled = "PlayLink.Signalled";
        const string NodePath = "PlayLink.Node";
        const string EncoderPath = "PlayLink.FFmpeg";
        static readonly string Root = Path.GetFullPath(Path.Combine(Application.dataPath, ".."));
        static string Id => SessionState.GetString(Owner, "");
        static string State
        {
            get => SessionState.GetString(Phase, "");
            set => SessionState.SetString(Phase, value);
        }
        static string FileAt(string name) => Path.Combine(Root, "Library", "PlayLink", Id, name);
        static double nextUpdate;
        static bool initialized;
        static string message;
        static Scene lastScene;
        static int firstFrame, sceneCount;
        static double stableSince;
        internal static bool GameReady { get; private set; }
        internal static bool WaitingForGame => Active && State == "streaming" && !GameReady;

        [Serializable] internal sealed class Result
        {
            public string id = "", mode = "", transport = "", state = "";
            public bool audio = false, capture = false, recording = false;
            public int fps = 0, maxEdge = 0, quality = 0;
            public string code = "";
            public string url = "";
            public bool viewer = false;
            public long expires = 0;
        }

        internal static string ConfigJson { get; private set; }
        internal static string NodeExecutable
        {
            get => EditorPrefs.GetString(NodePath, "");
            set => EditorPrefs.SetString(NodePath, value);
        }
        internal static string EncoderExecutable
        {
            get
            {
                string path = EditorPrefs.GetString(EncoderPath, "");
                if (path.Length == 0) path = Environment.GetEnvironmentVariable("PLAYLINK_FFMPEG") ?? "";
                return Path.IsPathFullyQualified(path) && File.Exists(path) ? path : "";
            }
            set => EditorPrefs.SetString(EncoderPath, value);
        }
        public static bool Active => Id.Length == 32;
        public static bool Ready => Invitation != null;
        public static string Status => !Active ? message ?? "Idle" : WaitingForGame ? "waiting for game" : State;

        static string Permission(string transport, string mode, bool audio, bool capture, bool recording) =>
            transport + "/" + mode + (audio ? "/sound" : "/silent") +
            (capture ? recording ? "/clips" : "/screenshots" : "/no-capture");

        // Never infer the live permission from a window's saved preferences.
        // Check the active owner and original request even after a domain reload.
        static bool Matches(Result result)
        {
            return result != null && result.id == Id && (result.mode == "touch" || result.mode == "view") &&
                (!result.recording || result.capture) && (!result.capture || result.mode == "touch") &&
                Permission(result.transport, result.mode, result.audio, result.capture, result.recording) == SessionState.GetString(Requested, "");
        }

        internal static Result VerifiedSession()
        {
            if (!Active || State != "streaming" || !Link.IsRunning || File.Exists(FileAt("stop")) ||
                File.Exists(FileAt("ended.json"))) return null;
            var status = Read("status.json");
            return Matches(status) && Matches(Read("bridge.json")) &&
                status.expires > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() ? status : null;
        }

        public static string Invitation
        {
            get
            {
                if (!GameReady || VerifiedSession()?.state != "ready") return null;
                var invite = Read("invite.json");
                if (!Matches(invite) || !Uri.TryCreate(invite.url, UriKind.Absolute, out var uri) ||
                    uri.AbsolutePath != "/play/" || uri.Fragment.Length != 49 || uri.UserInfo.Length != 0 ||
                    uri.Query.Length != 0 || (invite.transport == "https" ? uri.Scheme != "https" :
                    uri.Scheme != "http") || (invite.transport == "local" && !uri.IsLoopback)) return null;
                return invite.url;
            }
        }

        // Call from an Editor integration when asynchronous game boot has finished.
        public static bool MarkGameReady()
        {
            if (!Active || !EditorApplication.isPlaying || (State != "streaming" && State != "entering"))
                return false;
            SessionState.SetBool(Signalled, true);
            return true;
        }

        static void CheckGameReady()
        {
            if (GameReady) return;
            var scene = SceneManager.GetActiveScene();
            if (EditorApplication.isPaused || !scene.IsValid() || !scene.isLoaded || EditorApplication.isUpdating)
            {
                stableSince = 0;
                return;
            }
            if (SessionState.GetBool(Signalled, false)) { GameReady = true; return; }
            if (SessionState.GetBool(Manual, false)) return;
            string target = SessionState.GetString(Target, "");
            if (target.Length > 0)
            {
                // GameObject.Find only sees active objects. Do not send the path outside Unity.
                var marker = GameObject.Find(target);
                GameReady = marker && marker.activeInHierarchy && marker.scene.isLoaded;
                return;
            }

            // With no project signal, require an active presentation and a stable
            // loaded scene over real time AND advancing frames (also at timeScale 0).
            double now = EditorApplication.timeSinceStartup;
            if (lastScene != scene || sceneCount != SceneManager.sceneCount || stableSince == 0)
            {
                lastScene = scene;
                sceneCount = SceneManager.sceneCount;
                stableSince = now;
                firstFrame = Time.frameCount;
                return;
            }
            if (now - stableSince < 2 || Time.frameCount - firstFrame < 8) return;
            if (Camera.allCamerasCount > 0) GameReady = true;
            else
            {
                var canvas = UnityEngine.Object.FindAnyObjectByType<Canvas>();
                GameReady = canvas && canvas.isActiveAndEnabled;
            }
        }

        static PlayLinkSession()
        {
            EditorApplication.update += Update;
            EditorApplication.playModeStateChanged += PlayModeChanged;
            EditorApplication.quitting += Release;
        }

        static Result Read(string name)
        {
            try { return JsonUtility.FromJson<Result>(File.ReadAllText(FileAt(name))); }
            catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            catch (ArgumentException) { return null; }
        }

        static string FindNode()
        {
            const string missing = "Select the Node.js 22+ executable in Tools > PlayLink.";
            if (!string.IsNullOrEmpty(NodeExecutable))
            {
                if (Path.IsPathRooted(NodeExecutable) && File.Exists(NodeExecutable)) return NodeExecutable;
                throw new FileNotFoundException(missing);
            }
            var binary = Application.platform == RuntimePlatform.WindowsEditor ? "node.exe" : "node";
            foreach (var directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
            {
                var path = directory.Trim('"');
                if (Path.IsPathRooted(path) && File.Exists(Path.Combine(path, binary)))
                    return Path.Combine(path, binary);
            }
            throw new FileNotFoundException(missing);
        }

        // Suitable for a project-specific Editor tool after it has selected a
        // safe scene and test account. This package never changes those settings.
        public static bool Start(string transport = "direct", bool viewOnly = false) =>
            StartConfigured(transport, viewOnly, false);

        public static bool StartConfigured(string transport, bool viewOnly, bool gameAudio,
            string readyObject = "", bool requireSignal = false, bool allowCapture = false)
        {
            if (Active) return false;
            if (EditorApplication.isPlayingOrWillChangePlaymode || EditorApplication.isCompiling ||
                EditorApplication.isUpdating || EditorApplication.isPlaying)
            {
                message = "Wait for idle Edit Mode before starting a playtest.";
                return false;
            }
            if (transport != "local" && transport != "direct" && transport != "https")
            {
                message = "Choose local, direct or https.";
                return false;
            }
            try
            {
                var package = PackageInfo.FindForAssembly(typeof(PlayLinkSession).Assembly);
                var script = package == null ? null : Path.Combine(package.resolvedPath, "Relay~", "playlink.mjs");
                if (!File.Exists(script))
                {
                    message = "The relay is missing. Install the full PlayLink package with Package Manager.";
                    return false;
                }
                var node = FindNode();
                string id = Guid.NewGuid().ToString("N");
                SessionState.SetString(Owner, id);
                State = "starting";
                SessionState.SetString(Started, DateTime.UtcNow.Ticks.ToString());
                Directory.CreateDirectory(FileAt(""));
                var mode = viewOnly ? "view" : "touch";
                bool capture = allowCapture && !viewOnly;
                string encoder = capture ? EncoderExecutable : "";
                bool recording = encoder.Length != 0;
                SessionState.SetString(Requested, Permission(transport, mode, gameAudio, capture, recording));
                SessionState.SetString(Target, readyObject?.Trim() ?? "");
                SessionState.SetBool(Manual, requireSignal);
                SessionState.EraseBool(Signalled);
                GameReady = false;
                stableSince = 0;
                using (var editor = Process.GetCurrentProcess())
                {
                    var start = new ProcessStartInfo
                    {
                        FileName = node,
                        WorkingDirectory = Root,
                        Arguments = "\"" + script + "\" run --id " + id + " --owner-pid " + editor.Id +
                            " --transport " + transport + " --mode " + mode + (gameAudio ? " --audio" : "") +
                            (capture ? " --capture" : "") + (recording ? " --recording" : ""),
                        UseShellExecute = false,
                        CreateNoWindow = true
                    };
                    if (recording) start.EnvironmentVariables["PLAYLINK_FFMPEG"] = encoder;
                    using (var relay = Process.Start(start))
                    {
                        if (relay == null) throw new InvalidOperationException();
                    }
                }
                return true;
            }
            catch (FileNotFoundException) { Fail("Select the Node.js 22+ executable in Tools > PlayLink."); }
            catch (Exception) { Fail("Could not start the PlayLink relay. Check Node.js and Library access."); }
            return false;
        }

        static void Update()
        {
            if (!Active || EditorApplication.timeSinceStartup < nextUpdate) return;
            nextUpdate = EditorApplication.timeSinceStartup + .2;
            try
            {
                if (File.Exists(FileAt("ended.json")))
                {
                    Fail(Reason(Read("ended.json")?.code));
                    return;
                }
                if (File.Exists(FileAt("stop"))) { End(); return; }
                if (State == "starting")
                {
                    if (EditorApplication.isPlayingOrWillChangePlaymode || EditorApplication.isCompiling)
                    {
                        Fail("Another Editor operation started. Try again in Edit Mode.");
                        return;
                    }
                    if (File.Exists(FileAt("bridge.json")) && !EditorApplication.isUpdating)
                    {
                        State = "entering";
                        EditorApplication.EnterPlaymode();
                    }
                }
                else if (State == "streaming")
                {
                    if (!initialized || !Link.IsRunning || !File.Exists(FileAt("bridge.json")))
                        Fail("The game stream closed.");
                    else CheckGameReady();
                    return;
                }
                if (!long.TryParse(SessionState.GetString(Started, ""), out long ticks) ||
                    DateTime.UtcNow.Ticks - ticks > TimeSpan.FromMinutes(3).Ticks)
                    Fail("Startup timed out. Check Node.js and the Game tab.");
            }
            catch (Exception) { Fail("Unable to read the local PlayLink session."); }
        }

        static string Reason(string code)
        {
            switch (code)
            {
                case "encoder": return "Choose a working FFmpeg executable in Tools > PlayLink.";
                case "node": return "Install Node.js 22 or newer.";
                case "route": return "Check Tailscale, a paired phone and the selected transport.";
                case "bind": return "Could not bind the private relay. Check for a session using this port.";
                case "serve": return "Private HTTPS is unavailable. Check Tailscale Serve or choose direct.";
                case "timeout": return "Game readiness timed out. Check the ready signal and Game tab.";
                case "cleanup": return "Close the relay and check permissions on Library/PlayLink. Cleanup was incomplete.";
                case "expired": return "Session expired.";
                default: return "Session ended.";
            }
        }

        static void PlayModeChanged(PlayModeStateChange change)
        {
            if (!Active) return;
            if (change == PlayModeStateChange.EnteredPlayMode && State == "entering")
            {
                try
                {
                    ConfigJson = File.ReadAllText(FileAt("bridge.json"));
                    if (Matches(JsonUtility.FromJson<Result>(ConfigJson)) && Matches(Read("status.json")) && Link.Start())
                    {
                        initialized = true;
                        State = "streaming";
                        return;
                    }
                }
                catch (Exception) { /* Do not log local session data. */ }
                State = "streaming";
                Fail("Could not attach to the Game View.");
            }
            else if (change == PlayModeStateChange.ExitingPlayMode || change == PlayModeStateChange.EnteredEditMode)
                Release();
        }

        static void Fail(string reason)
        {
            End();
            message = reason;
        }

        public static void End()
        {
            if (!Active) return;
            bool owned = State == "streaming" && EditorApplication.isPlaying;
            Release();
            if (owned) EditorApplication.ExitPlaymode();
        }

        static void Release()
        {
            if (!Active) return;
            try { File.WriteAllText(FileAt("stop"), ""); }
            catch (IOException) { /* Closing the socket also stops the relay. */ }
            catch (UnauthorizedAccessException) { }
            // Revoke our own local invitation even if the relay exited abruptly.
            foreach (var name in new[] { "invite.json", "bridge.json" })
            {
                try { File.Delete(FileAt(name)); }
                catch (IOException) { /* The relay independently retries cleanup. */ }
                catch (UnauthorizedAccessException) { }
            }
            ConfigJson = null;
            GameReady = false;
            SessionState.EraseString(Requested);
            SessionState.EraseString(Target);
            SessionState.EraseBool(Manual);
            SessionState.EraseBool(Signalled);
            initialized = false;
            SessionState.EraseString(Owner);
            SessionState.EraseString(Started);
            SessionState.EraseString(Phase);
            message = "Session ended.";
            Link.Stop();
        }
    }
}

using System;
using System.Diagnostics;
using System.IO;
using UnityEditor;
using PackageInfo = UnityEditor.PackageManager.PackageInfo;
using UnityEngine;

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
        const string NodePath = "PlayLink.Node";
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

        [Serializable] sealed class Result
        {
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
        public static bool Active => Id.Length == 32;
        public static bool Ready => Active && State == "streaming" && Link.IsRunning &&
            File.Exists(FileAt("invite.json")) && !File.Exists(FileAt("stop"));
        public static string Status => Active ? State : message ?? "Idle";
        public static string Invitation => Ready ? Read("invite.json")?.url : null;
        internal static bool Connected => Ready && Read("status.json")?.viewer == true;
        internal static string Deadline
        {
            get
            {
                var data = Active ? Read("status.json") : null;
                return data?.expires > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(data.expires)
                    .ToLocalTime().ToString("HH:mm:ss") : "";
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
        public static bool Start(string transport = "direct", bool viewOnly = false)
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
                using (var editor = Process.GetCurrentProcess())
                using (var relay = Process.Start(new ProcessStartInfo
                {
                    FileName = node,
                    WorkingDirectory = Root,
                    Arguments = "\"" + script + "\" run --id " + id + " --owner-pid " + editor.Id +
                        " --transport " + transport + " --mode " + mode,
                    UseShellExecute = false,
                    CreateNoWindow = true
                }))
                {
                    if (relay == null) throw new InvalidOperationException();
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
                case "node": return "Install Node.js 22 or newer.";
                case "route": return "Check Tailscale, a paired phone and the selected transport.";
                case "bind": return "Could not bind the private relay. Check for a session using this port.";
                case "serve": return "Private HTTPS is unavailable. Check Tailscale Serve or choose direct.";
                case "timeout": return "No game frame arrived. Keep the Game tab visible and unpaused.";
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
                    if (Link.Start())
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
            ConfigJson = null;
            initialized = false;
            SessionState.EraseString(Owner);
            SessionState.EraseString(Started);
            SessionState.EraseString(Phase);
            message = "Session ended.";
            Link.Stop();
        }
    }
}

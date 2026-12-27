using System.IO;
using UnityEditor;
using UnityEngine;

namespace PlayLink
{
    internal sealed class PlayLinkWindow : EditorWindow
    {
        static readonly string[] Transports = { "direct", "https", "local" };
        static readonly string[] Labels = { "Tailscale", "Tailscale Serve (HTTPS)", "This computer only" };
        [SerializeField] int transport;
        [SerializeField] bool viewOnly;
        static readonly string[] Readiness = { "Automatic", "Active game object", "Explicit signal" };
        [SerializeField] int readiness;
        [SerializeField] string readyObject = "";
        [SerializeField] bool gameAudio;
        bool allowCapture;
        [SerializeField] bool advanced;
        Vector2 scroll;

        [MenuItem("Tools/PlayLink")]
        public static void Open()
        {
            var window = GetWindow<PlayLinkWindow>("PlayLink");
            window.minSize = new Vector2(350, 380);
            window.Show();
        }

        void OnInspectorUpdate() => Repaint();

        void OnGUI()
        {
            scroll = EditorGUILayout.BeginScrollView(scroll);
            GUILayout.BeginVertical(EditorStyles.inspectorDefaultMargins);
            GUILayout.Space(8);
            GUILayout.Label("PlayLink", EditorStyles.largeLabel);
            GUILayout.Label("Stream Game View to a browser", EditorStyles.miniLabel);
            GUILayout.Space(10);

            bool active = PlayLinkSession.Active;
            if (active)
            {
                var session = PlayLinkSession.VerifiedSession();
                if (session != null)
                {
                    int actual = System.Array.IndexOf(Transports, session.transport);
                    EditorGUILayout.LabelField("Connection", actual >= 0 ? Labels[actual] : "Unknown");
                    EditorGUILayout.LabelField("Game sound", session.audio ? "Available on request" : "Off");
                    EditorGUILayout.LabelField("Capture permission", session.recording ? "Screenshots and clips" :
                        session.capture ? "Screenshots" : "Off");
                    if (session.capture) EditorGUILayout.HelpBox("This viewer can save captures to your Videos/PlayLink folder and share reviewed images.", MessageType.Warning);
                    if (session.viewer)
                        EditorGUILayout.LabelField("Adaptive video", $"{session.maxEdge}px • {session.fps} fps • JPEG {session.quality}");
                    EditorGUILayout.HelpBox(session.mode == "view" ? "View only. The browser cannot send touches or end Play Mode."
                        : "Touch enabled. The browser can control the game and end Play Mode.",
                        session.mode == "view" ? MessageType.Info : MessageType.Warning);
                }
                if (session != null && PlayLinkSession.Ready)
                {
                    EditorGUILayout.LabelField(session.viewer ? "Session ends" : "Join by",
                        System.DateTimeOffset.FromUnixTimeMilliseconds(session.expires).ToLocalTime().ToString("HH:mm:ss"));
                    if (GUILayout.Button("Copy private link", GUILayout.Height(32)))
                    {
                        var url = PlayLinkSession.Invitation;
                        if (!string.IsNullOrEmpty(url))
                        {
                            EditorGUIUtility.systemCopyBuffer = url;
                            ShowNotification(new GUIContent("Link copied"));
                        }
                    }
                }
                else if (PlayLinkSession.WaitingForGame)
                {
                    EditorGUILayout.HelpBox("Waiting for the game. Leave the Game tab visible and unpaused.", MessageType.Info);
                    if (GUILayout.Button("Game is ready now")) PlayLinkSession.MarkGameReady();
                }
                else
                    EditorGUILayout.HelpBox("Waiting for verified access and a fresh Game View frame.", MessageType.Info);

                GUILayout.Space(6);
                if (GUILayout.Button("End playtest", GUILayout.Height(27))) PlayLinkSession.End();
            }
            else
            {
                transport = EditorGUILayout.Popup("Connection", transport, Labels);
                viewOnly = EditorGUILayout.Toggle("View only", viewOnly);
                gameAudio = EditorGUILayout.Toggle("Allow game sound", gameAudio);
                if (!viewOnly)
                {
                    allowCapture = EditorGUILayout.Toggle("Allow captures", allowCapture);
                    if (allowCapture)
                    {
                        GUILayout.Label("Allow saves to Videos/PlayLink and the viewer's device. Capture starts only on the viewer's request.", EditorStyles.wordWrappedMiniLabel);
                        string encoder = PlayLinkSession.EncoderExecutable;
                        GUILayout.Label(encoder.Length == 0 ? "Screenshots only. Choose FFmpeg for clips." :
                            "Clips enabled with " + Path.GetFileName(encoder), EditorStyles.wordWrappedMiniLabel);
                        GUILayout.BeginHorizontal();
                        if (GUILayout.Button("Choose FFmpeg"))
                        {
                            var file = EditorUtility.OpenFilePanel("Choose a trusted FFmpeg executable", "", "");
                            if (!string.IsNullOrEmpty(file)) PlayLinkSession.EncoderExecutable = file;
                        }
                        if (encoder.Length > 0 && GUILayout.Button("Reset FFmpeg")) PlayLinkSession.EncoderExecutable = "";
                        GUILayout.EndHorizontal();
                    }
                }
                readiness = EditorGUILayout.Popup("Game readiness", readiness, Readiness);
                if (readiness == 1)
                    readyObject = EditorGUILayout.TextField("Active object path", readyObject);
                else if (readiness == 2)
                    GUILayout.Label("Wait for MarkGameReady() or confirm in this window.", EditorStyles.wordWrappedMiniLabel);
                else
                    GUILayout.Label("Wait for a stable scene. For long loading screens choose an active object or signal.", EditorStyles.wordWrappedMiniLabel);
                EditorGUILayout.HelpBox(transport == 2 ? "Open the link on this computer to preview locally."
                    : "Connect this computer and your phone to Tailscale under the same account.", MessageType.Info);
                GUILayout.Label("Uses your normal Play Mode scene and account. Check the test data before sharing.", EditorStyles.wordWrappedMiniLabel);
                GUILayout.Space(8);
                using (new EditorGUI.DisabledScope(readiness == 1 && string.IsNullOrWhiteSpace(readyObject)))
                {
                    if (GUILayout.Button("Start playtest", GUILayout.Height(32)))
                        PlayLinkSession.StartConfigured(Transports[transport], viewOnly, gameAudio,
                            readiness == 1 ? readyObject : "", readiness == 2, allowCapture && !viewOnly);
                }
                if (PlayLinkSession.Status != "Idle")
                    GUILayout.Label(PlayLinkSession.Status, EditorStyles.wordWrappedLabel);
            }

            GUILayout.Space(12);
            advanced = EditorGUILayout.Foldout(advanced, "Node.js executable", true);
            if (advanced)
            {
                using (new EditorGUI.DisabledScope(active))
                {
                    string path = PlayLinkSession.NodeExecutable;
                    GUILayout.Label(string.IsNullOrEmpty(path) ? "Find Node.js 22+ on PATH" : Path.GetFileName(path));
                    GUILayout.BeginHorizontal();
                    if (GUILayout.Button("Choose executable"))
                    {
                        var file = EditorUtility.OpenFilePanel("Choose Node.js", "", "");
                        if (!string.IsNullOrEmpty(file)) PlayLinkSession.NodeExecutable = file;
                    }
                    if (GUILayout.Button("Use PATH")) PlayLinkSession.NodeExecutable = "";
                    GUILayout.EndHorizontal();
                }
            }
            GUILayout.EndVertical();
            EditorGUILayout.EndScrollView();
        }
    }
}

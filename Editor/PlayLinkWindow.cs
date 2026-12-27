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
        [SerializeField] bool advanced;
        Vector2 scroll;

        [MenuItem("Tools/PlayLink")]
        public static void Open()
        {
            var window = GetWindow<PlayLinkWindow>("PlayLink");
            window.minSize = new Vector2(335, 310);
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
            using (new EditorGUI.DisabledScope(active))
            {
                transport = EditorGUILayout.Popup("Connection", transport, Labels);
                viewOnly = EditorGUILayout.Toggle("View only", viewOnly);
            }
            GUILayout.Space(8);
            if (active)
            {
                if (PlayLinkSession.Ready)
                {
                    bool connected = PlayLinkSession.Connected;
                    EditorGUILayout.HelpBox(connected ? "Browser connected." : "Ready. Send the link privately.", MessageType.Info);
                    EditorGUILayout.LabelField(connected ? "Session ends" : "Join by", PlayLinkSession.Deadline);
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
                else
                    EditorGUILayout.HelpBox("Preparing the stream. Leave the Game tab visible and unpaused.", MessageType.Info);

                GUILayout.Space(6);
                if (GUILayout.Button("End playtest", GUILayout.Height(27))) PlayLinkSession.End();
            }
            else
            {
                EditorGUILayout.HelpBox(transport == 2 ? "Open the link on this computer to preview locally."
                    : "Connect this computer and your phone to Tailscale under the same account.", MessageType.Info);
                GUILayout.Label("Uses your normal Play Mode scene and account. Check the test data before sharing.", EditorStyles.wordWrappedMiniLabel);
                GUILayout.Space(8);
                if (GUILayout.Button("Start playtest", GUILayout.Height(32)))
                    PlayLinkSession.Start(Transports[transport], viewOnly);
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

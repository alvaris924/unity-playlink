using System;
using UnityEngine;
using UnityEngine.InputSystem;
using UnityEngine.InputSystem.LowLevel;
using Phase = UnityEngine.InputSystem.TouchPhase;

namespace PlayLink
{
    // Main thread only. All events target this one virtual Input System device.
    internal sealed class RemoteInput : IDisposable
    {
        const int MaxContacts = 10;
        readonly bool[] active = new bool[MaxContacts + 1];
        readonly Vector2[] last = new Vector2[MaxContacts + 1];
        readonly Touchscreen touch;
        readonly InputSettings previous;
        readonly InputSettings temporary;
        bool disposed;

        public RemoteInput()
        {
            // Unity determines whether to disable a pointer as it is added.
            // Setting runInBackground alone only keeps the game rendering.
            // Never modify the project's saved InputSettings asset.
            previous = InputSystem.settings;
            try
            {
                if (previous.backgroundBehavior != InputSettings.BackgroundBehavior.IgnoreFocus ||
                    previous.editorInputBehaviorInPlayMode != InputSettings.EditorInputBehaviorInPlayMode.AllDeviceInputAlwaysGoesToGameView)
                {
                    temporary = UnityEngine.Object.Instantiate(previous);
                    temporary.hideFlags = HideFlags.HideAndDontSave;
                    temporary.backgroundBehavior = InputSettings.BackgroundBehavior.IgnoreFocus;
                    temporary.editorInputBehaviorInPlayMode =
                        InputSettings.EditorInputBehaviorInPlayMode.AllDeviceInputAlwaysGoesToGameView;
                    InputSystem.settings = temporary;
                }
                touch = InputSystem.AddDevice<Touchscreen>("PlayLinkTouch");
            }
            catch
            {
                RestoreSettings();
                throw;
            }
        }

        void RestoreSettings()
        {
            if (!temporary) return;
            // A host changing settings while connected takes precedence.
            if (InputSystem.settings == temporary && previous) InputSystem.settings = previous;
            UnityEngine.Object.DestroyImmediate(temporary);
        }

        public void Apply(int id, string phase, float x, float y)
        {
            if (!touch.added || id < 1 || id > MaxContacts) return;
            // This also rejects NaN and infinity. Cancel a bad drag rather than
            // snapping it to a screen edge that could contain another control.
            if (phase == "cancel" || !(x >= 0 && x <= 1 && y >= 0 && y <= 1))
            {
                if (active[id]) Send(id, Phase.Canceled, last[id]);
                return;
            }

            // The browser's origin is top left. Unity's origin is bottom left.
            var point = new Vector2(x * Mathf.Max(0, Screen.width - 1),
                (1f - y) * Mathf.Max(0, Screen.height - 1));
            switch (phase)
            {
                case "down":
                    if (active[id]) Send(id, Phase.Canceled, last[id]);
                    Send(id, Phase.Began, point);
                    break;
                case "move" when active[id]:
                    Send(id, Phase.Moved, point);
                    break;
                case "up" when active[id]:
                    Send(id, Phase.Ended, point);
                    break;
            }
        }

        void Send(int id, Phase phase, Vector2 point)
        {
            bool pressed = phase == Phase.Began || phase == Phase.Moved;
            InputSystem.QueueStateEvent(touch, new TouchState
            {
                touchId = id,
                phase = phase,
                position = point,
                pressure = pressed ? 1f : 0f
            });
            active[id] = pressed;
            last[id] = point;
        }

        public void Reset()
        {
            if (!touch.added) return;
            for (int id = 1; id <= MaxContacts; id++)
                if (active[id]) Send(id, Phase.Canceled, last[id]);
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            try { Reset(); }
            finally
            {
                try { if (touch.added) InputSystem.RemoveDevice(touch); }
                finally { RestoreSettings(); }
            }
        }
    }
}

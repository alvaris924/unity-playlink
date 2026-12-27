#if UNITY_EDITOR
using UnityEngine;

namespace PlayLink
{
    // This transient filter observes only Unity's active listener. Never write
    // to the supplied mixer buffer or perform I/O on the mixer thread.
    [AddComponentMenu("")]
    public sealed class GameAudioTap : MonoBehaviour
    {
        AudioListener listener;
        volatile AudioPackets packets;

        internal static GameAudioTap Attach()
        {
            foreach (var candidate in FindObjectsByType<AudioListener>(
                FindObjectsInactive.Exclude, FindObjectsSortMode.None))
            {
                if (!candidate.isActiveAndEnabled) continue;
                var tap = candidate.gameObject.AddComponent<GameAudioTap>();
                tap.hideFlags = HideFlags.HideAndDontSave;
                tap.listener = candidate;
                return tap;
            }
            return null;
        }

        internal bool Listening => isActiveAndEnabled && listener && listener.isActiveAndEnabled;

        internal AudioPackets GetPackets()
        {
            int rate = AudioSettings.outputSampleRate;
            if (rate < 8000 || rate > 384000) return packets = null;
            if (packets == null || packets.SourceRate != rate) packets = new AudioPackets(rate);
            return packets;
        }

        internal void Detach()
        {
            packets = null;
            Destroy(this);
        }

        void OnDisable() => packets = null;
        void OnAudioFilterRead(float[] data, int channels) => packets?.Push(data, channels);
    }
}
#endif

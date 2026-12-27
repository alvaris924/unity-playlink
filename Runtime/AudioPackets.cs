#if UNITY_EDITOR
using System;
using System.Threading;

namespace PlayLink
{
    // Single producer (Unity mixer) and single consumer (socket writer).
    // One slot always belongs to the mixer. A full ring drops incoming audio.
    internal sealed class AudioPackets
    {
        const int OutputRate = 16000;
        const int Samples = 320;
        const int Header = 4;
        const int Slots = 5;
        readonly byte[][] packets = new byte[Slots][];
        readonly int[] timestamps = new int[Slots];
        int write, read, offset = Header, phase;
        double sum;

        internal readonly int SourceRate;
        internal bool HasData => Volatile.Read(ref read) != Volatile.Read(ref write);

        internal AudioPackets(int sourceRate)
        {
            if (sourceRate < 8000 || sourceRate > 384000)
                throw new ArgumentOutOfRangeException(nameof(sourceRate));
            SourceRate = sourceRate;
            for (int i = 0; i < Slots; i++)
            {
                var bytes = packets[i] = new byte[Header + Samples * 2];
                bytes[0] = (byte)'P';
                bytes[1] = (byte)'L';
                bytes[2] = (byte)'A';
                bytes[3] = (byte)'1';
            }
        }

        // Mix channels to mono and average each output interval. A 44.1 kHz
        // input sample can straddle two intervals. Carry the remainder across
        // callbacks to avoid clock drift. No allocation, waits or Unity calls.
        internal void Push(float[] data, int channels)
        {
            if (channels < 1) return;
            for (int i = 0; i <= data.Length - channels; i += channels)
            {
                double mono = 0;
                for (int c = 0; c < channels; c++) mono += data[i + c];
                mono /= channels;

                int left = OutputRate;
                while (left > 0)
                {
                    int portion = Math.Min(left, SourceRate - phase);
                    sum += mono * portion;
                    left -= portion;
                    phase += portion;
                    if (phase != SourceRate) continue;

                    double scaled = sum * (32768.0 / SourceRate);
                    int sample = double.IsNaN(scaled) ? 0 :
                        (int)Math.Round(Math.Max(-32768.0, Math.Min(32767.0, scaled)));
                    sum = 0;
                    phase = 0;
                    var packet = packets[write];
                    packet[offset++] = unchecked((byte)sample);
                    packet[offset++] = unchecked((byte)(sample >> 8));
                    if (offset != packet.Length) continue;
                    offset = Header;
                    int next = (write + 1) % Slots;
                    if (next == Volatile.Read(ref read)) continue;
                    timestamps[write] = Environment.TickCount;
                    Volatile.Write(ref write, next);
                }
            }
        }

        // The producer cannot reuse a returned slot until the write finishes.
        internal byte[] Peek()
        {
            while (read != Volatile.Read(ref write))
            {
                if (unchecked((uint)(Environment.TickCount - timestamps[read])) <= 100)
                    return packets[read];
                Pop();
            }
            return null;
        }

        internal void Pop() => Volatile.Write(ref read, (read + 1) % Slots);
    }
}
#endif

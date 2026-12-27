// Round trip includes transfer, decode and display. The gap between enter
// and leave thresholds keeps a connection near a boundary from oscillating.
export function adaptiveQuality(maxFps = 24) {
  const profiles = [
    {fps:maxFps, maxEdge:960, quality:70},
    {fps:Math.min(maxFps,18), maxEdge:720, quality:60},
    {fps:Math.min(maxFps,12), maxEdge:540, quality:50}
  ];
  const slowerThan = [80, 135, Infinity];
  const fasterThan = [0, 48, 85];
  let tier = 0, slow = 0, fast = 0;
  function select(next) {
    slow = fast = 0;
    if (next === tier) return;
    tier = next;
    return profiles[tier];
  }
  return {
    get profile() { return profiles[tier]; },
    reset() { return select(0); },
    displayed(ms) {
      if (!Number.isFinite(ms) || ms < 0) return;
      slow = ms > slowerThan[tier] ? slow + 1 : 0;
      fast = ms < fasterThan[tier] ? fast + 1 : 0;
      if (slow === 3) return select(tier + 1);
      if (fast === 48) return select(tier - 1);
    }
  };
}

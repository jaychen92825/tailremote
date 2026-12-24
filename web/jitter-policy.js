// Receive-side jitter buffer target for the viewer's video (see
// createJitterBufferController in codec.js). Pure, so it can be tested.
//
// Before 2.4.27 the target followed RTT: 30 ms from 20 ms RTT and 50 ms from
// 80 ms. jitterBufferTarget works as a floor in Chrome, so those values were
// the buffer: on a 4G public path (RTT often above 80 ms) the phone held
// every frame about 50 ms even when the network was steady. RTT is not
// jitter. Now the floor follows measured jitter and instability:
//   - LAN (RTT under 15 ms): unchanged (0 under 3 ms, else browser default).
//   - Otherwise: twice the recent network jitter (p90 of 10 s), rounded up to
//     10 ms, between 10 and 60 ms; Chrome's own estimator still adds what it
//     needs on top.
//   - A freeze, 2% loss or 3 dropped frames in a second raises it by 10 ms
//     (up to 80) and holds it 10 s.
//   - It comes down at most 10 ms every 3 s.
// A fixed value or the browser default can be chosen for testing.

export const JB_MODES = ['auto', 'browser', '10', '20', '30', '50'];

const ceil10 = (v) => Math.ceil(v / 10) * 10;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function createJitterPolicy({ windowSize = 10, holdMs = 10_000, decreaseEveryMs = 3000 } = {}) {
  const jitter = [];
  let current; // undefined: not set yet; null: browser default
  let boostUntil = 0;
  let boostLevel = 0;
  let lastDecrease = 0;
  let reason = 'starting';

  const p90 = () => {
    if (!jitter.length) return null;
    const s = jitter.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
  };

  return {
    /** Returns { targetMs: number | null | undefined, reason }; undefined keeps the current value. */
    next({ mode = 'auto', rttMs = null, jitterMs = null, lossPct = 0, freezes = 0, dropped = 0, now = Date.now() } = {}) {
      if (mode === 'browser') { current = null; reason = 'browser default (chosen)'; return { targetMs: null, reason }; }
      if (/^\d+$/.test(String(mode))) { current = Number(mode); reason = `fixed ${mode} ms (chosen)`; return { targetMs: current, reason }; }
      if (Number.isFinite(jitterMs)) {
        jitter.push(jitterMs);
        if (jitter.length > windowSize) jitter.shift();
      }
      if (rttMs == null) return { targetMs: current, reason };
      if (rttMs < 3) { current = 0; reason = 'same machine or wired LAN'; return { targetMs: 0, reason }; }
      if (rttMs < 15) { current = null; reason = 'LAN: browser default'; return { targetMs: null, reason }; }
      const j = p90();
      let target = clamp(ceil10(2 * (j ?? 5)), 10, 60);
      reason = `jitter p90 ${j == null ? '?' : Math.round(j)} ms`;
      if (freezes > 0 || lossPct >= 2 || dropped >= 3) {
        boostLevel = Math.min(80, Math.max(target, current ?? target) + 10);
        boostUntil = now + holdMs;
      }
      if (now < boostUntil) {
        target = Math.max(target, boostLevel);
        reason += ', holding after a stall or loss';
      }
      if (current == null || target >= current) {
        current = target;
      } else if (now - lastDecrease >= decreaseEveryMs) {
        current = Math.max(target, current - 10);
        lastDecrease = now;
      }
      return { targetMs: current, reason };
    },
    get current() { return current; },
  };
}

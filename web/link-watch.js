// Notices when nothing arrives from the Mac any more, seconds before the
// browser gives the connection up. The Mac sends something at least every half
// second, also while its picture stands still, so silence means the network.
export const STALL_MS = 1500;
// Readings further apart than this say nothing about the time between them
// (page in the background, phone busy).
const MAX_GAP_MS = 2500;

export function createLinkWatch() {
  let key = null;
  let packets = 0;
  let changedAt = 0;
  let sampledAt = 0;
  let live = false;
  let stalled = false;
  const reset = () => {
    key = null;
    live = false;
    stalled = false;
  };
  return {
    reset,
    get stalled() { return stalled; },
    // Nothing new in the last reading: worth looking again soon.
    get quiet() { return live && changedAt !== sampledAt; },
    /** received: a count that grows with everything that arrives, or null if unknown. */
    sample(connection, received, now) {
      if (connection !== key) {
        reset();
        key = connection;
        packets = received ?? 0;
        changedAt = sampledAt = now;
        return false;
      }
      if (received === null || received === undefined) return stalled;
      const gap = now - sampledAt;
      sampledAt = now;
      if (received !== packets) {
        // Only once it has been seen to grow: before the first picture the
        // Mac may have nothing to send yet.
        live = true;
        packets = received;
        changedAt = now;
        stalled = false;
      } else if (gap > MAX_GAP_MS && !stalled) {
        changedAt = now;
      } else if (live && now - changedAt >= STALL_MS) {
        stalled = true;
      }
      return stalled;
    },
  };
}

/** Packets received over the connection so far, from a getStats() report. */
export function packetsReceived(report) {
  let total = null;
  for (const s of report.values()) {
    if (s.type !== 'transport') continue;
    const n = s.packetsReceived ?? s.bytesReceived;
    if (Number.isFinite(n)) total = (total ?? 0) + n;
  }
  return total;
}

/**
 * Stops new clicks while the connection stands still. They would all arrive
 * together once it is back, on whatever is under them by then. Presses the Mac
 * already knows about still end, and typing goes on: it only comes late.
 */
export function createPressGate({ isStalled, onHeld }) {
  const held = new Set();
  return {
    /** true: send it. false: leave it out. */
    allow(event) {
      if (event?.type !== 'pointer') return true;
      const button = event.button || 0;
      if (event.action === 'down') {
        if (!isStalled()) {
          held.delete(button);
          return true;
        }
        held.add(button);
        onHeld?.();
        return false;
      }
      if (event.action === 'up') return !held.delete(button);
      return !(held.size && event.buttons);
    },
  };
}

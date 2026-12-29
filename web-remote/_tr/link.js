// Keeps the remote desktop on the screen when the path to the Mac goes silent:
// notices it within seconds, and lets a new connection take over from the old
// one under the running viewer page. The browser itself takes about 7 seconds
// to call a silent connection "disconnected", and longer to give it up.

/** How often the Mac is asked for a sign of life while the page is in front. */
export const PING_MS = 1500;
/** Nothing from the Mac for this long, though asked: a new connection is started. */
export const QUIET_MS = 3000;

/** For how long nothing has arrived. */
export function createQuietWatch({ maxGapMs = 2.5 * PING_MS } = {}) {
  let seen = null;
  let since = 0;
  let last = 0;
  return {
    /** `count` grows with everything that arrives. Returns the silence in ms. */
    sample(count, now) {
      // Readings far apart (page in the background, device busy) say nothing
      // about the time between them.
      if (count !== seen || now - last > maxGapMs) since = now;
      seen = count;
      last = now;
      return now - since;
    },
  };
}

/**
 * Everything the connection has received so far, or null where the browser
 * doesn't say. Not only answers: during an upload the Mac's confirmations
 * come in while a ping waits behind the data.
 */
export async function packetsReceived(pc) {
  let total = null;
  try {
    for (const s of (await pc.getStats()).values()) {
      const n = s.type === 'transport' ? s.packetsReceived ?? s.bytesReceived : null;
      if (Number.isFinite(n)) total = (total ?? 0) + n;
    }
  } catch {}
  return total;
}

/**
 * The viewer's way to the Mac, as startBridge takes it: the tunnel behind it
 * can be replaced while the viewer goes on using it.
 */
export function createTunnelSwitch(tunnel) {
  return {
    use(next) {
      const old = tunnel;
      tunnel = next;
      old.close(new Error('Remote connection replaced'));
    },
    async request(req) {
      const used = tunnel;
      try {
        return await used.request(req);
      } catch (error) {
        // Reading something once more does no harm. Anything else may have
        // reached the Mac already: whoever sent it decides.
        if (tunnel === used || (req.method ?? 'GET') !== 'GET') throw error;
        return tunnel.request(req);
      }
    },
  };
}

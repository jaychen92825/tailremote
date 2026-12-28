// Access to Cloudflare's TURN relay, for networks that let nothing through
// directly. Optional: without all three settings there is no relay.
//   TURN_KEY_ID, TURN_KEY_API_TOKEN  the TURN key (stays on this server)
//   TR_RELAY_MACS                    ids of the Macs that may use it
// The list matters: anyone can connect to this server as a Mac of their own,
// and relayed traffic is billed to the owner of the key.
// The relay passes on packets the phone and the Mac have already encrypted.

/** How long one access lasts: longer than anyone stays connected in one go. */
export const TURN_TTL_S = 12 * 3600;

const API = 'https://rtc.live.cloudflare.com/v1/turn/keys/';
// One quick way and one that looks like any https page. Each further address
// only makes the browser wait longer for its list.
const WANTED = [/^turn:[^?]+:3478\?transport=udp$/, /^turns:[^?]+:443\?transport=tcp$/];

/** The hub's `turn` option from the settings above; null when it isn't set up. */
export function cloudflareTurn(env = {}, { fetch = globalThis.fetch, timeoutMs = 6000 } = {}) {
  const macs = new Set(String(env.TR_RELAY_MACS || '').split(/[\s,]+/).filter((id) => /^[A-Za-z0-9_-]{22}$/.test(id)));
  const key = String(env.TURN_KEY_ID || '').trim();
  const token = String(env.TURN_KEY_API_TOKEN || '').trim();
  if (!key || !token || !macs.size) return null;
  return {
    allows: (macId) => macs.has(macId),
    async servers() {
      const res = await fetch(`${API}${encodeURIComponent(key)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_TTL_S }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const servers = [].concat((await res.json()).iceServers || []).flatMap((s) => {
        const all = [].concat(s?.urls || []).filter((u) => typeof u === 'string' && /^turns?:/.test(u));
        const picked = all.filter((u) => WANTED.some((w) => w.test(u)));
        const urls = picked.length ? picked : all;
        return urls.length && s.username && s.credential ? [{ urls, username: s.username, credential: s.credential }] : [];
      });
      if (!servers.length) throw new Error('no TURN server in the answer');
      return servers;
    },
  };
}

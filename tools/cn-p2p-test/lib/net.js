// Address helpers shared by the Mac tool and the phone page.

/** Tailscale: 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailscale(ip = '') {
  const m = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0');
}

export function isPrivate(ip = '') {
  const p = ip.split('.').map(Number);
  if (p.length === 4) return p[0] === 10 || p[0] === 127 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254);
  return /^(f[cd]|fe[89ab])/i.test(ip) || ip === '::1';
}

/** Enough to see whose network it is, not enough to find the person. */
export function maskIp(ip = '') {
  if (!ip) return '?';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return isPrivate(ip) ? ip : ip.split('.').slice(0, 2).join('.') + '.x.x';
  if (ip.endsWith('.local')) return '(隐藏的局域网地址)';
  return ip.split(':').slice(0, 2).join(':') + ':…';
}

const candidateIp = (line) => line.replace(/^a=/, '').split(' ')[4] || '';

/** Without Tailscale candidates, so the test can't pass through Tailscale. */
export function stripTailscale(sdp) {
  return sdp.split('\r\n').filter((l) => !(l.startsWith('a=candidate:') && isTailscale(candidateIp(l)))).join('\r\n');
}

/** Public IPv6 below the public IPv4 address, as the app ranks it (RemoteConnect.rankIPv6Last). */
export function rankIPv6Last(sdp) {
  return sdp.split('\r\n').map((l) => {
    if (!l.startsWith('a=candidate:')) return l;
    const f = l.split(' ');
    if (!/^[23][0-9a-f]{3}:/i.test(f[4] || '')) return l;
    f[3] = '1685921535';
    return f.join(' ');
  }).join('\r\n');
}

/**
 * 'tailscale', 'lan', 'relay', 'direct' or 'unknown' for the chosen pair.
 * `seen` is the phone's address as the Mac sees it. A phone address in
 * 100.64/10 alone says nothing: mobile networks use that range too.
 */
export function pathKind(local = {}, remote = {}, seen = '') {
  if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'relay';
  if (isTailscale(remote.address) || isTailscale(seen)) return 'tailscale';
  if (isPrivate(remote.address) || isPrivate(seen)) return 'lan';
  return remote.address || seen ? 'direct' : 'unknown';
}

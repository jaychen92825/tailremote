// TailRemote signaling core: routes small JSON messages between a Mac and the
// phones paired with it. Transport-independent (Node WebSocket server, a
// Cloudflare Durable Object, ...): give it connections with send(text) and
// close(code, reason), feed it their messages. See
// docs/NATIVE_P2P_IMPLEMENTATION.md section 4 for the protocol.
//
// The hub never trusts message contents for security: it only checks that a
// socket holds the private key for the id it claims (challenge signature), so
// one Mac's id can't be taken over and phones can only reach the Mac they
// asked for. Offers, answers and pairing are signed end to end by the devices.

export const PROTOCOL_VERSION = 1;
export const LIMITS = {
  maxFrameBytes: 16 * 1024,
  framesPerWindow: 30,
  windowMs: 10_000,
  idleMs: 90_000,
  helloTimeoutMs: 10_000,
  phoneConnectsPerMinute: 20,
  maxPhonesPerMac: 8,
};

const enc = new TextEncoder();

export function b64urlEncode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad base64url');
  const pad = text.length % 4 === 2 ? '==' : text.length % 4 === 3 ? '=' : '';
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Device id: first 22 base64url chars (132 bits) of SHA-256(raw P-256 public key). */
export async function deviceId(pubRaw) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pubRaw));
  return b64urlEncode(digest).slice(0, 22);
}

/** Verifies an ECDSA P-256 / SHA-256 signature (raw r||s, 64 bytes) by a raw public key (65 bytes). */
export async function verifySignature(pubB64, sigB64, message) {
  try {
    const pub = b64urlDecode(pubB64);
    const sig = b64urlDecode(sigB64);
    if (pub.length !== 65 || pub[0] !== 4 || sig.length !== 64) return null;
    const key = await crypto.subtle.importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, enc.encode(message));
    return ok ? pub : null;
  } catch {
    return null;
  }
}

function randomNonce() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return b64urlEncode(b);
}

export class SignalingHub {
  constructor({ now = () => Date.now(), log = () => {} } = {}) {
    this.now = now;
    this.log = log;
    this.macs = new Map(); // macId -> conn
    this.phoneConnects = new Map(); // macId -> [timestamps]
    this.nextId = 1;
  }

  /** Call when a socket opens. Returns the per-connection state object. */
  open(conn) {
    const state = {
      conn,
      id: 'c' + (this.nextId++).toString(36),
      role: null,
      stage: 'hello',
      nonce: null,
      deviceId: null,
      macId: null,
      phones: new Map(),
      frames: [],
      lastSeen: this.now(),
      openedAt: this.now(),
    };
    conn.__tr = state;
    return state;
  }

  close(conn) {
    const s = conn.__tr;
    if (!s || s.stage === 'closed') return;
    s.stage = 'closed';
    this._untrack(conn);
    if (s.role === 'mac' && s.deviceId && this.macs.get(s.deviceId) === conn) {
      this.macs.delete(s.deviceId);
      for (const phone of s.phones.values()) this._kick(phone, 4004, 'mac-offline');
      this.log('mac offline', s.deviceId);
    } else if (s.role === 'phone' && s.macId) {
      const mac = this.macs.get(s.macId);
      if (mac && mac.__tr.phones.get(s.deviceId + ':' + s.id) === conn) {
        mac.__tr.phones.delete(s.deviceId + ':' + s.id);
        this._send(mac, { t: 'peer-left', peer: s.deviceId + ':' + s.id });
      }
    }
  }

  /** Call periodically (e.g. every 15 s): drops idle and half-open sockets. */
  sweep() {
    const t = this.now();
    for (const conn of [...this._allConns()]) {
      const s = conn.__tr;
      if (s.stage !== 'ready' && t - s.openedAt > LIMITS.helloTimeoutMs) this._kick(conn, 4008, 'timeout');
      else if (t - s.lastSeen > LIMITS.idleMs) this._kick(conn, 4008, 'idle');
    }
  }

  *_allConns() {
    for (const mac of this.macs.values()) {
      yield mac;
      yield* mac.__tr.phones.values();
    }
    if (this._pending) yield* this._pending;
  }

  async message(conn, text) {
    const s = conn.__tr;
    if (!s || s.stage === 'closed') return;
    const t = this.now();
    s.lastSeen = t;
    if (typeof text !== 'string' || enc.encode(text).length > LIMITS.maxFrameBytes) return this._kick(conn, 1009, 'too-big');
    s.frames = s.frames.filter((ts) => t - ts < LIMITS.windowMs);
    s.frames.push(t);
    if (s.frames.length > LIMITS.framesPerWindow) return this._kick(conn, 4029, 'rate');
    let m;
    try { m = JSON.parse(text); } catch { return this._kick(conn, 4000, 'bad-json'); }
    if (!m || typeof m.t !== 'string') return this._kick(conn, 4000, 'bad-msg');

    if (m.t === 'ping') return this._send(conn, { t: 'pong' });

    switch (s.stage) {
      case 'hello':
        if (m.t !== 'hello' || (m.role !== 'mac' && m.role !== 'phone') || m.v !== PROTOCOL_VERSION) {
          return this._kick(conn, 4000, 'bad-hello');
        }
        s.role = m.role;
        s.nonce = randomNonce();
        s.stage = 'auth';
        this._track(conn);
        return this._send(conn, { t: 'challenge', nonce: s.nonce, v: PROTOCOL_VERSION });
      case 'auth':
        s.stage = 'verifying';
        return s.role === 'mac' ? this._authMac(conn, m) : this._authPhone(conn, m);
      case 'verifying':
        return; // ignore until the signature check finishes
      case 'ready':
        if (m.t === 'msg') return this._relay(conn, m);
        return this._kick(conn, 4000, 'bad-msg');
      default:
        return undefined;
    }
  }

  _track(conn) {
    if (!this._pending) this._pending = new Set();
    this._pending.add(conn);
  }

  _untrack(conn) {
    this._pending?.delete(conn);
  }

  async _authMac(conn, m) {
    const s = conn.__tr;
    if (m.t !== 'auth') return this._kick(conn, 4000, 'bad-auth');
    const pub = await verifySignature(m.pub, m.sig, 'tr-sig-v1|mac-auth|' + s.nonce);
    if (!pub) return this._kick(conn, 4001, 'bad-signature');
    if (s.stage === 'closed') return undefined;
    const id = await deviceId(pub);
    const old = this.macs.get(id);
    if (old && old !== conn) this._kick(old, 4009, 'replaced');
    s.deviceId = id;
    s.pub = m.pub;
    s.stage = 'ready';
    this._untrack(conn);
    this.macs.set(id, conn);
    this.log('mac online', id);
    return this._send(conn, { t: 'ready', macId: id });
  }

  async _authPhone(conn, m) {
    const s = conn.__tr;
    if (m.t !== 'connect' || typeof m.macId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(m.macId)) {
      return this._kick(conn, 4000, 'bad-connect');
    }
    const t = this.now();
    const recent = (this.phoneConnects.get(m.macId) || []).filter((ts) => t - ts < 60_000);
    recent.push(t);
    this.phoneConnects.set(m.macId, recent);
    if (recent.length > LIMITS.phoneConnectsPerMinute) return this._kick(conn, 4029, 'rate');
    const pub = await verifySignature(m.pub, m.sig, 'tr-sig-v1|phone-auth|' + s.nonce + '|' + m.macId);
    if (!pub) return this._kick(conn, 4001, 'bad-signature');
    if (s.stage === 'closed') return undefined;
    const mac = this.macs.get(m.macId);
    if (!mac) {
      this._send(conn, { t: 'error', code: 'offline' });
      return this._kick(conn, 4004, 'mac-offline');
    }
    if (mac.__tr.phones.size >= LIMITS.maxPhonesPerMac) {
      this._send(conn, { t: 'error', code: 'busy' });
      return this._kick(conn, 4029, 'busy');
    }
    s.deviceId = await deviceId(pub);
    s.pub = m.pub;
    s.macId = m.macId;
    s.stage = 'ready';
    this._untrack(conn);
    const peer = s.deviceId + ':' + s.id;
    mac.__tr.phones.set(peer, conn);
    this._send(mac, { t: 'peer-joined', peer, phoneId: s.deviceId, pub: s.pub });
    return this._send(conn, { t: 'ready', peer: m.macId });
  }

  _relay(conn, m) {
    const s = conn.__tr;
    if (m.body === undefined) return this._kick(conn, 4000, 'bad-msg');
    if (s.role === 'phone') {
      const mac = this.macs.get(s.macId);
      if (!mac) return this._kick(conn, 4004, 'mac-offline');
      return this._send(mac, { t: 'msg', from: s.deviceId + ':' + s.id, body: m.body });
    }
    const phone = typeof m.to === 'string' ? s.phones.get(m.to) : null;
    if (!phone) return this._send(conn, { t: 'error', code: 'no-peer', to: m.to });
    return this._send(phone, { t: 'msg', from: s.deviceId, body: m.body });
  }

  _send(conn, obj) {
    try { conn.send(JSON.stringify(obj)); } catch {}
  }

  _kick(conn, code, reason) {
    this._untrack(conn);
    try { conn.close(code, reason); } catch {}
    this.close(conn);
  }
}

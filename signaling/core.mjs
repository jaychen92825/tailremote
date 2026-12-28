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

/** Short, non-secret label for logs: first 6 characters of an id. */
export function shortId(id) {
  return typeof id === 'string' && id ? id.slice(0, 6) : undefined;
}

export class SignalingHub {
  /**
   * log(event, fields): structured, never message bodies, keys, signatures or
   * nonces. Connection ids ("c1", "c2"...) are sent to clients in the
   * challenge so phone, server and Mac logs can be matched up.
   *
   * turn: access to a TURN relay (turn.mjs), for the Macs it allows; null
   * without one. The hub only passes the access on, to the Mac that asks.
   */
  constructor({ now = () => Date.now(), log = () => {}, turn = null } = {}) {
    this.now = now;
    this.log = log;
    this.turn = turn;
    this.macs = new Map(); // macId -> conn
    this.phoneConnects = new Map(); // macId -> [timestamps]
    this.nextId = 1;
  }

  /** Call when a socket opens. Returns the per-connection state object. */
  open(conn, info = {}) {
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
      transport: info.transport || 'ws',
    };
    conn.__tr = state;
    this.log('conn-open', { conn: state.id, transport: state.transport, ...info.log });
    return state;
  }

  close(conn, code, reason) {
    const s = conn.__tr;
    if (!s || s.stage === 'closed') return;
    const stage = s.stage;
    s.stage = 'closed';
    this._untrack(conn);
    this.log('conn-close', { conn: s.id, role: s.role, stage, code, reason, ms: this.now() - s.openedAt });
    if (s.role === 'mac' && s.deviceId && this.macs.get(s.deviceId) === conn) {
      this.macs.delete(s.deviceId);
      for (const phone of s.phones.values()) this._kick(phone, 4004, 'mac-offline');
      this.log('mac-offline', { conn: s.id, mac: shortId(s.deviceId) });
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

    if (m.t === 'ping') return this._send(conn, { t: 'pong', ts: m.ts });

    switch (s.stage) {
      case 'hello':
        if (m.t !== 'hello' || !['mac', 'phone', 'diag'].includes(m.role) || m.v !== PROTOCOL_VERSION) {
          this.log('protocol-error', { conn: s.id, stage: 'hello', got: typeof m.t === 'string' ? m.t.slice(0, 16) : '?' });
          return this._kick(conn, 4000, 'bad-hello');
        }
        s.role = m.role;
        s.nonce = randomNonce();
        s.stage = 'auth';
        this._track(conn);
        this.log('hello', { conn: s.id, role: s.role });
        return this._send(conn, { t: 'challenge', nonce: s.nonce, v: PROTOCOL_VERSION, conn: s.id });
      case 'auth':
        s.stage = 'verifying';
        if (s.role === 'mac') return this._authMac(conn, m);
        if (s.role === 'phone') return this._authPhone(conn, m);
        return this._authDiag(conn, m);
      case 'verifying':
        return; // ignore until the signature check finishes
      case 'ready':
        if (m.t === 'msg') return this._relay(conn, m);
        if (m.t === 'diag-mac' && s.role === 'diag') return this._diagMac(conn, m);
        if (m.t === 'turn' && s.role === 'mac') return this._turnAccess(conn, m);
        this.log('protocol-error', { conn: s.id, stage: 'ready', got: m.t.slice(0, 16) });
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
    this.log('auth', { conn: s.id, role: 'mac', ok: Boolean(pub) });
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
    this.log('mac-online', { conn: s.id, mac: shortId(id) });
    // Said up front: a Mac asks for relay access only where there is some.
    return this._send(conn, { t: 'ready', macId: id, ...(this.turn?.allows(id) ? { turn: true } : {}) });
  }

  /** Short-lived relay access for one of this Mac's phones; servers is null when there is none. */
  async _turnAccess(conn, m) {
    const s = conn.__tr;
    const id = typeof m.id === 'string' && m.id.length <= 36 ? m.id : undefined;
    let servers = null;
    let error;
    if (this.turn?.allows(s.deviceId)) {
      try { servers = await this.turn.servers(); } catch (e) { error = e.message; }
    }
    this.log('turn-access', { conn: s.id, mac: shortId(s.deviceId), ok: Boolean(servers), error });
    if (s.stage === 'closed') return undefined;
    return this._send(conn, { t: 'turn', id, servers });
  }

  async _authPhone(conn, m) {
    const s = conn.__tr;
    if (m.t !== 'connect' || typeof m.macId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(m.macId)) {
      this.log('protocol-error', { conn: s.id, stage: 'connect' });
      return this._kick(conn, 4000, 'bad-connect');
    }
    const t = this.now();
    const recent = (this.phoneConnects.get(m.macId) || []).filter((ts) => t - ts < 60_000);
    recent.push(t);
    this.phoneConnects.set(m.macId, recent);
    if (recent.length > LIMITS.phoneConnectsPerMinute) {
      this.log('rate-limited', { conn: s.id, mac: shortId(m.macId) });
      this._send(conn, { t: 'error', code: 'rate' });
      return this._kick(conn, 4029, 'rate');
    }
    const pub = await verifySignature(m.pub, m.sig, 'tr-sig-v1|phone-auth|' + s.nonce + '|' + m.macId);
    this.log('auth', { conn: s.id, role: 'phone', ok: Boolean(pub), mac: shortId(m.macId) });
    if (!pub) {
      this._send(conn, { t: 'error', code: 'bad-signature' });
      return this._kick(conn, 4001, 'bad-signature');
    }
    if (s.stage === 'closed') return undefined;
    const mac = this.macs.get(m.macId);
    if (!mac) {
      this.log('phone-mac-offline', { conn: s.id, mac: shortId(m.macId) });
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
    this.log('phone-ready', { conn: s.id, phone: shortId(s.deviceId), mac: shortId(m.macId), macConn: mac.__tr.id });
    this._send(mac, { t: 'peer-joined', peer, phoneId: s.deviceId, pub: s.pub, conn: s.id });
    return this._send(conn, { t: 'ready', peer: m.macId, conn: s.id });
  }

  /** Diagnostics: proves WebSocket, WebCrypto and signature checks work, with no access to any Mac. */
  async _authDiag(conn, m) {
    const s = conn.__tr;
    if (m.t !== 'auth') return this._kick(conn, 4000, 'bad-auth');
    const pub = await verifySignature(m.pub, m.sig, 'tr-sig-v1|diag|' + s.nonce);
    this.log('auth', { conn: s.id, role: 'diag', ok: Boolean(pub) });
    if (!pub) {
      this._send(conn, { t: 'error', code: 'bad-signature' });
      return this._kick(conn, 4001, 'bad-signature');
    }
    if (s.stage === 'closed') return undefined;
    s.stage = 'ready';
    this._untrack(conn);
    this._track(conn); // swept like other sockets
    return this._send(conn, { t: 'ready', conn: s.id, serverTime: this.now() });
  }

  /** Diagnostics: is this Mac connected right now? (Yes/no only.) */
  _diagMac(conn, m) {
    const online = typeof m.macId === 'string' && this.macs.has(m.macId);
    return this._send(conn, { t: 'diag-mac', online });
  }

  _relay(conn, m) {
    const s = conn.__tr;
    if (m.body === undefined) return this._kick(conn, 4000, 'bad-msg');
    const kind = m.body && typeof m.body.k === 'string' ? m.body.k.slice(0, 16) : undefined;
    const ack = typeof m.id === 'string' && m.id.length <= 32 ? m.id : undefined;
    if (s.role === 'phone') {
      const mac = this.macs.get(s.macId);
      if (!mac) {
        if (ack) this._send(conn, { t: 'relayed', id: ack, ok: false, code: 'mac-offline' });
        return this._kick(conn, 4004, 'mac-offline');
      }
      this.log('relay', { conn: s.id, dir: 'phone->mac', kind, macConn: mac.__tr.id });
      this._send(mac, { t: 'msg', from: s.deviceId + ':' + s.id, body: m.body });
      if (ack) this._send(conn, { t: 'relayed', id: ack, ok: true });
      return undefined;
    }
    if (s.role !== 'mac') return this._kick(conn, 4000, 'bad-msg');
    const phone = typeof m.to === 'string' ? s.phones.get(m.to) : null;
    if (!phone) {
      this.log('relay-no-peer', { conn: s.id, kind });
      return this._send(conn, { t: 'error', code: 'no-peer', to: m.to });
    }
    this.log('relay', { conn: s.id, dir: 'mac->phone', kind, phoneConn: phone.__tr.id });
    return this._send(phone, { t: 'msg', from: s.deviceId, body: m.body });
  }

  _send(conn, obj) {
    try { conn.send(JSON.stringify(obj)); } catch {}
  }

  _kick(conn, code, reason) {
    this._untrack(conn);
    try { conn.close(code, reason); } catch {}
    this.close(conn, code, reason);
  }
}

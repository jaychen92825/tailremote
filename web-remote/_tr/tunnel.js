// HTTP over the control DataChannel (client side). Frame format matches
// macos/Sources/TailRemote/Remote/RemoteControlSession.swift:
//   [type:1][request id:4, big endian][payload]
export const T = { REQ_HEAD: 0x01, REQ_BODY: 0x02, REQ_END: 0x03, RES_HEAD: 0x11, RES_BODY: 0x12, RES_END: 0x13, PING: 0x20, PONG: 0x21 };
const enc = new TextEncoder();
const dec = new TextDecoder();

export function frame(type, id, payload = new Uint8Array(0)) {
  const out = new Uint8Array(5 + payload.length);
  out[0] = type;
  out[1] = (id >>> 24) & 0xff; out[2] = (id >>> 16) & 0xff; out[3] = (id >>> 8) & 0xff; out[4] = id & 0xff;
  out.set(payload, 5);
  return out;
}

export function parseFrame(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 5) return null;
  const id = ((bytes[1] << 24) >>> 0) + (bytes[2] << 16) + (bytes[3] << 8) + bytes[4];
  return { type: bytes[0], id, payload: bytes.subarray(5) };
}

// Text answers can come packed ("x-tr-encoding: deflate-raw") when the request
// says this page can unpack them. An older Mac ignores that and sends them plain.
export const canInflate = (() => {
  try { return Boolean(new DecompressionStream('deflate-raw')); } catch { return false; }
})();

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class TunnelClient {
  /** send(Uint8Array) may return a promise (used for backpressure). */
  constructor(send, { chunkSize = 60 * 1024, timeoutMs = 60_000 } = {}) {
    this.send = send;
    this.chunkSize = chunkSize;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = null;
    /** Frames received so far. */
    this.heard = 0;
  }

  async request({ method = 'GET', path, headers = {}, body }) {
    if (this.closed) throw this.closed;
    const id = this.nextId++;
    if (this.nextId > 0x7fffffff) this.nextId = 1;
    const bytes = body == null ? new Uint8Array(0) : body instanceof Uint8Array ? body : new Uint8Array(body);
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Remote request timed out')); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, status: 0, headers: {}, chunks: [] });
    });
    await this.send(frame(T.REQ_HEAD, id, enc.encode(JSON.stringify({ m: method, p: path, h: headers }))));
    for (let off = 0; off < bytes.length; off += this.chunkSize) {
      await this.send(frame(T.REQ_BODY, id, bytes.subarray(off, off + this.chunkSize)));
    }
    await this.send(frame(T.REQ_END, id));
    return result;
  }

  handle(data) {
    const f = parseFrame(data);
    if (!f) return;
    this.heard += 1;
    if (f.type === T.PONG) { this.onPong?.(); return; }
    const p = this.pending.get(f.id);
    if (!p) return;
    if (f.type === T.RES_HEAD) {
      try {
        const head = JSON.parse(dec.decode(f.payload));
        p.status = head.s | 0;
        p.headers = head.h && typeof head.h === 'object' ? head.h : {};
      } catch { p.status = 502; }
    } else if (f.type === T.RES_BODY) {
      p.chunks.push(f.payload.slice());
    } else if (f.type === T.RES_END) {
      clearTimeout(p.timer);
      this.pending.delete(f.id);
      const size = p.chunks.reduce((n, c) => n + c.length, 0);
      const body = new Uint8Array(size);
      let off = 0;
      for (const c of p.chunks) { body.set(c, off); off += c.length; }
      const { 'x-tr-encoding': packed, ...headers } = p.headers;
      const status = p.status || 502;
      if (packed !== 'deflate-raw') { p.resolve({ status, headers, body }); return; }
      inflate(body).then(
        (plain) => p.resolve({ status, headers, body: plain }),
        () => p.reject(new Error('Remote response could not be unpacked')),
      );
    }
  }

  close(error = new Error('Remote connection closed')) {
    this.closed = error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
  }
}

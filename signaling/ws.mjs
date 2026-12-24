// Minimal WebSocket (RFC 6455) server side for node:http, text frames only.
// No dependencies, so the signaling service runs on a bare Node install.
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Completes the upgrade and returns a connection with send(text), close(code,
 * reason) and the callbacks onmessage(text) / onclose(code, reason, byPeer).
 * Returns null (and answers 400) if the request isn't a valid WebSocket
 * upgrade. `head` is what Node already read past the request headers (frames
 * a client or proxy sent right behind the upgrade request); it is parsed
 * first, so nothing is lost.
 */
export function acceptWebSocket(req, socket, head = Buffer.alloc(0), { maxPayload = 64 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);

  let buf = Buffer.alloc(0);
  let fragments = null;
  let closed = false;
  let closeCode = 1006;
  let closeReason = '';
  let closedByPeer = true;
  const conn = {
    onmessage: () => {},
    onclose: () => {},
    send(text) {
      if (closed) return;
      socket.write(frame(0x1, Buffer.from(text, 'utf8')));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closeCode = code;
      closeReason = String(reason);
      closedByPeer = false;
      const r = Buffer.from(String(reason).slice(0, 100), 'utf8');
      const p = Buffer.alloc(2 + r.length);
      p.writeUInt16BE(code, 0);
      r.copy(p, 2);
      try { socket.write(frame(0x8, p)); } catch {}
      finish();
      socket.end();
      setTimeout(() => socket.destroy(), 1000).unref();
    },
  };
  function finish() {
    if (closed) return;
    closed = true;
    conn.onclose(closeCode, closeReason, closedByPeer);
  }
  function onData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const op = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(maxPayload)) return conn.close(1009, 'too big'); len = Number(big); off = 10; }
      if (!masked) return conn.close(1002, 'unmasked');
      if (len > maxPayload) return conn.close(1009, 'too big');
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      if (op === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!closed) {
          try { socket.write(frame(0x8, payload.subarray(0, 2))); } catch {}
          closeCode = code; closeReason = reason; closedByPeer = true;
          finish();
          socket.end();
        }
        return;
      }
      if (op === 0x9) { if (!closed) socket.write(frame(0xA, payload)); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x0) {
        if (op === 0x1) fragments = [];
        if (!fragments) return conn.close(1002, 'bad continuation');
        fragments.push(payload);
        if (fragments.reduce((n, b) => n + b.length, 0) > maxPayload) return conn.close(1009, 'too big');
        if (fin) {
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = null;
          conn.onmessage(text);
        }
        continue;
      }
      return conn.close(1003, 'binary not supported');
    }
  }
  socket.on('data', onData);
  socket.on('close', finish);
  socket.on('error', (err) => { closeReason = closeReason || 'socket error: ' + (err.code || err.message); finish(); });
  // Frames that arrived with the upgrade come first, in order. Parsed in a
  // microtask: after the caller has set onmessage, before any later socket data.
  if (head && head.length) {
    buf = Buffer.from(head);
    queueMicrotask(() => onData(Buffer.alloc(0)));
  }
  return conn;
}

function frame(op, payload) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x80 | op, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

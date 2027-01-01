// A small MQTT 3.1.1 client over WebSocket: connect, subscribe, publish at
// QoS 0. No dependencies; runs in browsers and in Node 22+.
const te = new TextEncoder();
const td = new TextDecoder();

export function mqttString(text) {
  const b = te.encode(text);
  if (b.length > 65535) throw new Error('mqtt string too long');
  return Uint8Array.from([b.length >> 8, b.length & 255, ...b]);
}

export function mqttPacket(head, ...parts) {
  const size = parts.reduce((n, p) => n + p.length, 0);
  const lead = [head];
  let rest = size;
  do { const d = rest % 128; rest = Math.floor(rest / 128); lead.push(rest ? d | 128 : d); } while (rest);
  const out = new Uint8Array(lead.length + size);
  out.set(lead);
  let at = lead.length;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Splits a byte stream into packets: push(bytes) calls onPacket(head, body). */
export function mqttParser(onPacket, maxBody = 128 * 1024) {
  let buf = new Uint8Array(0);
  return (bytes) => {
    const all = new Uint8Array(buf.length + bytes.length);
    all.set(buf); all.set(bytes, buf.length);
    buf = all;
    for (;;) {
      let size = 0, shift = 1, i = 1;
      for (;; i++) {
        if (i > 4) throw new Error('mqtt: bad length');
        if (i >= buf.length) return;
        size += (buf[i] & 127) * shift;
        shift *= 128;
        if (!(buf[i] & 128)) break;
      }
      if (size > maxBody) throw new Error('mqtt: packet too big');
      const end = i + 1 + size;
      if (buf.length < end) return;
      const head = buf[0];
      const body = buf.slice(i + 1, end);
      buf = buf.slice(end);
      onPacket(head, body);
    }
  };
}

/** Topic, flags and payload text of a PUBLISH packet. */
export function mqttPublished(head, body) {
  const n = (body[0] << 8) | body[1];
  let at = 2 + n;
  if (body.length < at) throw new Error('mqtt: bad publish');
  if ((head >> 1) & 3) at += 2; // packet id; only QoS 0 is asked for
  return { topic: td.decode(body.slice(2, 2 + n)), retained: (head & 1) === 1, text: td.decode(body.slice(at)) };
}

/**
 * Connects to a broker. Resolves once it has accepted the client; rejects with
 * an Error whose `stage` says how far it came: 'open' (network, TLS or the
 * WebSocket itself) or 'login' (the broker refused or didn't answer).
 */
export function mqttConnect(url, { onMessage = () => {}, onClose = () => {}, timeoutMs = 10000, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((resolve, reject) => {
    let stage = 'open', up = false, done = false, pinger = null, unanswered = 0, nextId = 1;
    const waiting = new Map();
    const ws = new WebSocketImpl(url, 'mqtt');
    ws.binaryType = 'arraybuffer';
    const end = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(pinger);
      for (const w of waiting.values()) w.reject(new Error(why));
      waiting.clear();
      try { ws.close(); } catch {}
      if (up) onClose(why);
      else reject(Object.assign(new Error(why), { stage }));
    };
    const timer = setTimeout(() => end('timeout'), timeoutMs);
    const send = (bytes) => { if (!done && ws.readyState === 1) ws.send(bytes); };
    const client = {
      url,
      publish(topic, text) { send(mqttPacket(0x30, mqttString(topic), te.encode(text))); },
      subscribe(topic) {
        const id = nextId++;
        return new Promise((ok, no) => {
          const t = setTimeout(() => { waiting.delete(id); no(new Error('no answer to subscribe')); }, timeoutMs);
          waiting.set(id, { resolve: () => { clearTimeout(t); ok(); }, reject: (e) => { clearTimeout(t); no(e); } });
          send(mqttPacket(0x82, [id >> 8, id & 255], mqttString(topic), [0]));
        });
      },
      end() { send(mqttPacket(0xe0)); end('ended here'); },
      get open() { return up && !done; },
    };
    const parse = mqttParser((head, body) => {
      const type = head >> 4;
      if (type === 2 && !up) {
        if (body[1] !== 0) return end('broker refused, code ' + body[1]);
        up = true;
        clearTimeout(timer);
        pinger = setInterval(() => {
          if (++unanswered > 2) return end('broker stopped answering');
          send(mqttPacket(0xc0));
        }, 25000);
        pinger.unref?.();
        resolve(client);
      } else if (type === 9) {
        const w = waiting.get((body[0] << 8) | body[1]);
        waiting.delete((body[0] << 8) | body[1]);
        if (body[2] === 0x80) w?.reject(new Error('broker refused the subscription'));
        else w?.resolve();
      } else if (type === 13) {
        unanswered = 0;
      } else if (type === 3) {
        onMessage(mqttPublished(head, body));
      }
    });
    ws.onopen = () => {
      stage = 'login';
      const id = 'c' + Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(36).padStart(2, '0')).join('');
      // Protocol "MQTT" level 4, clean session, keep-alive 60 s, no will.
      send(mqttPacket(0x10, mqttString('MQTT'), [4, 2, 0, 60], mqttString(id)));
    };
    ws.onmessage = ({ data }) => {
      try { parse(typeof data === 'string' ? te.encode(data) : new Uint8Array(data)); } catch (e) { end(e.message); }
    };
    ws.onerror = () => end('connection failed');
    ws.onclose = (e) => end('connection closed' + (e?.code ? ' (' + e.code + ')' : ''));
  });
}

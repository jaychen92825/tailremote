// The app's present signaling server (signaling/core.mjs, on Cloudflare) as
// another way to pass the same sealed messages, to compare it with MQTT. The
// test Mac signs in with a key of its own, so the real one isn't touched and
// nothing on the server changes.
import { sign } from '../../../web-remote/_tr/crypto.js';
import { msg } from '../../../web-remote/_tr/protocol.js';

function openSocket(url, { onFrame, onClose, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let stage = 'open', up = false, done = false, pinger = null;
    const end = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(pinger);
      try { ws.close(); } catch {}
      if (up) onClose(why); else reject(Object.assign(new Error(why), { stage }));
    };
    const timer = setTimeout(() => end('timeout'), timeoutMs);
    const io = {
      send(value) { if (!done && ws.readyState === 1) ws.send(JSON.stringify(value)); },
      reached() { stage = 'login'; },
      ready() {
        up = true;
        clearTimeout(timer);
        pinger = setInterval(() => io.send({ t: 'ping' }), 25000);
        pinger.unref?.();
        resolve(io);
      },
      end,
      get open() { return up && !done; },
    };
    ws.onmessage = ({ data }) => { let m; try { m = JSON.parse(data); } catch { return; } onFrame(m, io); };
    ws.onopen = () => io.send({ t: 'hello', role: onFrame.role, v: 1 });
    ws.onerror = () => end('connection failed');
    ws.onclose = (e) => end('connection closed' + (e?.code ? ' (' + e.code + ')' : ''));
  });
}

/** Mac side. onMessage({topic, text, reply}) like an MQTT client's, plus the way back. */
export async function workerMac(url, cfg, privateKey, { topic, onMessage, onClose = () => {}, timeoutMs = 10000 }) {
  const onFrame = async (m, io) => {
    if (m.t === 'challenge') { io.reached(); io.send({ t: 'auth', pub: cfg.macPub, sig: await sign(privateKey, 'tr-sig-v1|mac-auth|' + m.nonce) }); }
    else if (m.t === 'ready') io.ready();
    else if (m.t === 'msg' && typeof m.body?.w === 'string') onMessage({ topic, text: m.body.w, reply: (w) => io.send({ t: 'msg', to: m.from, body: { k: 'test', w } }) });
  };
  onFrame.role = 'mac';
  const io = await openSocket(url, { onFrame, onClose, timeoutMs });
  return { subscribe: async () => {}, publish() {}, end: () => io.end('ended here'), get open() { return io.open; } };
}

/**
 * Phone side. Fails with stage 'open' (can't reach the server) or 'login';
 * `code` 'offline' means the server works but the Mac isn't there.
 */
export async function workerPhone(url, cfg, privateKey, { onText, timeoutMs = 10000 }) {
  const onFrame = async (m, io) => {
    if (m.t === 'challenge') { io.reached(); io.send({ t: 'connect', macId: cfg.macId, pub: cfg.phonePub, sig: await sign(privateKey, msg.phoneAuth(m.nonce, cfg.macId)) }); }
    else if (m.t === 'ready') io.ready();
    else if (m.t === 'error') io.end(String(m.code));
    else if (m.t === 'msg' && typeof m.body?.w === 'string') onText(m.body.w);
  };
  onFrame.role = 'phone';
  const io = await openSocket(url, { onFrame, onClose: () => {}, timeoutMs });
  return { publish: (_, w) => io.send({ t: 'msg', body: { k: 'test', w } }), end: () => io.end('ended here'), get open() { return io.open; } };
}

// A Mac that can only be reached over the relay, for the remote page in a real
// browser: it answers in the same page, serves the real viewer through the
// tunnel and sends it a moving picture.
import http from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../signaling/server.mjs';
import { startTurn } from './turn.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
// Leads nowhere (RFC 5737); the relay knows it as this computer.
const ALIAS = '192.0.2.1';

/** Runs in the page. */
async function installMac({ alias, servers, files, name = 'Studio' }) {
  const { b64url, sha256B64, sign } = await import('/_tr/crypto.js');
  const { msg } = await import('/_tr/protocol.js');
  const { T, frame, parseFrame } = await import('/_tr/tunnel.js');
  const { store } = await import('/_tr/store.js');
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const id = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))).slice(0, 22);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const mac = (window.macs ??= {})[name] = window.mac = { links: [], pictures: [], offers: [], requests: [], notes: [], pings: 0, relayAsked: 0, away: false, held: null };
  const status = { name, platform: 'macos', screenRecording: true, sameDevice: false, virtualDisplays: false, codecs: ['H264'], update: null,
    displays: [{ id: 'display-1', name: 'Display', primary: true, width: 640, height: 360, pixelWidth: 640, pixelHeight: 360, refreshRate: 60, isVirtual: false, cursorBaked: false }] };

  const accept = async (pc, sdp, ready = () => {}) => {
    // The phone does the reaching, and gets there only through the relay.
    await pc.setRemoteDescription({ type: 'offer', sdp: sdp.split('\r\n').filter((l) => !l.startsWith('a=candidate:')).join('\r\n') });
    ready();
    await pc.setLocalDescription(await pc.createAnswer());
    while (pc.iceGatheringState !== 'complete') await new Promise((r) => setTimeout(r, 10));
    return pc.localDescription.sdp.replace(/[-\w]+\.local/g, alias);
  };

  const picture = async (sdp) => {
    const pc = new RTCPeerConnection();
    mac.pictures.push(pc);
    pc.ondatachannel = ({ channel }) => { channel.onmessage = () => {}; };
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext('2d');
    let n = 0;
    setInterval(() => { context.fillStyle = `hsl(${n++ % 360} 70% 50%)`; context.fillRect(0, 0, 640, 360); }, 33);
    const stream = canvas.captureStream(30);
    return accept(pc, sdp, () => pc.addTrack(stream.getVideoTracks()[0], stream));
  };

  const respond = async ({ m, p }, body) => {
    const json = (value) => [200, 'application/json', enc.encode(JSON.stringify(value))];
    const [pathname] = p.split('?');
    mac.requests.push(`${m} ${p}`);
    if (pathname === '/api/offer') return json({ sessionID: `picture-${mac.pictures.length + 1}`, sdp: await picture(JSON.parse(dec.decode(body)).sdp) });
    if (pathname === '/api/status') return json(status);
    if (pathname.startsWith('/api/')) return json({ ok: true });
    const res = await fetch(files + pathname);
    return [res.status, res.headers.get('content-type'), new Uint8Array(await res.arrayBuffer())];
  };

  const control = async (sdp) => {
    const pc = new RTCPeerConnection();
    mac.links.push(pc);
    pc.ondatachannel = ({ channel }) => {
      channel.binaryType = 'arraybuffer';
      const asked = new Map();
      channel.onmessage = async ({ data }) => {
        const f = parseFrame(data);
        if (f.type === T.PING) { mac.pings += 1; if (f.payload.length) mac.notes.push(dec.decode(f.payload)); channel.send(frame(T.PONG, 0)); }
        if (f.type === T.REQ_HEAD) asked.set(f.id, { head: JSON.parse(dec.decode(f.payload)), body: [] });
        if (f.type === T.REQ_BODY) asked.get(f.id).body.push(...f.payload);
        if (f.type !== T.REQ_END) return;
        const { head, body } = asked.get(f.id);
        asked.delete(f.id);
        const [s, type, out] = await respond(head, new Uint8Array(body));
        if (channel.readyState !== 'open') return;
        channel.send(frame(T.RES_HEAD, f.id, enc.encode(JSON.stringify({ s, h: { 'content-type': type } }))));
        for (let at = 0; at < out.length; at += 16_000) channel.send(frame(T.RES_BODY, f.id, out.subarray(at, at + 16_000)));
        channel.send(frame(T.RES_END, f.id));
      };
    };
    return accept(pc, sdp);
  };

  const ws = new WebSocket(location.origin.replace('http', 'ws') + '/v1/ws');
  const phones = new Map();
  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', role: 'mac', v: 1 }));
  await new Promise((ready) => {
    ws.onmessage = async ({ data }) => {
      const m = JSON.parse(data);
      if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', pub: b64url(raw), sig: await sign(pair.privateKey, 'tr-sig-v1|mac-auth|' + m.nonce) }));
      if (m.t === 'ready') ready();
      if (m.t === 'peer-joined') phones.set(m.peer, m);
      if (m.t !== 'msg' || mac.away) return;
      // Answers later: once the test calls every function in here.
      if (mac.held) await new Promise((go) => mac.held.push(go));
      const send = (body) => ws.send(JSON.stringify({ t: 'msg', to: m.from, body }));
      if (m.body.k === 'relay-req') { mac.relayAsked += 1; send({ k: 'relay', nonce: m.body.nonce, servers }); }
      if (m.body.k !== 'offer') return;
      mac.offers.push(m.body.relay === true ? 'relay' : 'direct');
      const sdp = await control(m.body.sdp);
      send({ k: 'answer', nonce: m.body.nonce, sdp, sig: await sign(pair.privateKey, msg.answer(id, phones.get(m.from).phoneId, m.body.nonce, await sha256B64(sdp))) });
    };
  });
  await store.putMac({ macId: id, pub: b64url(raw), name, paired: Date.now() });
}

/** Everything the remote page needs; `page` is its folder (the current one, or an older one to compare with). */
export async function startRelayMac({ page = path.join(root, 'web-remote'), web = path.join(root, 'web') } = {}) {
  const signaling = await startServer({ port: 0, log: () => {}, staticDir: page });
  const turn = await startTurn({ alias: ALIAS });
  const files = http.createServer(async (req, res) => {
    const name = new URL(req.url, 'http://x').pathname;
    const file = name === '/' || name.startsWith('/display/') ? 'index.html' : name.slice(1);
    try {
      const content = await readFile(path.join(web, file));
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'access-control-allow-origin': '*' }).end(content);
    } catch {
      res.writeHead(404, { 'access-control-allow-origin': '*' }).end();
    }
  });
  files.listen(0, '127.0.0.1');
  await once(files, 'listening');
  const settings = { alias: ALIAS, servers: turn.servers, files: `http://127.0.0.1:${files.address().port}` };
  return {
    url: `http://127.0.0.1:${signaling.port}/_tr/`,
    turn,
    install: `(${installMac.toString()})(${JSON.stringify(settings)})`,
    /** One more, with another name; `window.macs` has them all. */
    installAs: (name) => `(${installMac.toString()})(${JSON.stringify({ ...settings, name })})`,
    close() { files.close(); turn.close(); return signaling.close(); },
  };
}

/** Opens the remote page and connects; resolves once there is a picture. */
export async function openRelayViewer(cdp, mac, install = mac.install) {
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 760, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: mac.url });
  await cdp.wait(`document.readyState === 'complete' && document.getElementById('title').textContent !== ''`);
  await cdp.evaluate(install);
  // The page was drawn before it had a Mac.
  await cdp.evaluate(`window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: document.getElementById('viewer').contentWindow, data: { type: 'tr-disconnect' } }))`);
  await cdp.wait(`document.getElementById('primary').textContent === 'Connect'`);
  await cdp.evaluate(`document.getElementById('primary').click()`);
  await cdp.wait(picture, 20_000);
}

/** Code for the viewer in the remote page's frame. */
export const inViewer = (code) => `document.getElementById('viewer').contentWindow.eval(${JSON.stringify(code)})`;

/** True once the viewer shows a moving picture. */
export const picture = `document.getElementById('viewer').classList.contains('shown') && Boolean(${inViewer(`(() => {
  const video = document.getElementById('screen');
  return video?.videoWidth > 0 && !video.paused && document.getElementById('connection')?.hidden;
})()`)})`;

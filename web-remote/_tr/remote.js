// Remote bootstrap: pairing, signaling, the control connection and the
// viewer frame. Security model: docs/NATIVE_P2P_IMPLEMENTATION.md (D4).
import { b64urlDecode, createPhoneKey, hmac, nonce, sha256B64, sign, verify } from './crypto.js';
import { msg } from './protocol.js';
import { store } from './store.js';
import { TunnelClient, T, frame } from './tunnel.js';

export const ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }];
window.__trRemoteIceServers = ICE_SERVERS;

const $ = (id) => document.getElementById(id);
const zh = /^zh/i.test(navigator.language || '');
const tr = (en, cn) => (zh ? cn : en);

async function phoneKey() {
  let key = await store.getKey();
  if (!key) {
    key = await createPhoneKey();
    await store.setKey(key);
  }
  return key;
}

/** Opens the signaling socket and joins the given Mac. */
function signal(macId, key) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/v1/ws');
    const waiters = [];
    const inbox = [];
    let ready = false;
    const fail = (msg) => { if (!ready) reject(new Error(msg)); ws.close(); };
    const timer = setTimeout(() => fail(tr('The signaling server did not answer', '信令服务器没有响应')), 10_000);
    const api = {
      send: (body) => ws.send(JSON.stringify({ t: 'msg', body })),
      next(match, ms = 20_000) {
        const i = inbox.findIndex(match);
        if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
        return new Promise((ok, bad) => {
          const w = { match, ok, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); bad(new Error(tr('The Mac did not answer', 'Mac 没有回应'))); }, ms) };
          waiters.push(w);
        });
      },
      close: () => ws.close(),
    };
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send('{"t":"ping"}'); }, 25_000);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', role: 'phone', v: 1 }));
    ws.onclose = () => { clearInterval(ping); clearTimeout(timer); fail(tr('Lost the signaling server', '和信令服务器断开了')); };
    ws.onerror = () => {};
    ws.onmessage = async (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'challenge') {
        ws.send(JSON.stringify({ t: 'connect', macId, pub: key.pub, sig: await sign(key.privateKey, msg.phoneAuth(m.nonce, macId)) }));
      } else if (m.t === 'ready') {
        ready = true;
        clearTimeout(timer);
        resolve(api);
      } else if (m.t === 'error') {
        if (!ready) reject(new Error(m.code === 'offline' ? tr('The Mac is offline', 'Mac 不在线') : m.code));
      } else if (m.t === 'msg' && m.body) {
        const i = waiters.findIndex((w) => w.match(m.body));
        if (i >= 0) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.ok(m.body); } else inbox.push(m.body);
      }
    };
  });
}

// ---- Pairing ----

export function readPairingLink() {
  const m = location.hash.match(/^#pair=([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(b64urlDecode(m[1])));
    if (p.v !== 1 || !/^[A-Za-z0-9_-]{22}$/.test(p.m) || typeof p.k !== 'string' || typeof p.c !== 'string') return null;
    return p;
  } catch { return null; }
}

export async function pair(link, deviceName) {
  if (link.e && Date.now() / 1000 > link.e) throw new Error(tr('This pairing code has expired. Make a new one on the Mac.', '配对码已过期，请在 Mac 上重新生成。'));
  const key = await phoneKey();
  const sig = await signal(link.m, key);
  try {
    const n = nonce();
    const ts = Date.now();
    const message = msg.pair(link.m, key.pub, n, ts);
    sig.send({ k: 'pair-req', nonce: n, ts, name: deviceName, proof: await hmac(b64urlDecode(link.c), message), sig: await sign(key.privateKey, message) });
    const reply = await sig.next((b) => b.nonce === n, 120_000);
    if (reply.k === 'pair-denied') throw new Error(tr('The Mac denied pairing', 'Mac 拒绝了配对'));
    if (reply.k !== 'pair-ok') throw new Error(reply.code === 'pairing-expired' ? tr('This pairing code is no longer valid', '配对码已失效') : tr('Pairing failed', '配对失败'));
    if (!await verify(link.k, reply.sig, msg.pairOk(link.m, key.id, n))) throw new Error(tr('The answer was not signed by this Mac', '回复不是这台 Mac 签的'));
    const mac = { macId: link.m, pub: link.k, name: link.n || 'Mac', paired: Date.now() };
    await store.putMac(mac);
    return mac;
  } finally {
    sig.close();
  }
}

// ---- Connecting ----

function isTailscaleIp(ip) {
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip || '') || /^fd7a:115c:a1e0/i.test(ip || '');
}

function waitGathering(pc, ms) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((ok) => {
    const t = setTimeout(ok, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); ok(); } });
  });
}

/**
 * Opens the control session to a paired Mac. Resolves with the tunnel and
 * diagnostics once the DataChannel is open. The signaling socket is closed
 * right after, so a signaling outage doesn't touch the live connection.
 */
export async function connect(mac, onStatus = () => {}) {
  const t0 = performance.now();
  const key = await phoneKey();
  onStatus(tr('Finding your Mac…', '正在找你的 Mac…'));
  const sig = await signal(mac.macId, key);
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  try {
    pc.addTransceiver('video', { direction: 'recvonly' });
    const dc = pc.createDataChannel('tunnel', { ordered: true });
    dc.binaryType = 'arraybuffer';
    await pc.setLocalDescription(await pc.createOffer());
    await waitGathering(pc, 3000);
    // Never offer Tailscale addresses: the remote path must work without it.
    const offer = pc.localDescription.sdp.split('\r\n')
      .filter((l) => !(l.startsWith('a=candidate:') && isTailscaleIp(l.split(' ')[4])))
      .join('\r\n');
    const n = nonce();
    const ts = Date.now();
    onStatus(tr('Connecting directly…', '正在直连…'));
    sig.send({ k: 'offer', nonce: n, ts, sdp: offer, sig: await sign(key.privateKey, msg.offer(mac.macId, key.id, n, ts, await sha256B64(offer))) });
    const reply = await sig.next((b) => b.nonce === n, 20_000);
    if (reply.k !== 'answer') {
      const reasons = { 'not-paired': tr('This phone is not paired with the Mac any more. Pair it again.', '这台手机已不在 Mac 的配对列表里，请重新配对。'), busy: tr('The Mac has too many remote connections', 'Mac 的远程连接太多了') };
      throw new Error(reasons[reply.code] || tr('The Mac refused the connection', 'Mac 拒绝了连接'));
    }
    // The answer carries the Mac's DTLS fingerprint; it must be signed by the
    // Mac key pinned at pairing, or the signaling server could sit in between.
    if (!await verify(mac.pub, reply.sig, msg.answer(mac.macId, key.id, n, await sha256B64(reply.sdp)))) {
      throw new Error(tr('The answer was not signed by your Mac. Not connecting.', '回复不是你的 Mac 签的，已停止连接。'));
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: reply.sdp });
    await new Promise((ok, bad) => {
      if (dc.readyState === 'open') return ok();
      const timer = setTimeout(() => bad(new Error(tr('No direct path to the Mac was found on this network', '这个网络下找不到到 Mac 的直连路径'))), 15_000);
      dc.onopen = () => { clearTimeout(timer); ok(); };
      pc.addEventListener('iceconnectionstatechange', () => { if (pc.iceConnectionState === 'failed') { clearTimeout(timer); bad(new Error(tr('No direct path to the Mac was found on this network', '这个网络下找不到到 Mac 的直连路径'))); } });
    });
    sig.close();
    const send = async (bytes) => {
      while (dc.bufferedAmount > 4 * 1024 * 1024) await new Promise((r) => setTimeout(r, 10));
      if (dc.readyState !== 'open') throw new Error('closed');
      dc.send(bytes);
    };
    const tunnel = new TunnelClient(send);
    dc.onmessage = (e) => tunnel.handle(e.data);
    dc.onclose = () => tunnel.close();
    const keepalive = setInterval(() => { if (dc.readyState === 'open') dc.send(frame(T.PING, 0)); }, 15_000);
    pc.addEventListener('connectionstatechange', () => { if (pc.connectionState === 'closed' || pc.connectionState === 'failed') clearInterval(keepalive); });
    return { pc, dc, tunnel, setupMs: Math.round(performance.now() - t0) };
  } catch (error) {
    sig.close();
    pc.close();
    throw error;
  }
}

/** Which path the selected candidate pair uses: LAN, Direct P2P, Relay or Tailscale. */
export async function pathInfo(pc) {
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
  if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
  if (!pair) return null;
  const l = stats.get(pair.localCandidateId) || {};
  const r = stats.get(pair.remoteCandidateId) || {};
  const isTs = isTailscaleIp;
  const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip || '');
  let kind = 'Direct P2P';
  if (l.candidateType === 'relay' || r.candidateType === 'relay') kind = 'Relay';
  else if (isTs(l.address) || isTs(r.address)) kind = 'Tailscale';
  else if (isPrivate(l.address) && isPrivate(r.address)) kind = 'LAN';
  return { kind, local: `${l.candidateType} ${l.address || ''}:${l.port || ''}`, remote: `${r.candidateType} ${r.address || ''}:${r.port || ''}`,
    rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
}

/** Lets the service worker hand the viewer frame's requests to the tunnel. */
export async function startBridge(tunnel) {
  if (!('serviceWorker' in navigator)) throw new Error(tr('This browser can\'t run the remote viewer (no service workers)', '这个浏览器不支持远程查看（没有 Service Worker）'));
  await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  if (!navigator.serviceWorker.controller) {
    await new Promise((ok) => navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true }));
  }
  const onMessage = async (event) => {
    if (event.data?.type !== 'tr-request') return;
    const port = event.ports[0];
    try {
      const r = await tunnel.request({ method: event.data.method, path: event.data.path, headers: event.data.headers, body: event.data.body });
      port.postMessage(r, [r.body.buffer]);
    } catch (error) {
      port.postMessage({ status: 502, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode(String(error.message || error)) });
    }
  };
  navigator.serviceWorker.addEventListener('message', onMessage);
  navigator.serviceWorker.controller.postMessage({ type: 'tr-bridge' });
  return () => {
    navigator.serviceWorker.removeEventListener('message', onMessage);
    navigator.serviceWorker.controller?.postMessage({ type: 'tr-bridge-off' });
  };
}

export { store, phoneKey, tr, $ };

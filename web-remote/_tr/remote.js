// Remote bootstrap: pairing, signaling, the control connection and the
// viewer frame. Security model: docs/NATIVE_P2P_IMPLEMENTATION.md (D4).
import { b64urlDecode, hmac, nonce, sha256B64, sign, verify } from './crypto.js';
import { loadDeviceKey } from './keys.js';
import { msg } from './protocol.js';
import { openSignal } from './signal.js';
import { store } from './store.js';
import { StaticCache, cacheable } from './static-cache.js';
import { TunnelClient, T, canInflate, frame } from './tunnel.js';

export const ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }];
window.__trRemoteIceServers = ICE_SERVERS;

const $ = (id) => document.getElementById(id);
const zh = /^zh/i.test(navigator.language || '');
const tr = (en, cn) => (zh ? cn : en);

const PAIR_ERRORS = {
  'pairing-expired': ['This pairing code has expired or was already used. Scan the one the Mac shows now.', '配对码已过期或已用过，请扫 Mac 上现在显示的码。'],
  'pairing-closed': ['The Mac closed this pairing code after wrong attempts. Scan the one it shows now.', 'Mac 因为多次错误已关闭这个配对码，请扫它现在显示的码。'],
  'bad-signature': ['The Mac could not verify this device\'s signature.', 'Mac 无法验证这台设备的签名。'],
  stale: ['The request was too old when it reached the Mac. Check that this device\'s clock is set automatically, then try again.', '请求到达 Mac 时已过期。请确认这台设备的时间是自动设置的，然后重试。'],
  'bad-request': ['The Mac could not read the pairing request.', 'Mac 读不懂这个配对请求。'],
  'unknown-peer': ['The Mac did not see this device join. Try again.', 'Mac 没看到这台设备加入，请重试。'],
};

function pairError(code) {
  const e = PAIR_ERRORS[code];
  return e ? tr(e[0], e[1]) : tr('Pairing failed', '配对失败') + (code ? ` (${code})` : '');
}

/** Checks the browser features the phone page needs; each is a diagnostics step. */
export async function preflight(log) {
  if (!window.isSecureContext) {
    log('secure-context', 'failed', { error: 'page is not HTTPS' });
    throw new Error(tr('Open this page over HTTPS.', '请用 HTTPS 打开这个页面。'));
  }
  log('secure-context', 'ok');
  if (!globalThis.crypto?.subtle) {
    log('webcrypto', 'failed', { error: 'crypto.subtle missing' });
    throw new Error(tr('This browser has no WebCrypto here.', '这个浏览器在这里没有 WebCrypto。'));
  }
  log('webcrypto', 'ok');
  if (!globalThis.indexedDB) {
    log('indexeddb', 'failed', { error: 'indexedDB missing' });
    throw new Error(tr('This browser has no storage (IndexedDB) here, so it can\'t keep a device key.', '这个浏览器在这里没有 IndexedDB，无法保存设备密钥。'));
  }
  try {
    await store.listMacs();
    log('indexeddb', 'ok');
  } catch (e) {
    log('indexeddb', 'failed', { error: e.name + ': ' + e.message });
    throw new Error(tr('This browser blocked storage (IndexedDB). Private mode can do that.', '浏览器阻止了存储（IndexedDB），无痕模式可能会这样。'));
  }
}

let keyNotice = null;

/** Why the phone needs pairing again, if its old key couldn't be used. */
export function deviceKeyNotice() { return keyNotice; }

async function phoneKey(log = () => {}) {
  try {
    const result = await loadDeviceKey(store, log);
    if (result.status === 'regenerated' && result.pairedMacs > 0) {
      keyNotice = tr('This device\'s saved key could not be used, so it got a new one. Pair it with your Mac again.', '这台设备保存的密钥无法使用，已生成新的密钥。请重新和 Mac 配对。');
    }
    return result.key;
  } catch (e) {
    throw new Error(tr('Could not create or read this device\'s key: ', '无法生成或读取这台设备的密钥：') + e.message);
  }
}

function signalFailureText(e) {
  if (e.message === 'mac-offline' || e.serverCode === 'offline') return tr('The Mac isn\'t online. Check that it is awake and that its TailRemote menu shows remote access as Online.', 'Mac 不在线。请确认它没有睡眠，并且 TailRemote 菜单里的远程访问显示「在线」。');
  const stage = {
    'ws-open': tr('Could not open a WebSocket to the signaling server', '无法和信令服务器建立 WebSocket'),
    'poll-open': tr('Can\'t reach the signaling server. Check this device\'s network', '连不上信令服务器，请检查这台设备的网络'),
    challenge: tr('The signaling server did not send its challenge', '信令服务器没有发来 Challenge'),
    sign: tr('This browser could not sign with the device key', '浏览器无法用设备密钥签名'),
    ready: tr('The signaling server did not accept this device', '信令服务器没有接受这台设备'),
    answer: tr('The Mac did not answer', 'Mac 没有回应'),
  }[e.stage];
  // What exactly went wrong is in the connection details.
  if (stage) return stage + tr('.', '。');
  return tr('Signaling failed', '信令失败') + (e.message ? ` (${e.message})` : '');
}

/** The phone and the Mac couldn't meet at the signaling server: another way in may still work. */
const signalError = (e) => Object.assign(new Error(signalFailureText(e)),
  { signaling: true, offline: e.message === 'mac-offline' || e.serverCode === 'offline' });

/** Opens and authenticates signaling, with each step in the log. */
async function joinMac(macId, key, log) {
  try {
    return await openSignal({ role: 'phone', macId, key, sign, log });
  } catch (e) {
    throw signalError(e);
  }
}

// ---- Pairing ----

/** The pairing data in this page's address, or in a link pasted as text. */
export function readPairingLink(text = location.hash) {
  const m = String(text).trim().match(/#pair=([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(b64urlDecode(m[1])));
    if (p.v !== 1 || !/^[A-Za-z0-9_-]{22}$/.test(p.m) || typeof p.k !== 'string' || typeof p.c !== 'string') return null;
    return p;
  } catch { return null; }
}

/**
 * Pairs with the Mac in the link. onPhase(text, step) gets the real stage:
 * 1 reaching the Mac, 2 sending the request, 3 waiting for Allow.
 */
export async function pair(link, deviceName, { log = () => {}, onPhase = () => {} } = {}) {
  if (link.e && Date.now() / 1000 > link.e) {
    log('pair-build', 'failed', { error: 'pairing code expired before use' });
    throw new Error(tr('This pairing code has expired. Scan the one the Mac shows now.', '配对码已过期，请扫 Mac 上现在显示的码。'));
  }
  await preflight(log);
  const key = await phoneKey(log);
  onPhase(tr('Looking for your Mac…', '正在找你的 Mac…'), 1);
  const sig = await joinMac(link.m, key, log);
  try {
    const n = nonce();
    const ts = Date.now();
    const message = msg.pair(link.m, key.pub, n, ts);
    const body = { k: 'pair-req', nonce: n, ts, name: deviceName, proof: await hmac(b64urlDecode(link.c), message), sig: await sign(key.privateKey, message) };
    log('pair-build', 'ok');
    onPhase(tr('Asking the Mac…', '正在向 Mac 发送请求…'), 2);
    try {
      await sig.request(body);
      log('pair-send', 'ok', { conn: sig.conn });
    } catch (e) {
      log('pair-send', 'failed', { error: e.message });
      throw new Error(e.message === 'mac-offline' ? signalFailureText(e) : tr('The pairing request did not reach the Mac: ', '配对请求没送到 Mac：') + e.message);
    }
    let reply;
    try {
      reply = await sig.body((b) => b.nonce === n, 15_000, 'pair-ack');
    } catch (e) {
      log('pair-ack', 'failed', { error: e.message });
      throw new Error(tr('The Mac got the request but did not answer. Check that TailRemote on the Mac is up to date and running.', 'Mac 收到了请求但没有回应。请确认 Mac 上的 TailRemote 是最新版并在运行。'));
    }
    if (reply.k === 'pair-ack') {
      log('pair-ack', 'ok');
      log('pair-wait', 'pending');
      onPhase(tr('The Mac is asking whether to allow this device. Click Allow there.', 'Mac 上弹出了询问窗口，请在那里点「允许」。'), 3);
      try {
        reply = await sig.body((b) => b.nonce === n && b.k !== 'pair-ack', 180_000, 'pair-wait');
      } catch (e) {
        log('pair-wait', 'failed', { error: e.message });
        throw new Error(tr('No answer from the Mac in time. Try again and press Allow on the Mac.', 'Mac 太久没回应。请重试，并在 Mac 上点允许。'));
      }
    }
    log('pair-result', reply.k === 'pair-ok' ? 'ok' : 'failed', { kind: reply.k, serverCode: reply.code });
    if (reply.k === 'pair-denied') throw new Error(tr('Pairing was denied on the Mac.', 'Mac 上拒绝了配对。'));
    if (reply.k !== 'pair-ok') throw new Error(pairError(reply.code));
    if (!await verify(link.k, reply.sig, msg.pairOk(link.m, key.id, n))) {
      log('pair-verify', 'failed', { error: 'signature does not match the key in the QR code' });
      throw new Error(tr('The answer was not signed by this Mac. Not pairing.', '回复不是这台 Mac 签的，已停止配对。'));
    }
    log('pair-verify', 'ok');
    const mac = { macId: link.m, pub: link.k, name: link.n || 'Mac', paired: Date.now() };
    try {
      await store.putMac(mac);
    } catch (e) {
      log('pair-save', 'failed', { error: e.name + ': ' + e.message });
      throw new Error(tr('Paired, but this device could not save it: ', '已配对，但这台设备无法保存：') + e.message);
    }
    log('pair-save', 'ok');
    return mac;
  } finally {
    sig.close();
  }
}

// ---- Connecting ----

function isTailscaleIp(ip) {
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip || '') || /^fd7a:115c:a1e0/i.test(ip || '');
}

/**
 * Waits for the phone's own addresses. Done when gathering completes, or a
 * short moment after the first public (STUN) address (with `type` "relay":
 * the first one at the relay) arrived: on mobile data
 * gathering often only "completes" when a slow or unreachable STUN server
 * times out, and one public address is all the direct path needs (the Mac
 * also learns the phone's address from its checks). At most `ms`. Start it
 * before setLocalDescription so no candidate event is missed.
 */
export function waitGathering(pc, ms, afterPublicMs = 250, type = 'srflx') {
  if (pc.iceGatheringState === 'complete') return Promise.resolve({ reason: 'complete' });
  return new Promise((ok) => {
    let settle = 0;
    let cap = 0;
    const finish = (reason) => {
      clearTimeout(cap);
      clearTimeout(settle);
      ok({ reason });
    };
    cap = setTimeout(() => finish('time limit'), ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') finish('complete'); });
    pc.addEventListener('icecandidate', (e) => {
      if (!settle && e.candidate && (e.candidate.candidate || '').includes(` typ ${type} `)) {
        settle = setTimeout(() => finish('public address found'), afterPublicMs);
      }
    });
  });
}

// The order of the ways to the Mac: the local network, Tailscale, a direct
// path over the internet, the relay. Each gets this head start before the next
// one is tried along with it; the first that opens is used. `quick` is for
// when an earlier way most likely isn't there, or a connection has just gone.
// Without Tailscale the local network and the direct path start together: the
// browser prefers the local one, and nothing is gained by waiting (`plain`).
export const HEAD_STARTS = {
  usual: { lan: 800, tailscale: 2000, direct: 3000, plain: 5000 },
  quick: { lan: 500, tailscale: 1000, direct: 1500, plain: 1500 },
};
// How long the last of them may take.
const PATH_LIMIT_MS = 12_000;
const DIRECT_LIMIT_MS = 15_000;
const RELAY_LIMIT_MS = 12_000;
const HELD_BACK = 'a=x-tr-tailscale:';

/** Takes the lines of the answer that `pick` turns into a candidate out of it, for later. */
function takeOut(sdp, pick) {
  const later = [];
  let section = -1;
  let lines = sdp.split('\r\n').filter((line) => {
    if (line.startsWith('m=')) section += 1;
    const candidate = pick(line);
    if (!candidate) return true;
    later.push({ candidate, sdpMLineIndex: Math.max(section, 0) });
    return false;
  });
  // Not the end of them: more may follow.
  if (later.length) lines = lines.filter((line) => line !== 'a=end-of-candidates');
  return { sdp: lines.join('\r\n'), later };
}

/**
 * Splits the Mac's answer into what the browser gets now and the Mac's
 * Tailscale addresses for later (RemoteConnect.holdBackTailscale marks them).
 * A Mac without Tailscale, or from before this, sends none.
 */
export function heldBack(sdp) {
  return takeOut(sdp, (line) => line.startsWith(HELD_BACK) && 'candidate:' + line.slice(HELD_BACK.length));
}

/** The same for the Mac's addresses on the internet; those of its local network stay. */
export function holdBackDirect(sdp) {
  return takeOut(sdp, (line) => {
    if (!line.startsWith('a=candidate:')) return '';
    const [, , , , ip, , , type] = line.split(' ');
    return (type === 'srflx' || !isLocalAddress(ip)) && line.slice(2);
  });
}

function isLocalAddress(ip = '') {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|0\.0\.0\.0$)/.test(ip)
    || /\.local$/i.test(ip) || /^(f[cd]|fe[89ab]|::1$)/i.test(ip);
}

/**
 * Waits for the channel to open. What the answer still had is tried from the
 * start; then each of `steps` ({ candidates, afterMs, onStart }) comes along
 * `afterMs` after the one before it, or as soon as the browser gives up on
 * what it has.
 */
export function openPath(pc, dc, steps = [], { limitMs = steps.length ? PATH_LIMIT_MS : DIRECT_LIMIT_MS, signal } = {}) {
  return new Promise((ok, bad) => {
    if (dc.readyState === 'open') { ok(); return; }
    let next = 0;
    let timer = 0;
    let over = false;
    const done = (error) => {
      over = true;
      clearTimeout(timer);
      if (error) bad(error); else ok();
    };
    const noPath = () => done(new Error(steps.length
      ? tr('Neither Tailscale nor a direct path reached the Mac. Check that Tailscale is on on this device, or try another network.', 'Tailscale 和直连都没连上 Mac。请确认这台设备上的 Tailscale 已打开，或者换个网络再试。')
      : tr('This network has no direct path to the Mac. Try switching between Wi-Fi and mobile data.', '当前网络到 Mac 没有直连路径。可以在 Wi-Fi 和移动数据之间切换后再试。')));
    const wait = () => { timer = next < steps.length ? setTimeout(start, steps[next].afterMs) : setTimeout(noPath, limitMs); };
    const start = () => {
      clearTimeout(timer);
      const step = steps[next++];
      step.onStart?.();
      for (const candidate of step.candidates) pc.addIceCandidate(candidate).catch(() => {});
      wait();
    };
    wait();
    signal?.addEventListener('abort', () => done(signal.reason), { once: true });
    dc.onopen = () => done();
    pc.addEventListener('iceconnectionstatechange', () => {
      if (over || pc.iceConnectionState !== 'failed') return;
      if (next < steps.length) start(); else noPath();
    });
  });
}

/** The TURN servers in the Mac's reply, as a browser takes them; [] without any. */
export function relayServers(reply) {
  if (reply?.k !== 'relay' || !Array.isArray(reply.servers)) return [];
  return reply.servers.flatMap((s) => {
    const urls = [].concat(s?.urls ?? []).filter((u) => typeof u === 'string' && /^turns?:/.test(u));
    return urls.length && typeof s.username === 'string' && typeof s.credential === 'string'
      ? [{ urls, username: s.username, credential: s.credential }] : [];
  });
}

/**
 * The first of two ways that opens: `direct` (already under way) and the
 * relay, which `openRelay` starts after `waitMs`, or as soon as `direct` has
 * failed. Fails when both have, with what `direct` said unless the relay was
 * really tried.
 */
export function firstPath(direct, openRelay, waitMs, signal) {
  return new Promise((ok, bad) => {
    let started = false;
    let directError = null;
    let relayError = null;
    const giveUp = () => bad(relayError.tried ? relayError : directError);
    const start = () => {
      if (started || signal?.aborted) return;
      started = true;
      clearTimeout(timer);
      openRelay().then(ok, (error) => { relayError = error; if (directError) giveUp(); });
    };
    const timer = setTimeout(start, waitMs);
    direct.then((way) => { clearTimeout(timer); started = true; ok(way); }, (error) => {
      directError = error;
      if (signal?.aborted) { clearTimeout(timer); bad(error); return; }
      if (relayError) giveUp(); else start();
    });
  });
}

/**
 * How each kind of address pair did: "v4 public 12/0" is 12 checks sent and
 * none answered. No addresses, so it can go into the copied details.
 */
export async function pathChecks(pc) {
  try {
    const stats = await pc.getStats();
    const sums = new Map();
    stats.forEach((s) => {
      if (s.type !== 'candidate-pair') return;
      const r = stats.get(s.remoteCandidateId) || {};
      const ip = r.address || r.ip || '';
      const kind = isTailscaleIp(ip) ? 'tailscale' : ip.includes(':') ? 'v6'
        : /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ? 'v4 local' : 'v4 public';
      const sum = sums.get(kind) || [0, 0];
      sums.set(kind, [sum[0] + (s.requestsSent || 0), sum[1] + (s.responsesReceived || 0)]);
    });
    return [...sums].map(([kind, [sent, answered]]) => `${kind} ${sent}/${answered}`).join(', ');
  } catch { return ''; }
}

/** Sends the Mac an offer and returns its answer, once the signature is checked. */
async function askForAnswer(sig, mac, key, sdp, log, relay = false) {
  const n = nonce();
  const ts = Date.now();
  await sig.request({ k: 'offer', nonce: n, ts, sdp, ...(relay ? { relay: true } : {}),
    sig: await sign(key.privateKey, msg.offer(mac.macId, key.id, n, ts, await sha256B64(sdp))) });
  log('offer-send', 'ok');
  const reply = await sig.body((b) => b.nonce === n, 20_000, 'answer');
  log('answer', reply.k === 'answer' ? 'ok' : 'failed', { kind: reply.k, serverCode: reply.code });
  if (reply.k !== 'answer') {
    const reasons = { 'not-paired': tr('This device is not paired with the Mac any more. Pair it again.', '这台设备已不在 Mac 的配对列表里，请重新配对。'), busy: tr('The Mac has too many remote connections', 'Mac 的远程连接太多了') };
    // Not paired any more: trying again won't help (no automatic retries).
    throw Object.assign(new Error(reasons[reply.code] || tr('The Mac refused the connection', 'Mac 拒绝了连接')),
      { permanent: reply.code === 'not-paired', code: reply.code });
  }
  // The answer carries the Mac's DTLS fingerprint; it must be signed by the
  // Mac key pinned at pairing, or the signaling server could sit in between.
  if (!await verify(mac.pub, reply.sig, msg.answer(mac.macId, key.id, n, await sha256B64(reply.sdp)))) {
    // Someone may be in between: never retry this on its own.
    throw Object.assign(new Error(tr('The answer was not signed by your Mac. Not connecting.', '回复不是你的 Mac 签的，已停止连接。')), { permanent: true });
  }
  return reply.sdp;
}

function newLink(config) {
  const pc = new RTCPeerConnection(config);
  pc.addTransceiver('video', { direction: 'recvonly' });
  const dc = pc.createDataChannel('tunnel', { ordered: true });
  dc.binaryType = 'arraybuffer';
  return { pc, dc };
}

/**
 * The last way: a connection of its own over the relay, for networks that
 * let nothing through directly. The Mac gets this phone access to it when its
 * signaling server has one. The relay only passes on what the two have
 * encrypted for each other; the answer is signed as on any other path.
 */
async function openRelayPath({ sig, mac, key, log, signal, onUse }) {
  const say = (...args) => { if (!signal.aborted) log(...args); };
  const n = nonce();
  const ts = Date.now();
  await sig.request({ k: 'relay-req', nonce: n, ts, sig: await sign(key.privateKey, msg.relay(mac.macId, key.id, n, ts)) });
  const reply = await sig.body((b) => b.nonce === n, 12_000, 'relay-access');
  const servers = relayServers(reply);
  say('relay-access', servers.length ? 'ok' : 'info', { serverCode: reply.code });
  if (!servers.length) throw new Error('no relay');
  signal.throwIfAborted();
  onUse();
  const { pc, dc } = newLink({ iceServers: servers, iceTransportPolicy: 'relay' });
  const stop = () => pc.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const gathering = waitGathering(pc, 8000, 250, 'relay');
    await pc.setLocalDescription(await pc.createOffer());
    const gathered = await gathering;
    const count = (pc.localDescription.sdp.match(/ typ relay /g) || []).length;
    say('ice-gather', count ? 'ok' : 'failed', { value: `${gathered.reason}; relay ${count}` });
    if (!count) throw new Error('relay not reachable');
    const answer = await askForAnswer(sig, mac, key, pc.localDescription.sdp, say, true);
    signal.throwIfAborted();
    await pc.setRemoteDescription({ type: 'answer', sdp: heldBack(answer).sdp });
    await openPath(pc, dc, [], { limitMs: RELAY_LIMIT_MS, signal });
    say('relay-open', 'ok');
    signal.removeEventListener('abort', stop);
    return { pc, dc, relay: servers };
  } catch (error) {
    say('relay-open', 'failed', { error: error.message });
    pc.close();
    if (error.permanent) throw Object.assign(error, { tried: true });
    throw Object.assign(new Error(tr('This network lets neither a direct connection nor the relay through to the Mac. Try another network.', '这个网络既不让直连，也连不上中转。请换个网络再试。')), { tried: true });
  }
}

/**
 * Opens the control session to a paired Mac. Resolves with the tunnel and
 * diagnostics once the DataChannel is open. The signaling socket is closed
 * right after, so a signaling outage doesn't touch the live connection.
 * onStatus(text, step) gets the stage, 1 to 3. `signal` (an AbortSignal)
 * gives up: everything opened so far is closed and the call fails.
 * `quick`: shorter head starts, see HEAD_STARTS.
 * `relayNow`: the relay is asked for along with the first of the other ways
 * instead of after them. One that is there still opens first, the relay takes
 * a few round trips more.
 */
export async function connect(mac, onStatus = () => {}, log = () => {}, { signal, quick = false, relayNow = false } = {}) {
  const t0 = performance.now();
  await preflight(log);
  const key = await phoneKey(log);
  signal?.throwIfAborted();
  onStatus(tr('Looking for your Mac…', '正在找你的 Mac…'), 1);
  // The phone looks up its own addresses while the signaling server is being
  // reached: neither needs the other, and each takes a round trip or more.
  const first = newLink({ iceServers: ICE_SERVERS });
  const gatherStart = performance.now();
  const gathering = waitGathering(first.pc, 3000);
  const offered = first.pc.createOffer().then((o) => first.pc.setLocalDescription(o));
  offered.catch(() => {}); // reported below, once signaling is up
  let sig;
  try {
    sig = await joinMac(mac.macId, key, log);
  } catch (error) {
    first.pc.close();
    throw error;
  }
  // Ends whatever is still being tried: Cancel, or another way was quicker.
  const trying = new AbortController();
  const giveUp = () => { trying.abort(signal.reason); sig.close(); first.pc.close(); };
  signal?.addEventListener('abort', giveUp, { once: true });
  try {
    signal?.throwIfAborted();
    await offered;
    const gathered = await gathering;
    const types = (first.pc.localDescription.sdp.match(/ typ (\w+)/g) || []).map((t) => t.slice(5));
    log('ice-gather', 'ok', { ms: Math.round(performance.now() - gatherStart),
      value: gathered.reason + '; ' + ['host', 'srflx', 'relay'].map((k) => `${k} ${types.filter((t) => t === k).length}`).join(', ') });
    // This phone's Tailscale addresses stay out: the local network goes
    // first, and Tailscale starts from the Mac's address (heldBack). Its
    // public address stays in, so the Mac's side of the way is open by the
    // time the direct path is tried.
    const offer = first.pc.localDescription.sdp.split('\r\n')
      .filter((l) => !(l.startsWith('a=candidate:') && isTailscaleIp(l.split(' ')[4])))
      .join('\r\n');
    signal?.throwIfAborted();
    onStatus(tr('Waiting for the Mac to answer…', '正在等 Mac 回应…'), 2);
    const head = quick ? HEAD_STARTS.quick : HEAD_STARTS.usual;
    const tailscale = heldBack(await askForAnswer(sig, mac, key, offer, log));
    const internet = tailscale.later.length ? holdBackDirect(tailscale.sdp) : { sdp: tailscale.sdp, later: [] };
    const steps = !tailscale.later.length ? [] : [
      { candidates: tailscale.later, afterMs: head.lan, onStart: () => {
        log('tailscale-path', 'info');
        onStatus(tr('Not on the same network. Trying Tailscale…', '不在同一个局域网，正在试 Tailscale…'), 3);
      } },
      ...(internet.later.length ? [{ candidates: internet.later, afterMs: head.tailscale, onStart: () => {
        log('direct-path', 'info');
        onStatus(tr('Tailscale doesn\'t answer. Trying a direct path…', 'Tailscale 没有回应，正在试公网直连…'), 3);
      } }] : []),
    ];
    await first.pc.setRemoteDescription({ type: 'answer', sdp: internet.sdp });
    onStatus(tr('Opening the connection…', '正在建立连接…'), 3);
    const direct = openPath(first.pc, first.dc, steps, { signal: trying.signal }).then(() => first);
    const overRelay = async () => {
      if (!relayNow) log('path-checks', 'info', { value: await pathChecks(first.pc) });
      return openRelayPath({ sig, mac, key, log, signal: trying.signal,
        onUse: () => onStatus(relayNow ? tr('Connecting over the relay…', '正在通过中转连接…')
          : tr('No direct path here. Trying the relay…', '这个网络直连不通，正在改走中转…'), 3) });
    };
    const relayAfterMs = relayNow ? 0 : steps.length ? steps.reduce((ms, step) => ms + step.afterMs, 0) + head.direct : head.plain;
    const { pc, dc, relay = [] } = await firstPath(direct, overRelay, relayAfterMs, trying.signal);
    if (pc !== first.pc) first.pc.close();
    trying.abort(new Error('another way was quicker'));
    // The picture's own connection starts where this one ended up.
    window.__trRemoteIceServers = [...ICE_SERVERS, ...relay];
    log('dc-open', 'ok');
    signal?.removeEventListener('abort', giveUp);
    sig.close();
    const send = async (bytes) => {
      while (dc.bufferedAmount > 4 * 1024 * 1024) await new Promise((r) => setTimeout(r, 10));
      if (dc.readyState !== 'open') throw new Error('closed');
      dc.send(bytes);
    };
    const tunnel = new TunnelClient(send);
    dc.onmessage = (e) => tunnel.handle(e.data);
    dc.onclose = () => tunnel.close();
    // A note goes along with a ping, for the Mac's log; an older Mac ignores it.
    const ping = (note = '') => { if (dc.readyState === 'open') dc.send(frame(T.PING, 0, new TextEncoder().encode(note))); };
    const keepalive = setInterval(() => { if (dc.readyState === 'open') ping(); else clearInterval(keepalive); }, 15_000);
    // Is the Mac still there? A ping it answers within `ms` (after the page
    // was in the background, where the link may have been dropped).
    const probe = (ms = 1500) => new Promise((ok) => {
      if (dc.readyState !== 'open') { ok(false); return; }
      const timer = setTimeout(() => { tunnel.onPong = null; ok(false); }, ms);
      tunnel.onPong = () => { clearTimeout(timer); tunnel.onPong = null; ok(true); };
      try { ping(); } catch { clearTimeout(timer); ok(false); }
    });
    return { pc, dc, tunnel, probe, ping, relayed: relay.length > 0, setupMs: Math.round(performance.now() - t0) };
  } catch (error) {
    signal?.removeEventListener('abort', giveUp);
    if (!signal?.aborted) log('dc-open', 'failed', { error: error.message, wsState: sig.state() });
    trying.abort(error);
    sig.close();
    first.pc.close();
    throw error.stage && !signal?.aborted ? signalError(error) : error;
  }
}

/** A Mac's Tailscale page, if that is what the address is; '' otherwise. */
export function tailscalePage(address) {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && url.hostname.endsWith('.ts.net') ? url.origin + '/' : '';
  } catch { return ''; }
}

/**
 * Asks the connected Mac for its Tailscale page, the way in when the signaling
 * server can't be reached. '' without Tailscale, null when it didn't say.
 */
export async function askTailscalePage(tunnel) {
  try {
    const r = await tunnel.request({ path: '/api/status' });
    return r.status === 200 ? tailscalePage(JSON.parse(new TextDecoder().decode(r.body)).url) : null;
  } catch { return null; }
}

/**
 * Which path the selected candidate pair uses: LAN, Direct P2P, Relay or
 * Tailscale. `relayed`: the connection was made over the relay only, which the
 * browser's numbers don't show yet right after it opens. `over`: how this
 * device reaches the relay (udp, tcp or tls), where the browser tells it.
 */
export async function pathInfo(pc, relayed = false) {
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
  if (relayed || l.candidateType === 'relay' || r.candidateType === 'relay') kind = 'Relay';
  else if (isTs(l.address) || isTs(r.address)) kind = 'Tailscale';
  // Browsers hide this device's own address in the network; the Mac's says it.
  else if (isPrivate(r.address) && (isPrivate(l.address) || !l.address || l.address.endsWith('.local'))) kind = 'LAN';
  return { kind, over: kind === 'Relay' ? l.relayProtocol || '' : '', local: `${l.candidateType} ${l.address || ''}:${l.port || ''}`, remote: `${r.candidateType} ${r.address || ''}:${r.port || ''}`,
    rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
}

/**
 * Lets the service worker hand the viewer frame's requests to the tunnel.
 * log(step, status, detail) gets the worker check and, for the frame's page
 * load and any failed request, what the Mac answered (path without query).
 * Returns what to call at the end; its `frame` is the address for the frame,
 * which tells the worker whose requests these are (another tab may show
 * another Mac) and the viewer which Mac it shows. `others`: more are paired.
 */
let bridge = null; // the attempt whose tunnel the worker uses now
export async function startBridge(tunnel, log = () => {}, { macId, others = false } = {}) {
  if (!('serviceWorker' in navigator)) throw new Error(tr('This browser can\'t run the remote viewer (no service workers)', '这个浏览器不支持远程查看（没有 Service Worker）'));
  const t0 = Date.now();
  const sw = navigator.serviceWorker;
  const mine = {};
  bridge = mine;
  let reg;
  try {
    reg = await sw.register('/sw.js', { scope: '/', updateViaCache: 'none' });
  } catch (error) {
    log('sw-ready', 'failed', { error: error.message || String(error) });
    throw new Error(tr('The remote viewer could not start in this browser.', '这个浏览器里无法启动远程查看。'));
  }
  const waitController = (ms) => new Promise((ok) => {
    const timer = setTimeout(ok, ms);
    sw.addEventListener('controllerchange', () => { clearTimeout(timer); ok(); }, { once: true });
  });
  if (!sw.controller || reg.installing || reg.waiting) await waitController(10_000);

  const files = new StaticCache(macId);
  const fetchFromMac = async ({ method, path, headers, body, nav }) => {
    const keep = !nav && cacheable(method, path);
    if (keep) {
      const kept = await files.get(path);
      if (kept) return kept;
    }
    const r = await tunnel.request({ method, path, body, headers: canInflate ? { ...headers, 'x-tr-accept': 'deflate-raw' } : headers });
    // Before the page is handed to the frame: what it loads next is looked up here.
    if (nav && r.status === 200) await files.use(header(r.headers, 'x-tr-web'));
    else if (keep) void files.put(path, r);
    return r;
  };

  const onMessage = async (event) => {
    if (event.data?.type !== 'tr-request') return;
    const port = event.ports[0];
    const started = Date.now();
    const path = String(event.data.path || '').split('?')[0].slice(0, 80);
    try {
      const r = await fetchFromMac(event.data);
      const ok = r.status >= 200 && r.status < 400;
      if (event.data.nav || !ok) {
        log(event.data.nav ? 'viewer-request' : 'viewer-resource', ok ? 'ok' : 'failed', {
          path, status: r.status, bytes: r.body.length, ms: Date.now() - started,
          contentType: header(r.headers, 'content-type'), frameHeader: header(r.headers, 'x-frame-options'),
        });
      }
      port.postMessage(r, [r.body.buffer]);
    } catch (error) {
      log(event.data.nav ? 'viewer-request' : 'viewer-resource', 'failed', { path, error: error.message || String(error), ms: Date.now() - started });
      port.postMessage({ status: 502, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode(String(error.message || error)) });
    }
  };
  sw.addEventListener('message', onMessage);

  // The worker answers with its version. An old worker (from before this
  // check) says nothing: ask the browser for the new one, then try once more.
  const hello = (ms) => new Promise((ok) => {
    const timer = setTimeout(() => { sw.removeEventListener('message', on); ok(null); }, ms);
    const on = (event) => {
      if (event.data?.type !== 'tr-bridge-ok') return;
      clearTimeout(timer);
      sw.removeEventListener('message', on);
      ok({ version: event.data.version || 'unknown', page: event.data.page });
    };
    sw.addEventListener('message', on);
    sw.controller?.postMessage({ type: 'tr-bridge' });
  });
  let answer = await hello(3000);
  if (!answer) {
    const before = sw.controller;
    await reg.update().catch(() => {});
    if (sw.controller === before) await waitController(8000);
    answer = await hello(3000);
  }
  if (!answer) {
    sw.removeEventListener('message', onMessage);
    log('sw-ready', 'failed', { ms: Date.now() - t0, value: sw.controller ? 'no answer from the page helper' : 'page helper not active' });
    throw new Error(tr('The remote viewer helper did not start. Close this tab, open it again and retry.', '远程查看的页面组件没有启动。请关闭这个标签页，重新打开后再试。'));
  }
  log('sw-ready', 'ok', { version: answer.version, ms: Date.now() - t0 });
  const stop = () => {
    sw.removeEventListener('message', onMessage);
    // A cancelled attempt cleaning up late must not cut off the next one.
    if (bridge === mine) sw.controller?.postMessage({ type: 'tr-bridge-off' });
  };
  const about = new URLSearchParams();
  if (answer.page) about.set('tr', answer.page);
  if (macId) about.set('mac', macId);
  if (others) about.set('more', '1');
  stop.frame = '/' + (about.size ? '?' + about : '');
  return stop;
}

function header(headers, name) {
  for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === name) return String(v).slice(0, 60);
  return undefined;
}

export { store, phoneKey, tr, $, pairError };

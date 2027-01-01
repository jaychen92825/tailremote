// The phone page: one test run, stage by stage, so that a failure says where.
import { makeOffer, makeReport, readReply, toMac, toPhone } from './envelope.js';
import { nonce } from '../../../web-remote/_tr/crypto.js';
import { mqttConnect } from './mqtt.js';
import { maskIp, pathKind, stripTailscale } from './net.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (ms, promise, late) => Promise.race([promise, wait(ms).then(() => late)]);

/** Does this STUN server answer from here? null if not, else {ms, ip}. */
async function askStun(server, timeoutMs = 5000) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + server }] });
  const t0 = performance.now();
  try {
    const found = new Promise((resolve) => {
      pc.onicecandidate = ({ candidate: c }) => {
        if (c?.type === 'srflx') resolve({ ms: Math.round(performance.now() - t0), ip: c.address || '' });
      };
    });
    pc.createDataChannel('x');
    await pc.setLocalDescription(await pc.createOffer());
    return await within(timeoutMs, found, null);
  } finally {
    pc.close();
  }
}

/** Can the page's own network open this site at all? */
async function askSite(origin) {
  const t0 = performance.now();
  try {
    await fetch(origin + '/', { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(10000) });
    return Math.round(performance.now() - t0);
  } catch {
    return null;
  }
}

async function gathered(pc, limitMs) {
  await within(limitMs, new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') resolve();
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve(); };
  }));
}

async function chosenPair(pc) {
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
  if (!pair) return null;
  return { local: stats.get(pair.localCandidateId) || {}, remote: stats.get(pair.remoteCandidateId) || {} };
}

/**
 * One run. stage(id, state, text) reports progress; resolves with
 * {code, verdict, failedAt, lines}. code 'direct-ok' is the only success.
 */
export async function runTest(setup, network, stage, { holdMs = 20000, askMs = 4000, connectMs = 30000 } = {}) {
  const { cfg } = setup;
  const lines = [`网络：${network}`, `时间：${new Date().toISOString()}`, `浏览器：${navigator.userAgent}`];
  const clients = [];
  let pc = null;
  const note = (id, state, text) => { stage(id, state, text); if (state !== 'wait') lines.push(`${STAGES[id]}：${state === 'ok' ? '✓' : '✗'} ${text}`); };
  const finish = async (code, verdict, failedAt = '') => {
    lines.unshift(`结论：${verdict}`);
    const text = lines.join('\n');
    const open = clients.filter((c) => c.open);
    if (open.length) {
      const wire = await makeReport(cfg, await key, text);
      for (const c of open) c.publish(toMac(cfg.topic), wire);
      await wait(400);
    }
    for (const c of clients) c.end();
    pc?.close();
    return { code, verdict, failedAt, lines, sent: open.length > 0 };
  };

  // 1. The page itself.
  const missing = [['RTCPeerConnection', '直连功能'], ['WebSocket', '消息连接']].filter(([k]) => !(k in globalThis)).map(([, v]) => v);
  if (!globalThis.crypto?.subtle) missing.push('加密功能');
  const key = missing.length ? null : crypto.subtle.importKey('jwk', setup.phoneKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  if (missing.length) {
    note('page', 'bad', '这个浏览器没有：' + missing.join('、'));
    return finish('page', '页面这一步就不行：请换 Chrome 或 Edge 打开这个文件', 'page');
  }
  if (Date.now() > cfg.exp) {
    note('page', 'bad', '测试页过期了');
    return finish('page', '测试页过期了，请向发给你的人要一份新的', 'page');
  }
  note('page', 'ok', '已打开，浏览器支持');

  // 2. What this network lets through. None of these decides the result alone.
  stage('stun', 'wait', '正在查这部手机的公网地址…');
  stage('broker', 'wait', '正在连接…');
  const site = setup.entry ? askSite(setup.entry) : null;
  const stunAnswers = Promise.all(setup.stun.map((s) => askStun(s).catch(() => null)));
  const inbox = { n: nonce(), deliver: () => {} };
  const echoes = new Map();
  const joined = await Promise.all(setup.brokers.map(async (b) => {
    const t0 = performance.now();
    try {
      const client = await mqttConnect(b.url, { onMessage: (m) => {
        if (m.retained) return;
        if (m.topic === toPhone(cfg.topic, inbox.n)) inbox.deliver(m.text);
        else if (m.topic.endsWith('/self')) echoes.get(client)?.(true);
      } });
      clients.push(client);
      await client.subscribe(toPhone(cfg.topic, inbox.n));
      // Its own message back: the broker really works from here.
      const probe = toPhone(cfg.topic, inbox.n) + '/self';
      const back = new Promise((resolve) => { echoes.set(client, resolve); });
      await client.subscribe(probe);
      client.publish(probe, 'x');
      if (!await within(8000, back, false)) { client.end(); throw new Error('连上了但收不到消息'); }
      return { b, client, text: `${b.name} 通（${Math.round(performance.now() - t0)} ms）` };
    } catch (e) {
      return { b, client: null, text: `${b.name} 不通（${e.message}）` };
    }
  }));
  const usable = joined.filter((j) => j.client);
  note('broker', usable.length ? 'ok' : 'bad', joined.map((j) => j.text).join('；'));
  const stun = await stunAnswers;
  const answering = setup.stun.filter((_, i) => stun[i]);
  note('stun', answering.length || !setup.stun.length ? 'ok' : 'bad', setup.stun.map((s, i) => `${s.split(':')[0]} ${stun[i] ? stun[i].ms + ' ms' : '没回应'}`).join('；') +
    (answering.length ? `；公网地址 ${maskIp(stun.find(Boolean).ip)}` : ''));
  if (site) {
    const ms = await site;
    lines.push(`现在的正式网址：${ms === null ? '✗ 打不开' : `✓ 打得开，${ms} ms`}`);
  }
  if (!usable.length) return finish('broker', '卡在公共消息服务器：这个网络一个也用不了，还没轮到直连', 'broker');

  // 3. Find the Mac.
  stage('mac', 'wait', '正在找新加坡的 Mac…');
  pc = new RTCPeerConnection({ iceServers: answering.slice(0, 3).map((s) => ({ urls: 'stun:' + s })) });
  const mine = [];
  pc.onicecandidate = ({ candidate: c }) => { if (c) mine.push(c); };
  pc.addTransceiver('video', { direction: 'recvonly' });
  const channel = pc.createDataChannel('input');
  let opened = null, sent = 0, macGot = 0, fromMac = 0, seen = '';
  const trips = [];
  const isOpen = new Promise((resolve) => { channel.onopen = () => { opened = performance.now(); resolve(true); }; });
  channel.onmessage = ({ data }) => {
    const text = String(data);
    if (text.startsWith('echo:phone:')) trips.push(performance.now() - Number(text.split(':')[3]));
    const mac = text.match(/^mac:\d+:got=(\d+):seen=(.*):\d+$/);
    if (mac) { fromMac++; macGot = Number(mac[1]); seen = mac[2].replace(/^\[|\]$/g, ''); }
  };
  await pc.setLocalDescription(await pc.createOffer());
  await gathered(pc, 4000);
  const publicPorts = new Set(mine.filter((c) => c.type === 'srflx' && !String(c.address).includes(':')).map((c) => c.port));
  const kinds = ['host', 'srflx'].map((k) => `${k} ${mine.filter((c) => c.type === k).length}`).join('，');
  const ipv6 = mine.some((c) => /^[23][0-9a-f]{3}:/i.test(c.address || ''));
  lines.push(`手机地址：${kinds}，公网 IPv6 ${ipv6 ? '有' : '没有'}${publicPorts.size > 1 ? '；对每个目标换一个端口（对称 NAT，很难直连）' : ''}`);
  const offer = await makeOffer(cfg, await key, stripTailscale(pc.localDescription.sdp), inbox.n);
  const reply = new Promise((resolve) => { inbox.deliver = async (wire) => { const r = await readReply(cfg, inbox.n, wire); if (r) resolve(r); }; });
  const asked = performance.now();
  let answer = null;
  // The preferred broker first; from the second try on, all of them.
  for (let i = 0; i < 5 && !answer; i++) {
    for (const j of i ? usable : usable.slice(0, 1)) j.client.publish(toMac(cfg.topic), offer.wire);
    answer = await within(askMs, reply, null);
  }
  if (!answer) {
    note('mac', 'bad', `${Math.round(askMs * 5 / 1000)} 秒没有回应`);
    return finish('mac', '手机能用消息服务器，但没碰到 Mac：Mac 上的测试程序没开或睡眠了，或者两边分在互不相通的两台服务器上', 'mac');
  }
  if (answer.error) {
    const why = { clock: '手机时间不准，请打开自动设置时间再试', busy: '刚测过，过几秒再试', 'answer-failed': 'Mac 上的测试程序出错了' }[answer.error] || answer.error;
    note('mac', 'bad', why);
    return finish('mac', '找到了 Mac，但它没接受：' + why, 'mac');
  }
  note('mac', 'ok', `已找到，签名正确，${Math.round(performance.now() - asked)} ms`);

  // 4. The direct connection.
  stage('direct', 'wait', '正在直连…');
  const t0 = performance.now();
  await pc.setRemoteDescription({ type: 'answer', sdp: stripTailscale(answer.sdp) });
  if (!await within(connectMs, isOpen, false)) {
    note('direct', 'bad', `${connectMs / 1000} 秒没打通（${pc.iceConnectionState}）`);
    return finish('direct', '能找到 Mac，但两边网络打不通直连，这种网络需要中转', 'direct');
  }
  const pair = await chosenPair(pc) || { local: {}, remote: {} };
  const took = ((opened - t0) / 1000).toFixed(1);
  note('direct', 'ok', `${took} 秒打通`);

  // 5. Data both ways, for a while.
  stage('data', 'wait', '正在来回传数据…');
  const ticker = setInterval(() => { if (channel.readyState === 'open') channel.send(`phone:${++sent}:${performance.now().toFixed(1)}`); }, 500);
  await wait(holdMs);
  clearInterval(ticker);
  await wait(Math.min(1500, holdMs));
  trips.sort((a, b) => a - b);
  const kind = pathKind(pair.local, pair.remote, seen);
  lines.push(`路径：${{ direct: '公网直连', lan: '同一局域网', tailscale: 'Tailscale', relay: '中转', unknown: '未知' }[kind]}，手机 ${pair.local.candidateType || '?'} → Mac ${pair.remote.candidateType || '?'} ${maskIp(pair.remote.address)}，Mac 看到的手机地址 ${maskIp(seen)}`);
  const good = fromMac > 0 && trips.length >= sent * 0.8 && sent > 0;
  const ms = (q) => trips.length ? Math.round(trips[Math.min(trips.length - 1, Math.floor(trips.length * q))]) : '-';
  note('data', good ? 'ok' : 'bad', `发出 ${sent} 条，收到回应 ${trips.length} 条，Mac 收到 ${macGot} 条；往返一般 ${ms(0.5)} ms，最慢 ${ms(1)} ms`);
  if (!good) return finish('data', '打通了，但数据传不稳，这种网络多半要中转', 'data');
  if (kind === 'lan') return finish('lan', '打通了，但手机和 Mac 在同一个局域网，不能说明国内行不行');
  if (kind === 'tailscale') return finish('tailscale', '走了 Tailscale，不算数：请关掉手机的 Tailscale 再测');
  if (kind !== 'direct') return finish('unknown', '打通了，但看不出走的哪条路，请把结果发回去');
  return finish('direct-ok', `成功：手机和 Mac 公网直连，往返一般 ${ms(0.5)} ms`);
}

const STAGES = { page: '打开测试页', broker: '公共消息服务器', stun: '查公网地址', mac: '找到 Mac', direct: '直连', data: '双向传数据' };

export function startPage(setup) {
  const $ = (id) => document.getElementById(id);
  const list = $('stages');
  const items = {};
  for (const [id, name] of Object.entries(STAGES)) {
    const li = document.createElement('li');
    const detail = document.createElement('small');
    li.append(name, detail);
    list.append(li);
    items[id] = { li, detail };
  }
  const show = (state, text) => { $('verdict').className = state; $('verdict').textContent = text; };
  const stage = (id, state, text) => { items[id].li.className = state; items[id].detail.textContent = text; };
  const run = async (network) => {
    $('wifi').disabled = $('mobile').disabled = true;
    $('copy').hidden = $('report').hidden = true;
    for (const id of Object.keys(items)) stage(id, '', '');
    show('wait', '正在测，请别切到别的 App');
    let result;
    try { result = await runTest(setup, network, stage, setup.timing); } catch (e) {
      result = { code: 'error', verdict: '测试页自己出错了：' + e.message, lines: [String(e.stack || e)], sent: false };
      result.lines.unshift('结论：' + result.verdict);
    }
    show(result.code === 'direct-ok' ? 'ok' : 'bad', result.verdict + (result.sent ? '。结果已传回 Mac' : '。结果没能传回，请点「复制结果」发回去'));
    $('report').textContent = result.lines.join('\n');
    $('copy').hidden = $('report').hidden = false;
    $('wifi').disabled = $('mobile').disabled = false;
    window.testResult = result;
  };
  $('wifi').onclick = () => run('Wi-Fi');
  $('mobile').onclick = () => run('手机流量');
  $('copy').onclick = async () => {
    try { await navigator.clipboard.writeText($('report').textContent); } catch {
      const range = document.createRange();
      range.selectNodeContents($('report'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      document.execCommand('copy');
    }
    $('copy').textContent = '已复制';
  };
  show('', '还没开始');
}

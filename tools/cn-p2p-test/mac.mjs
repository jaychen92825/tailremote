#!/usr/bin/env node
// The Mac's side of the China P2P test. See README.md.
//   node mac.mjs --check   can this Mac use the public brokers?
//   node mac.mjs           the same, then waits for the phone
import { spawn, execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createDesk, seal, toMac, unseal } from './lib/envelope.js';
import { mqttConnect } from './lib/mqtt.js';
import { addressesOf, tlsTo } from './lib/reach.mjs';
import { isPrivate, isTailscale, maskIp, rankIPv6Last, stripTailscale } from './lib/net.js';
import { importPrivate, newSetup, phonePage, PLAIN } from './lib/setup.mjs';
import { workerMac } from './lib/worker.js';
import { b64url } from '../../web-remote/_tr/crypto.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Free public test brokers, no account. EMQ's blog of 2021 puts broker-cn in
// Shanghai; on 2027-01-01 it was the same machine as broker.emqx.io, in
// Ireland. None of these is known to be in China.
export const BROKERS = [
  { name: 'broker-cn.emqx.io', url: 'wss://broker-cn.emqx.io:8084/mqtt', tls: 8883 },
  { name: 'broker.emqx.io', url: 'wss://broker.emqx.io:8084/mqtt', tls: 8883 },
  { name: 'broker.hivemq.com', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { name: 'test.mosquitto.org', url: 'wss://test.mosquitto.org:8081/mqtt' },
  { name: 'mqtt.eclipseprojects.io', url: 'wss://mqtt.eclipseprojects.io:443/mqtt' },
];
// What EMQ's names stood for in public DNS records (November 2026), in case
// nobody can be asked. A wrong one only fails its certificate check.
const KNOWN = ['34.243.217.54', '44.232.241.40'];
export const MAC_STUN = ['stun.cloudflare.com:3478', 'stun.l.google.com:19302'];
// The page tries each and says which ones answer in China.
export const PHONE_STUN = ['stun.cloudflare.com:3478', 'stun.l.google.com:19302', 'stun.miwifi.com:3478', 'stun.hitv.com:3478'];

const clock = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

function tlsCheck(host, port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const s = tls.connect({ host, port, servername: host });
    const fail = (e) => { s.destroy(); reject(e); };
    s.setTimeout(timeoutMs, () => fail(new Error('超时')));
    s.once('error', fail);
    s.once('secureConnect', () => { resolve(Math.round(performance.now() - t0)); s.destroy(); });
  });
}

/**
 * Stage by stage: DNS, TLS with a valid certificate, MQTT login, and its own
 * encrypted message back on a random topic. `say(ok, text)` gets each stage.
 */
export async function checkBroker(url, say) {
  const { hostname, port, protocol } = new URL(url);
  let step = '域名解析';
  let client = null;
  try {
    say(true, `${step}：${(await lookup(hostname)).address}`);
    if (protocol === 'wss:') {
      step = 'TLS 加密连接';
      say(true, `${step}：证书有效，${await tlsCheck(hostname, Number(port))} ms`);
    }
    step = '登录 MQTT';
    let t0 = performance.now();
    const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const topic = b64url(crypto.getRandomValues(new Uint8Array(18)));
    let arrived;
    const back = new Promise((resolve) => { arrived = resolve; });
    client = await mqttConnect(url, { onMessage: (m) => { if (m.topic === topic) arrived(m.text); } });
    say(true, `${step}：${Math.round(performance.now() - t0)} ms`);
    step = '自己发、自己收一条加密消息';
    await client.subscribe(topic);
    t0 = performance.now();
    client.publish(topic, await seal(secret, topic, { hello: 1 }));
    const text = await Promise.race([back, new Promise((_, no) => setTimeout(() => no(new Error('10 秒没收到')), 10000).unref())]);
    if ((await unseal(secret, topic, text))?.hello !== 1) throw new Error('收到的内容不对');
    say(true, `${step}：往返 ${Math.round(performance.now() - t0)} ms`);
    return true;
  } catch (e) {
    say(false, `${step}：${e.message}`);
    return false;
  } finally {
    client?.end();
  }
}

/** Runs the TailRTC helper for one offer. Resolves with its answer. */
export function startPeer(bin, offer, { stun = [], hosts = [], onEvent = () => {} } = {}) {
  const args = [...stun.flatMap((s) => ['--stun', s]), ...hosts.flatMap((h) => ['--host', h])];
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const answer = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('测试程序没有给出应答')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.e === 'answer') resolve(rankIPv6Last(stripTailscale(event.sdp)));
      else if (event.e === 'error') reject(new Error(event.why));
      onEvent(event);
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(stripTailscale(offer));
  return { answer, stop: () => child.kill('SIGTERM') };
}

/** One entry per machine to wait on: EMQ's by address, the others by name. */
export async function findRoutes(brokers, { addresses = addressesOf } = {}) {
  const routes = [];
  for (const b of brokers) {
    if (!b.tls) { routes.push(b); continue; }
    const host = new URL(b.url).hostname;
    const { here, china, asked } = await addresses(host);
    for (const ip of new Set([...china, ...here, ...KNOWN])) {
      if (routes.some((r) => r.ip === ip)) continue;
      const seenFrom = [china.includes(ip) && '国内看到的', here.includes(ip) && '这里看到的'].filter(Boolean).join('、');
      routes.push({ name: `${host} ${ip}${seenFrom ? `（${seenFrom}）` : ''}`, url: b.url, ip, china: china.includes(ip), asked, WebSocketImpl: tlsTo(ip, host, b.tls) });
    }
  }
  return routes;
}

/**
 * Do these machines pass messages on to each other? Sends one message on each
 * and sees where it arrives. Returns pairs [from, to] of indexes that do.
 */
export async function linkedRoutes(routes, { waitMs = 3000 } = {}) {
  const topic = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const pairs = [];
  const clients = await Promise.all(routes.map(async (r, to) => {
    try {
      const c = await mqttConnect(r.url, { WebSocketImpl: r.WebSocketImpl, onMessage: (m) => { if (m.topic === topic && Number(m.text) !== to) pairs.push([Number(m.text), to]); } });
      await c.subscribe(topic);
      return c;
    } catch { return null; }
  }));
  clients.forEach((c, i) => c?.publish(topic, String(i)));
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  for (const c of clients) c?.end();
  return { pairs, up: clients.map(Boolean) };
}

/** Waits for the phone on every route and answers it, until stop(). */
export async function serve({ cfg, macKey }, { brokers, peerBin, stun = MAC_STUN, hosts = [], log = () => {}, onReport = () => {} }) {
  let peer = null, stopped = false;
  const clients = new Set();
  const dropped = new Map();
  const recent = new Map(); // the same message over two linked machines
  const desk = createDesk(cfg, await importPrivate(macKey), {
    onReport,
    answer: (offer) => {
      peer?.stop();
      peer = startPeer(peerBin, offer, {
        stun, hosts,
        onEvent: (e) => {
          if (e.e === 'stun') log(e.server ? `Mac 的公网地址已查到（${e.server}）` : '⚠ Mac 没查到公网地址，这次多半连不通');
          else if (e.e === 'connected') {
            const ip = e.peer.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
            log(`✓ 直连打通，用时 ${e.s} 秒，对方 ${maskIp(ip)}${isTailscale(ip) ? '（走了 Tailscale，不算）' : isPrivate(ip) ? '（同一局域网，不算）' : ''}`);
          } else if (e.e === 'open') log('✓ 数据通道打开，正在双向传数据');
          else if (e.e === 'end') log(e.connected ? `连接结束：持续 ${e.s} 秒，Mac 收到 ${e.received} 条` : '✗ 45 秒内没有打通直连');
        },
      });
      return peer.answer;
    },
  });
  const key = await importPrivate(macKey);
  const join = async (broker, first) => {
    if (stopped) return;
    const topic = toMac(cfg.topic);
    try {
      const connect = broker.worker ? (handlers) => workerMac(broker.url, cfg, key, { topic, ...handlers }) : (handlers) => mqttConnect(broker.url, { WebSocketImpl: broker.WebSocketImpl, ...handlers });
      const client = await connect({
        onMessage: async (m) => {
          if (m.topic !== topic || m.retained) return;
          const at = Date.now();
          for (const [text, when] of recent) if (at - when > 900) recent.delete(text);
          if (recent.has(m.text)) return;
          if (recent.size < 200) recent.set(m.text, at);
          const { verdict, detail, reply } = await desk(m.text);
          if (reply) m.reply ? m.reply(reply.wire) : client.publish(reply.topic, reply.wire);
          if (verdict === 'answered') log(`手机从 ${broker.name} 找来了，已回应，正在直连…`);
          else if (verdict === 'report') log('收到手机传回的结果');
          else if (verdict === 'clock') log('✗ 手机和 Mac 的时间差超过 5 分钟，没有接受');
          else if (verdict === 'failed') log('✗ 没能回应手机：' + detail);
          else if (verdict !== 'repeated' && verdict !== 'busy') {
            const n = (dropped.get(verdict) || 0) + 1;
            dropped.set(verdict, n);
            if (n === 1 || n % 100 === 0) log(`丢掉了无关或伪造的消息（${verdict}，共 ${n} 条）`);
          }
        },
        onClose: (why) => {
          clients.delete(client);
          if (stopped) return;
          log(`${broker.name} 断开（${why}），5 秒后重连`);
          setTimeout(() => join(broker, false), 5000);
        },
      });
      await client.subscribe(topic);
      if (stopped) return client.end();
      clients.add(client);
      log(`在 ${broker.name} 等手机`);
    } catch (e) {
      if (first) log(`${broker.name} 连不上（${e.message}），每 30 秒再试`);
      if (!stopped) setTimeout(() => join(broker, false), 30000).unref();
    }
  };
  await Promise.all(brokers.map((b) => join(b, true)));
  return { dropped, stop() { stopped = true; peer?.stop(); for (const c of clients) c.end(); } };
}

/** The app's signaling address on this Mac, as wss://…/v1/ws; '' when there is none. */
export function signalAddress(given = '', read = readAppSetting) {
  for (const text of given ? [given] : read()) {
    try {
      const u = new URL(text.trim());
      const local = ['localhost', '127.0.0.1'].includes(u.hostname);
      if (['https:', 'wss:'].includes(u.protocol)) return `wss://${u.host}/v1/ws`;
      if (local && ['http:', 'ws:'].includes(u.protocol)) return `ws://${u.host}/v1/ws`;
    } catch {}
  }
  return '';
}

function readAppSetting() {
  if (process.platform !== 'darwin') return [];
  return ['io.github.jaychen92825.tailremote.touch', 'com.reddawn.tailremote'].flatMap((app) => {
    try { return [execFileSync('defaults', ['read', app, 'nativeP2PSignalURL'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })]; } catch { return []; }
  });
}

async function checkSite(url) {
  const t0 = performance.now();
  try {
    await fetch(url, { signal: AbortSignal.timeout(8000) });
    return `✓ ${new URL(url).hostname}：${Math.round(performance.now() - t0)} ms`;
  } catch (e) {
    return `✗ ${new URL(url).hostname}：${e.cause?.code || e.message}`;
  }
}

async function main(argv) {
  const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ''; };
  if (argv.includes('--help')) {
    console.log('node mac.mjs [--check] [--new] [--signal https://你的信令网址]\n\n--check  只检查这台 Mac 能不能用公共消息服务器\n--new    换一套新密钥，旧的手机测试页作废\n--signal 现在正式用的信令网址，不写就从这台 Mac 上的 TailRemote 设置里读');
    return 0;
  }
  if (typeof WebSocket !== 'function') {
    console.error(`需要 Node 22 或更新的版本，现在是 ${process.version}`);
    return 1;
  }
  console.log('第 1 步：这台 Mac 能不能用公共消息服务器');
  const good = [];
  await Promise.all(BROKERS.map(async (broker) => {
    const lines = [broker.name];
    if (await checkBroker(broker.url, (ok, text) => lines.push(`  ${ok ? '✓' : '✗'} ${text}`))) good.push(broker);
    console.log('\n' + lines.join('\n'));
  }));
  const emq = good.some((b) => b.tls);
  console.log(`\n结论：${emq ? '通过' : '不通过'}，${BROKERS.length} 个里有 ${good.length} 个能用。这只说明 Mac 这边，国内手机通不通要手机来测。`);

  console.log('\n从国内看，EMQ 的服务器是哪些机器');
  const routes = await findRoutes(BROKERS);
  for (const r of routes.filter((r) => r.ip)) console.log('  ' + r.name);
  if (!routes.some((r) => r.china)) console.log('  没查到国内看到的地址，用的是已知的地址');
  const { pairs, up } = await linkedRoutes(routes);
  const ips = routes.map((r, i) => i).filter((i) => routes[i].ip && up[i]);
  const apart = ips.flatMap((i) => ips.filter((j) => j > i && !pairs.some(([x, y]) => x === i && y === j)).map((j) => [i, j]));
  for (const [i, j] of apart) console.log(`  ${routes[i].ip} 和 ${routes[j].ip} 互不传消息，所以 Mac 两边都等`);
  for (const r of routes.filter((r, i) => r.ip && !up[i])) console.log(`  ${r.ip} 连不上`);
  const signal = signalAddress(option('--signal') || option('--entry'));
  console.log('\n拿来对比的 Cloudflare');
  const sites = await Promise.all([...(signal ? [signal.replace(/^ws/, 'http').replace(/\/v1\/ws$/, '/healthz')] : []), ...PLAIN].map(checkSite));
  if (!signal) console.log('  没查到 TailRemote 现在用的信令网址，这一项不测。要测就加 --signal https://你的信令网址');
  sites.forEach((line, i) => console.log(`  ${line}${signal && i === 0 ? '（现在用的信令网址）' : ''}`));
  if (argv.includes('--check')) return emq ? 0 : 1;
  if (!up.some(Boolean) && !signal) return 1;

  const out = path.join(HERE, 'out');
  const peerBin = path.join(out, 'peer');
  await mkdir(path.join(out, 'results'), { recursive: true });
  if (!existsSync(peerBin) || statSync(peerBin).mtimeMs < statSync(path.join(HERE, 'peer.c')).mtimeMs) {
    console.log('\n第 2 步：编译直连测试程序');
    execFileSync(path.join(HERE, 'build-peer.sh'), { stdio: 'inherit' });
  }
  const stateFile = path.join(out, 'setup.json');
  let setup = null;
  if (!argv.includes('--new')) try { setup = JSON.parse(await readFile(stateFile, 'utf8')); } catch {}
  if (!(setup?.cfg?.exp > Date.now() + 3600e3)) {
    setup = await newSetup();
    await writeFile(stateFile, JSON.stringify(setup), { mode: 0o600 });
  }
  const pageFile = path.join(out, 'TailRemote国内测试.html');
  await writeFile(pageFile, await phonePage(setup, { brokers: BROKERS, stun: PHONE_STUN, signal }), { mode: 0o600 });
  console.log(`\n手机测试页：${pageFile}\n把这个文件发给试用的人，只发给信得过的人，${new Date(setup.cfg.exp).toLocaleDateString('zh-CN')} 之前有效。\n这个窗口别关，Mac 别睡眠。按 Ctrl+C 结束。\n`);
  const server = await serve(setup, {
    brokers: signal ? [...routes, { name: '现在的 Cloudflare 信令', url: signal, worker: true }] : routes, peerBin,
    log: (text) => console.log(`[${clock()}] ${text}`),
    onReport: async (text) => {
      const file = path.join(out, 'results', new Date().toISOString().replace(/[:.]/g, '-') + '.txt');
      // The phone wrote this text: printed without control characters.
      const clean = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ');
      await writeFile(file, clean + '\n');
      console.log(`\n---- 手机的结果 ----\n${clean}\n---- 已存到 ${file} ----\n`);
    },
  });
  await new Promise((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  server.stop();
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; setTimeout(() => process.exit(code), 500).unref(); });
}

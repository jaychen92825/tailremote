// Stand-alone connection check: HTTPS, WebCrypto, IndexedDB, WebSocket and
// HTTPS-polling signaling with a throwaway key, ping round trips, and whether
// paired Macs are online. It never pairs and has no access to any Mac.
import { openSignal } from '../signal.js';
import { sign, verify, b64url } from '../crypto.js';
import { store, createStore } from '../store.js';
import { checkDeviceKey, loadDeviceKey } from '../keys.js';
import { DiagLog, copyText } from '../diag.js';

const $ = (id) => document.getElementById(id);
const zh = /^zh/i.test(navigator.language || '');
const tr = (en, cn) => (zh ? cn : en);
let diag = new DiagLog();

function row(title, status, detail = '') {
  const el = document.createElement('div');
  el.className = 'row';
  el.innerHTML = '<span class="s"></span><span class="t"></span><span class="d info"></span>';
  el.querySelector('.s').textContent = status === 'ok' ? '✓' : status === 'failed' ? '✗' : '…';
  el.querySelector('.s').className = 's ' + status;
  el.querySelector('.t').textContent = title;
  el.querySelector('.d').textContent = detail ? ' · ' + detail : '';
  $('results').append(el);
  return el;
}

async function step(title, fn) {
  const el = row(title, 'pending');
  try {
    const detail = await fn();
    el.remove();
    row(title, 'ok', detail || '');
    return true;
  } catch (e) {
    el.remove();
    row(title, 'failed', e.message || String(e));
    return false;
  }
}

async function throwawayKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, pub: b64url(raw) };
}

async function idbCheck() {
  const name = 'tailremote-diag';
  const db = await new Promise((ok, bad) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
  const key = await throwawayKey();
  await new Promise((ok, bad) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(key.privateKey, 'k'); t.oncomplete = ok; t.onerror = () => bad(t.error); });
  const back = await new Promise((ok, bad) => { const t = db.transaction('kv', 'readonly'); const r = t.objectStore('kv').get('k'); t.oncomplete = () => ok(r.result); t.onerror = () => bad(t.error); });
  db.close();
  indexedDB.deleteDatabase(name);
  if (!(back instanceof CryptoKey)) throw new Error('stored key did not come back as a CryptoKey');
  await sign(back, 'idb-check');
  return tr('saved and read back a key', '保存并读回了密钥');
}

async function signalCheck(transport, key) {
  const s = await openSignal({ role: 'diag', key, sign, transport, log: (st, status, d) => diag.log(st, status, { ...d, transport }) });
  try {
    const rtts = [];
    for (let i = 0; i < 5; i++) rtts.push(await s.ping());
    rtts.sort((a, b) => a - b);
    diag.log('ping', 'ok', { transport, rttMs: rtts[2] });
    const macs = await store.listMacs().catch(() => []);
    const online = [];
    for (const mac of macs) {
      try {
        online.push(`${mac.name}: ${await s.macOnline(mac.macId) ? tr('online', '在线') : tr('offline', '离线')}`);
      } catch (e) {
        online.push(`${mac.name}: ?`);
      }
    }
    return `conn ${s.conn} · RTT ${rtts[2]} ms${online.length ? ' · ' + online.join(', ') : ''}`;
  } finally {
    s.close();
  }
}

async function run() {
  $('results').textContent = '';
  diag = new DiagLog((d) => { $('log').textContent = d.text(); });
  await step(tr('HTTPS secure context', 'HTTPS 安全环境'), async () => {
    if (!window.isSecureContext) throw new Error(tr('not a secure context', '不是安全环境'));
    diag.log('secure-context', 'ok');
    return location.protocol;
  });
  let key = null;
  await step(tr('WebCrypto: key, signature, check', 'WebCrypto：生成密钥、签名、验证'), async () => {
    key = await throwawayKey();
    const sig = await sign(key.privateKey, 'diag');
    if (!await verify(key.pub, sig, 'diag')) throw new Error('signature did not verify');
    diag.log('webcrypto', 'ok');
    return 'ECDSA P-256';
  });
  await step(tr('IndexedDB: store a key', 'IndexedDB：保存密钥'), async () => {
    const r = await idbCheck();
    diag.log('indexeddb', 'ok');
    return r;
  });
  await step(tr('This phone\'s device key', '这台手机的设备密钥'), async () => {
    const record = await store.getKey();
    if (record == null) {
      diag.log('device-key', 'info', { value: 'none yet' });
      return tr('none yet (made when you pair)', '还没有（配对时生成）');
    }
    const check = await checkDeviceKey(record);
    diag.log('device-key', check.ok ? 'ok' : 'failed', { ...check.info, error: check.problems.join('; ') });
    if (!check.ok) throw new Error(check.problems.join('; '));
    return `${check.info.keyType} · extractable=${check.info.extractable} · ${check.info.usages} · schema ${check.info.schema} · id ${check.info.id}`;
  });
  await step(tr('Key survives a page reload', '密钥在刷新页面后仍可用'), () => lifecycleStart());
  if (key) {
    await step(tr('Signaling over WebSocket', '通过 WebSocket 连信令'), () => signalCheck('websocket', key));
    await step(tr('Signaling over HTTPS polling (fallback)', '通过 HTTPS 轮询连信令（备用）'), () => signalCheck('poll', key));
  }
}

// Full key lifecycle in this browser: create and store a throwaway device
// key, reload the page, read it back, sign. Uses its own database.
const LIFECYCLE_DB = 'tailremote-diag-lifecycle';

async function lifecycleStart() {
  const params = new URLSearchParams(location.search);
  if (params.get('lifecycle') === 'done') {
    const result = sessionStorage.getItem('tr-lifecycle') || '';
    diag.log('device-key', result.startsWith('✓') ? 'ok' : 'failed', { value: 'reload lifecycle', error: result.startsWith('✓') ? undefined : result });
    if (!result.startsWith('✓')) throw new Error(result || 'no result');
    return result;
  }
  const test = createStore(LIFECYCLE_DB);
  const first = await loadDeviceKey(test);
  if (first.status !== 'created' && first.status !== 'loaded') throw new Error('unexpected ' + first.status);
  sessionStorage.setItem('tr-lifecycle-start', '1');
  location.replace(location.pathname + '?lifecycle=verify');
  return new Promise(() => {}); // the page reloads
}

async function lifecycleVerify() {
  const test = createStore(LIFECYCLE_DB);
  let result;
  try {
    const again = await loadDeviceKey(test);
    const check = await checkDeviceKey(again.key);
    result = again.status === 'loaded' && check.ok && check.info.signs
      ? `✓ ${tr('read back after reload and signed', '刷新后读回并成功签名')} (${check.info.keyType}, extractable=${check.info.extractable})`
      : `✗ ${again.status}: ${check.problems.join('; ')}`;
  } catch (e) {
    result = '✗ ' + e.message;
  }
  indexedDB.deleteDatabase(LIFECYCLE_DB);
  sessionStorage.setItem('tr-lifecycle', result);
  location.replace(location.pathname + '?lifecycle=done');
}

if (new URLSearchParams(location.search).get('lifecycle') === 'verify' && sessionStorage.getItem('tr-lifecycle-start')) {
  sessionStorage.removeItem('tr-lifecycle-start');
  await lifecycleVerify();
}

$('title').textContent = tr('TailRemote connection check', 'TailRemote 连接检查');
$('note').textContent = tr('Checks this browser and the signaling server without pairing. It has no access to your Mac.', '不配对，只检查这个浏览器和信令服务器，不会访问你的 Mac。');
$('run').textContent = tr('Run check', '开始检查');
$('copy').textContent = tr('Copy diagnostics', '复制诊断信息');
$('run').onclick = run;
$('copy').onclick = async () => { await copyText($('log').textContent || diag.text()); $('copy').textContent = tr('Copied', '已复制'); };
run();

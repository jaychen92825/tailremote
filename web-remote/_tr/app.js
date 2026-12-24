import { $, connect, deviceKeyNotice, pair, pathInfo, readPairingLink, startBridge, store, tr } from './remote.js';
import { DiagLog, copyText, label } from './diag.js';

let live = null;
let diag = new DiagLog((d) => d.render($('diag')));
let retryAction = null;

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').className = bad ? 'bad' : '';
}

function showRetry(text, action) {
  retryAction = action;
  $('retry').textContent = text;
  $('retry').style.display = action ? 'inline-block' : 'none';
}

function freshDiag() {
  diag = new DiagLog((d) => d.render($('diag')));
  diag.render($('diag'));
}

/** On failure: the short reason, the step where it stopped, and the open log. */
function failed(error) {
  const step = diag.failure();
  status((error.message || String(error)) + (step ? `\n${tr('Stopped at', '停在')}: ${label(step.step)}` : ''), true);
  $('diag').open = true;
}

async function render() {
  const macs = await store.listMacs().catch(() => []);
  const list = $('macs');
  list.textContent = '';
  for (const mac of macs) {
    const row = document.createElement('div');
    row.className = 'mac';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = mac.name + (mac.needsRepair ? tr(' · pair again', ' · 需要重新配对') : '');
    const go = document.createElement('button');
    go.textContent = tr('Connect', '连接');
    go.onclick = () => start(mac);
    const forget = document.createElement('button');
    forget.className = 'plain';
    forget.textContent = tr('Forget', '忘记');
    forget.onclick = async () => {
      if (!confirm(tr(`Forget ${mac.name} on this phone?`, `在这台手机上忘记 ${mac.name}？`))) return;
      await store.removeMac(mac.macId);
      render();
    };
    row.append(name, go, forget);
    list.append(row);
  }
  $('hint').textContent = macs.length
    ? ''
    : tr('No Mac paired yet. On the Mac: TailRemote menu > Remote Access Without Tailscale > Pair a Phone, then scan the code.',
      '还没有配对的 Mac。在 Mac 上：TailRemote 菜单 > 免 Tailscale 远程访问 > 配对手机，然后扫码。');
}

async function start(mac) {
  if (live) return;
  freshDiag();
  showRetry('', null);
  try {
    const conn = await connect(mac, (s) => status(s), (step, st, detail) => diag.log(step, st, detail));
    const stopBridge = await startBridge(conn.tunnel);
    live = { ...conn, stopBridge, mac };
    const info = await pathInfo(conn.pc);
    status('');
    showViewer(info, conn.setupMs);
    conn.pc.addEventListener('connectionstatechange', () => {
      if (conn.pc.connectionState === 'failed' || conn.pc.connectionState === 'closed') disconnected(tr('The connection to the Mac ended.', '和 Mac 的连接断开了。'));
    });
  } catch (error) {
    failed(error);
    showRetry(tr('Try again', '重试'), () => start(mac));
    if (deviceKeyNotice()) status(deviceKeyNotice(), true);
  }
}

function showViewer(info, setupMs) {
  $('home').style.display = 'none';
  const frame = $('viewer');
  frame.style.display = 'block';
  frame.src = '/';
  const badge = $('badge');
  if (info) {
    badge.textContent = `${info.kind}${info.rttMs != null ? ' · ' + info.rttMs + ' ms' : ''} · ${(setupMs / 1000).toFixed(1)} s`;
    badge.style.display = 'block';
    setTimeout(() => { badge.style.display = 'none'; }, 4000);
  }
  console.info('TailRemote remote path', info, 'setup ms', setupMs);
}

function disconnected(message) {
  if (!live) return;
  live.stopBridge();
  live.pc.close();
  live = null;
  $('viewer').style.display = 'none';
  $('viewer').src = 'about:blank';
  $('home').style.display = '';
  status(message, true);
  render();
}

async function runPairing(link) {
  freshDiag();
  showRetry('', null);
  try {
    const name = (navigator.userAgentData?.platform || navigator.platform || 'Phone') + ' · ' + new Date().toLocaleDateString();
    const mac = await pair(link, name, { log: (step, st, detail) => diag.log(step, st, detail), onPhase: (s) => status(s) });
    status(tr(`Paired with ${mac.name}. Tap Connect.`, `已和 ${mac.name} 配对。点连接。`));
  } catch (error) {
    failed(error);
    const expired = link.e && Date.now() / 1000 > link.e;
    if (!expired) showRetry(tr('Try pairing again', '重新配对'), () => runPairing(link));
  }
  await render();
}

async function main() {
  $('diagTitle').textContent = tr('Connection diagnostics', '连接诊断');
  $('copyDiag').textContent = tr('Copy diagnostics', '复制诊断信息');
  $('diagLink').textContent = tr('Run a full check', '运行完整检查');
  $('copyDiag').onclick = async () => {
    const ok = await copyText(diag.text());
    $('copyDiag').textContent = ok ? tr('Copied', '已复制') : tr('Copy failed', '复制失败');
    setTimeout(() => { $('copyDiag').textContent = tr('Copy diagnostics', '复制诊断信息'); }, 2000);
  };
  $('retry').onclick = () => retryAction?.();
  const link = readPairingLink();
  if (link) {
    // The pairing secret stays in memory only; drop it from the address bar.
    history.replaceState(null, '', '/_tr/');
    await runPairing(link);
    return;
  }
  if (!window.isSecureContext) {
    status(tr('Open this page over HTTPS.', '请用 HTTPS 打开这个页面。'), true);
    return;
  }
  await render();
}

main();

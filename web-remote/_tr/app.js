import { $, connect, pair, pathInfo, readPairingLink, startBridge, store, tr } from './remote.js';

let live = null;

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').className = bad ? 'bad' : '';
}

async function render() {
  const macs = await store.listMacs();
  const list = $('macs');
  list.textContent = '';
  for (const mac of macs) {
    const row = document.createElement('div');
    row.className = 'mac';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = mac.name;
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
  try {
    const conn = await connect(mac, (s) => status(s));
    const stopBridge = await startBridge(conn.tunnel);
    live = { ...conn, stopBridge, mac };
    const info = await pathInfo(conn.pc);
    status('');
    showViewer(info, conn.setupMs);
    conn.pc.addEventListener('connectionstatechange', () => {
      if (conn.pc.connectionState === 'failed' || conn.pc.connectionState === 'closed') disconnected(tr('The connection to the Mac ended.', '和 Mac 的连接断开了。'));
    });
  } catch (error) {
    status(error.message || String(error), true);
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

async function main() {
  if (!window.isSecureContext) {
    status(tr('Open this page over HTTPS.', '请用 HTTPS 打开这个页面。'), true);
    return;
  }
  const link = readPairingLink();
  if (link) {
    history.replaceState(null, '', '/_tr/');
    status(tr(`Pairing with ${link.n || 'your Mac'}… Confirm on the Mac.`, `正在和 ${link.n || '你的 Mac'} 配对…请在 Mac 上确认。`));
    try {
      const name = (navigator.userAgentData?.platform || navigator.platform || 'Phone') + ' · ' + new Date().toLocaleDateString();
      const mac = await pair(link, name);
      status(tr(`Paired with ${mac.name}.`, `已和 ${mac.name} 配对。`));
    } catch (error) {
      status(error.message || String(error), true);
    }
  }
  await render();
}

main();

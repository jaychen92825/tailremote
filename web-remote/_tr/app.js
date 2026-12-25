import { $, connect, deviceKeyNotice, pair, pathInfo, readPairingLink, startBridge, store, tr } from './remote.js';
import { DiagLog, copyText, label } from './diag.js';
import { StaticCache } from './static-cache.js';

let live = null;
let starting = false;
let diag = new DiagLog((d) => d.render($('diag')));
let retryAction = null;

// Automatic reconnect: after the connection to the Mac drops (network
// change, Tailscale switched off, Wi-Fi to mobile data, the page coming back
// from the background), connect again on its own with growing waits; a new
// connection picks whatever path works now (same network, or a direct path
// across the internet). Not after the Disconnect button, and not for errors
// that a retry can't fix (no longer paired, an answer not signed by the Mac).
const RETRY_WAITS_MS = [1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000];
let auto = null; // { mac, attempt, timer }

function nextRetryWait(attempt) {
  return attempt < RETRY_WAITS_MS.length ? RETRY_WAITS_MS[attempt] : null;
}

function stopAuto() {
  if (auto?.timer) clearTimeout(auto.timer);
  auto = null;
}

function scheduleReconnect(mac) {
  if (!auto || auto.mac.macId !== mac.macId) auto = { mac, attempt: 0, timer: 0 };
  if (auto.timer) return;
  const wait = nextRetryWait(auto.attempt);
  if (wait == null) {
    stopAuto();
    status(tr('Could not reconnect to the Mac. Check the network, then tap Connect.', '没能重新连上 Mac。检查一下网络，再点连接。'), true);
    showRetry(tr('Try again', '重试'), () => start(mac));
    return;
  }
  auto.attempt += 1;
  status(tr(`Connection lost. Reconnecting (try ${auto.attempt})…`, `连接断开，正在重新连接（第 ${auto.attempt} 次）…`));
  showRetry(tr('Reconnect now', '立即重连'), reconnectNow);
  auto.timer = setTimeout(() => {
    if (!auto) return;
    auto.timer = 0;
    start(auto.mac, { auto: true });
  }, wait);
}

function reconnectNow() {
  if (!auto || live) return;
  if (auto.timer) clearTimeout(auto.timer);
  auto.timer = 0;
  start(auto.mac, { auto: true });
}

// Back online, or the page back in front: don't wait out the timer.
window.addEventListener('online', () => { if (auto?.timer) reconnectNow(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && auto?.timer) reconnectNow();
});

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
      await StaticCache.forget(mac.macId);
      render();
    };
    row.append(name, go, forget);
    list.append(row);
  }
  // Each browser keeps its own pairing: an app installed from this browser
  // shares it, a separate app (another browser, an app that wraps web pages)
  // starts with none and pairs once on its own.
  $('hint').textContent = macs.length
    ? ''
    : tr('No Mac is paired in this app yet. On the Mac: TailRemote menu > Remote Access Without Tailscale > Pair a Phone, then scan the code. Each browser or app keeps its own pairing; the app you install from this browser keeps this one.',
      '这个应用里还没有配对的 Mac。在 Mac 上：TailRemote 菜单 > 免 Tailscale 远程访问 > 配对手机，然后扫码。每个浏览器或应用各自保存配对；从这个浏览器安装到桌面的应用会沿用这里的配对。');
  if (macs.length) keepStorage();
}

/**
 * Asks the browser to keep this site's storage (the device key and the
 * paired Macs) when the phone runs low on space. An installed app usually
 * gets this on its own; a page in a tab may be refused, which is logged
 * and otherwise harmless.
 */
let storageAsked = false;
async function keepStorage() {
  if (storageAsked || !navigator.storage?.persist) return;
  storageAsked = true;
  try {
    const already = await navigator.storage.persisted?.();
    const kept = already || await navigator.storage.persist();
    diag.log('storage-persist', kept ? 'ok' : 'info', { value: kept ? 'kept' : 'may be cleared when space runs low' });
  } catch (e) {
    diag.log('storage-persist', 'info', { error: e.message || String(e) });
  }
}

// Install to the home screen: a button where the browser offers it
// (Chrome on Android), a one-line hint elsewhere, nothing once installed.
const standalone = () => matchMedia('(display-mode: standalone), (display-mode: fullscreen), (display-mode: minimal-ui)').matches ||
  navigator.standalone === true;
let installPrompt = null;
function setupInstall() {
  const button = $('install');
  const hint = $('installHint');
  if (standalone()) return;
  button.textContent = tr('Install TailRemote on this phone', '把 TailRemote 安装到手机桌面');
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    button.hidden = false;
    hint.hidden = true;
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    button.hidden = true;
    hint.hidden = true;
  });
  button.onclick = async () => {
    if (!installPrompt) return;
    const prompt = installPrompt;
    installPrompt = null;
    button.hidden = true;
    try { await prompt.prompt(); } catch {}
  };
  // No offer from the browser after a moment (Safari, Firefox, or Chrome
  // still deciding): how to do it by hand.
  setTimeout(() => {
    if (installPrompt || standalone()) return;
    hint.textContent = /iPhone|iPad/.test(navigator.userAgent)
      ? tr('To put TailRemote on the home screen: Share, then Add to Home Screen.', '要放到主屏幕：点「分享」，再点「添加到主屏幕」。')
      : tr('To put TailRemote on the home screen: open the browser menu, then Install app or Add to Home screen.', '要放到桌面：打开浏览器菜单，选「安装应用」或「添加到主屏幕」。');
    hint.hidden = false;
  }, 4000);
}

// The viewer's service worker, registered when the page opens (not only on
// Connect), so the browser sees an installable app with its worker in place.
// Same script and scope as the one Connect uses.
function registerWorker() {
  navigator.serviceWorker?.register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .then(() => diag.log('sw-register', 'ok', {}))
    .catch((e) => diag.log('sw-register', 'info', { error: e.message || String(e) }));
}

async function start(mac, { auto: automatic = false } = {}) {
  if (live || starting) return;
  if (!automatic) stopAuto();
  starting = true;
  const startedAt = performance.now();
  freshDiag();
  showRetry('', null);
  const log = (step, st, detail) => diag.log(step, st, detail);
  let conn = null;
  let stopBridge = null;
  try {
    conn = await connect(mac, (s) => status(s), log);
    stopBridge = await startBridge(conn.tunnel, log, { macId: mac.macId });
    const info = await pathInfo(conn.pc);
    status(tr('Connected. Loading the remote desktop…', '已连接，正在加载远程桌面…'));
    // The connect screen stays up, with its diagnostics, until the viewer
    // page has really loaded in the frame.
    await loadViewer();
    live = { ...conn, stopBridge, mac };
    stopAuto();
    status('');
    revealViewer(info, conn.setupMs);
    watchConnection(live);
    watchFirstFrame(live, info, conn.setupMs, startedAt);
  } catch (error) {
    resetViewer();
    stopBridge?.();
    conn?.pc?.close();
    if (automatic && !error.permanent && !deviceKeyNotice()) {
      diag.log('reconnect', 'failed', { error: error.message || String(error) });
      scheduleReconnect(mac);
    } else {
      stopAuto();
      failed(error);
      showRetry(tr('Try again', '重试'), () => start(mac));
      if (deviceKeyNotice()) status(deviceKeyNotice(), true);
    }
  } finally {
    starting = false;
  }
}

// Drops: "failed" or "closed" right away; "disconnected" may come back by
// itself (a short gap), so give it a few seconds. A network change (VPN off,
// Wi-Fi to mobile data) while the link looks unwell: reconnect at once.
function watchConnection(session) {
  const pc = session.pc;
  let graceTimer = 0;
  const lost = () => {
    clearTimeout(graceTimer);
    if (live !== session) return;
    const mac = session.mac;
    disconnected(tr('The connection to the Mac ended.', '和 Mac 的连接断开了。'));
    scheduleReconnect(mac);
  };
  pc.addEventListener('connectionstatechange', () => {
    const st = pc.connectionState;
    if (st === 'failed' || st === 'closed') lost();
    else if (st === 'disconnected') { clearTimeout(graceTimer); graceTimer = setTimeout(() => { if (pc.connectionState !== 'connected') lost(); }, 4000); }
    else if (st === 'connected') clearTimeout(graceTimer);
  });
  // Back from the background: the Mac drops a link it hasn't heard from for
  // a few seconds, while this page may still think it's up until the
  // browser's own checks give out (up to half a minute). After a longer
  // absence, ask the Mac; no answer within 1.5 s means reconnect now.
  let hiddenAt = document.visibilityState === 'hidden' ? performance.now() : 0;
  const onVisibility = async () => {
    if (document.visibilityState === 'hidden') { hiddenAt = performance.now(); return; }
    const away = hiddenAt ? performance.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (live !== session || away < 3000) return;
    const alive = pc.connectionState === 'connected' && await session.probe?.(1500);
    diag.log('resume-check', alive ? 'ok' : 'info', { ms: Math.round(away), value: alive ? 'still connected' : 'reconnecting' });
    if (!alive && live === session) {
      const mac = session.mac;
      disconnected(tr('The connection to the Mac ended.', '和 Mac 的连接断开了。'));
      clearTimeout(auto?.timer);
      auto = { mac, attempt: 0, timer: 0 };
      start(mac, { auto: true });
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  const onNetwork = () => {
    if (live !== session) return;
    setTimeout(() => {
      if (live === session && pc.connectionState !== 'connected') lost();
    }, 1500);
  };
  window.addEventListener('online', onNetwork);
  navigator.connection?.addEventListener?.('change', onNetwork);
  session.unwatch = () => {
    clearTimeout(graceTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onNetwork);
    navigator.connection?.removeEventListener?.('change', onNetwork);
  };
}

/**
 * Loads the TailRemote page from the Mac into the (still hidden) frame and
 * checks that it really rendered: a frame the browser refused, an error page
 * or a page without the viewer counts as a failure, with the reason logged.
 */
function loadViewer(timeoutMs = 25_000) {
  const frame = $('viewer');
  const started = Date.now();
  diag.log('viewer-load', 'pending', {});
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error, detail = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      frame.removeEventListener('load', onLoad);
      diag.log(error ? 'viewer-load' : 'viewer-ready', error ? 'failed' : 'ok', { ms: Date.now() - started, ...detail });
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => done(new Error(tr('The remote desktop page did not load in time.', '远程桌面页面加载超时。')), { reason: 'timeout' }), timeoutMs);
    const onLoad = () => {
      let doc = null;
      try { doc = frame.contentDocument; } catch { doc = null; }
      // A leftover about:blank load from the last attempt: wait for the real one.
      if (doc && doc.URL === 'about:blank') return;
      // A frame Chrome refused (for example X-Frame-Options) is an error
      // page from another origin: its document can't be read here.
      if (!doc || doc.location.origin !== location.origin) {
        done(new Error(tr('The browser refused to show the remote desktop page.', '浏览器拒绝显示远程桌面页面。')), { reason: 'frame blocked by the browser' });
        return;
      }
      if (!doc.getElementById('screen')) {
        const text = (doc.body?.innerText || '').trim().slice(0, 120);
        done(new Error(tr('The Mac answered, but not with the remote desktop page.', 'Mac 有回应，但返回的不是远程桌面页面。')), { reason: 'page without the viewer', value: text });
        return;
      }
      try {
        frame.contentWindow.addEventListener('error', (e) => diag.log('viewer-error', 'failed', { error: e.message }), { once: true });
      } catch {}
      done(null, { value: doc.title || '' });
    };
    frame.addEventListener('load', onLoad);
    // Laid out at full size so the page measures the real screen, but not
    // shown or touchable until it has loaded.
    frame.style.visibility = 'hidden';
    frame.style.display = 'block';
    showInFrame('/');
  });
}

/**
 * Loads a page in the frame without adding it to the browser's history.
 * Setting src did add one each time, so after a reconnect the phone's back
 * gesture went back to an empty frame with the connection still up.
 */
function showInFrame(url) {
  const frame = $('viewer');
  try {
    frame.contentWindow.location.replace(url);
  } catch {
    frame.src = url;
  }
}

/**
 * How long until the picture shows: the viewer page in the frame opens its
 * own video connection after it loads. Logged, and shown on the badge with
 * the connection time, so a slow start shows which part was slow.
 */
function watchFirstFrame(session, info, setupMs, startedAt) {
  const shownAt = performance.now();
  const timer = setInterval(() => {
    if (live !== session || performance.now() - shownAt > 90_000) { clearInterval(timer); return; }
    let video = null;
    try { video = $('viewer').contentDocument?.getElementById('screen'); } catch {}
    if (!video || video.readyState < 2 || !video.videoWidth) return;
    clearInterval(timer);
    const total = Math.round(performance.now() - startedAt);
    diag.log('first-frame', 'ok', { ms: total, value: `picture ${((total - setupMs) / 1000).toFixed(1)} s after the link` });
    const badge = $('badge');
    badge.textContent = `${info?.kind || ''}${info?.rttMs != null ? ' · ' + info.rttMs + ' ms' : ''} · ${tr('link', '连接')} ${(setupMs / 1000).toFixed(1)} s · ${tr('picture', '画面')} ${(total / 1000).toFixed(1)} s`;
    badge.style.display = 'block';
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => { badge.style.display = 'none'; }, 6000);
  }, 250);
}

let badgeTimer = 0;
function revealViewer(info, setupMs) {
  $('home').style.display = 'none';
  $('viewer').style.visibility = 'visible';
  const badge = $('badge');
  if (info) {
    badge.textContent = `${info.kind}${info.rttMs != null ? ' · ' + info.rttMs + ' ms' : ''} · ${(setupMs / 1000).toFixed(1)} s`;
    badge.style.display = 'block';
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => { badge.style.display = 'none'; }, 4000);
  }
  console.info('TailRemote remote path', info, 'setup ms', setupMs);
}

function resetViewer() {
  const frame = $('viewer');
  frame.style.display = 'none';
  frame.style.visibility = 'hidden';
  showInFrame('about:blank');
  $('home').style.display = '';
}

function disconnected(message, bad = true) {
  if (!live) return;
  live.unwatch?.();
  live.stopBridge();
  live.pc.close();
  live = null;
  resetViewer();
  status(message, bad);
  render();
}

// The viewer's Disconnect button: it has already told the Mac; close the
// direct link and go back to the list of Macs.
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== $('viewer').contentWindow) return;
  if (event.data?.type === 'tr-disconnect') {
    stopAuto();
    disconnected(tr('Disconnected. The Mac has its screen back.', '已断开连接，Mac 的显示已恢复。'), false);
  }
});

async function runPairing(link) {
  freshDiag();
  showRetry('', null);
  try {
    const name = (navigator.userAgentData?.platform || navigator.platform || 'Phone') + ' · ' + new Date().toLocaleDateString();
    const mac = await pair(link, name, { log: (step, st, detail) => diag.log(step, st, detail), onPhase: (s) => status(s) });
    status(tr(`Paired with ${mac.name}. Tap Connect.`, `已和 ${mac.name} 配对。点连接。`));
    keepStorage();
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
  if (window.isSecureContext) {
    registerWorker();
    setupInstall();
  }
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

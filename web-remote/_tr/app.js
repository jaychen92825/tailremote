import { $, askTailscalePage, connect, deviceKeyNotice, pair, pathInfo, readPairingLink, startBridge, store, tr } from './remote.js';
import { closeOnOutsideTap, closeSheet, el, fillSteps, hidePath, macNote, menuItem, openSheet, sheetButtons, show, showMacs, showPath } from './home.js';
import { DiagLog, copyText, label } from './diag.js';
import { StaticCache } from './static-cache.js';
import { createQuietWatch, createTunnelSwitch, packetsReceived, PING_MS, QUIET_MS } from './link.js';

let live = null;
let starting = null; // AbortController of the attempt under way
let pairing = false;
let diag = new DiagLog((d) => d.render($('diag')));

// Automatic reconnect: after the connection to the Mac drops (network
// change, Tailscale switched off, Wi-Fi to mobile data, the page coming back
// from the background), connect again on its own with growing waits; a new
// connection picks whatever path works now (same network, Tailscale, or a
// direct path across the internet). Not after the Disconnect button, and not for errors
// that a retry can't fix (no longer paired, an answer not signed by the Mac).
const RETRY_WAITS_MS = [1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000];
// About a quarter of a minute.
const DISK_AFTER_TRIES = 4;
let auto = null; // { mac, attempt, timer }
let lastPath = ''; // the kind of path the last connection used
// The connection is gone for good: how long a new one may take to come up
// under the viewer, before this page's own screen says what is going on.
const RENEW_LIMIT_MS = 10_000;
// The viewer waits up to 8 s for the Mac to say that everything is put back.
const LEAVE_MS = 9_000;

function nextRetryWait(attempt) {
  return attempt < RETRY_WAITS_MS.length ? RETRY_WAITS_MS[attempt] : null;
}

function stopAuto() {
  if (auto?.timer) clearTimeout(auto.timer);
  auto = null;
}

function scheduleReconnect(mac, error = null) {
  if (!auto || auto.mac.macId !== mac.macId) auto = { mac, attempt: 0, timer: 0 };
  if (auto.timer) return;
  const wait = nextRetryWait(auto.attempt);
  if (wait == null) {
    if (document.visibilityState === 'hidden') {
      // Nobody is looking: go on when the page is back in front.
      auto.parked = true;
      return;
    }
    stopAuto();
    diskInstead(mac, error).then((disk) => {
      if (starting || live || auto) return;
      showFailure(mac, tr('Check the network on this device and that the Mac is awake.', '请检查这台设备的网络，并确认 Mac 没有睡眠。'),
        { title: tr(`${mac.name} can't be reached`, `连不上 ${mac.name}`), error, disk });
    });
    return;
  }
  auto.attempt += 1;
  const seconds = Math.round(wait / 1000);
  const other = tailscaleInstead(mac, error);
  const next = seconds > 2
    ? tr(`Trying ${mac.name} again in ${seconds} seconds.`, `${seconds} 秒后再次连接 ${mac.name}。`)
    : tr(`Reconnecting to ${mac.name}…`, `正在重新连接 ${mac.name}…`);
  const stop = () => { stopAuto(); render(); };
  const screen = (disk = null) => show({
    face: 'stuck',
    title: tr('Connection lost', '连接断开了'),
    text: [next, disk?.hint, other?.hint].filter(Boolean).join(' '),
    primary: other || { label: tr('Reconnect now', '立即重连'), run: reconnectNow },
    secondary: disk || { label: tr('Stop', '停止'), run: stop },
    back: disk ? stop : null,
  });
  screen();
  // Away for longer than a moment: it may have been restarted.
  if (auto.attempt > DISK_AFTER_TRIES) {
    const timer = auto;
    diskInstead(mac, error).then((disk) => { if (disk && auto === timer && auto.timer) screen(disk); });
  }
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
  if (auto.parked) {
    auto.parked = false;
    auto.attempt = 0;
  }
  start(auto.mac, { auto: true });
}

// Back online, or the page back in front: don't wait out the timer.
window.addEventListener('online', () => { if (auto?.timer || auto?.parked) reconnectNow(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (auto?.timer || auto?.parked)) reconnectNow();
});

function freshDiag() {
  diag = new DiagLog((d) => d.render($('diag')));
  diag.render($('diag'));
}

function showDetails() {
  closeSheet();
  const stopped = diag.failure();
  $('diagText').textContent = !diag.entries.length
    ? tr('Nothing yet. This fills in when you connect.', '还没有记录，连接时会写在这里。')
    : stopped ? tr(`Stopped at: ${label(stopped.step)}`, `停在这一步：${label(stopped.step)}`)
      : tr('The steps of the last connection.', '最近一次连接的各个步骤。');
  if (!$('diag').open) $('diag').showModal();
}

/**
 * The signaling server is out of reach, or the Mac isn't there: the Mac's own
 * Tailscale page needs neither. A button and not a redirect, because it is
 * another address, with its own unlock setup. Null when it can't help.
 */
function tailscaleInstead(mac, error) {
  if (!error?.signaling || !mac.tailscale) return null;
  return {
    label: tr('Open over Tailscale', '用 Tailscale 打开'),
    hint: tr('With Tailscale on, this device can open the Mac without the server.', '这台设备开着 Tailscale 的话，不经过服务器也能打开这台 Mac。'),
    run: () => {
      stopAuto();
      render();
      location.assign(mac.tailscale);
    },
  };
}

// The viewer keeps these for the Macs it was connected to (web/disk-unlock.js).
const DISK_CARDS = 'tailremote.diskCards';
const DISK_WANTED = 'tailremote.diskUnlockFor';
function diskCards() {
  try { return JSON.parse(localStorage.getItem(DISK_CARDS)) || {}; } catch { return {}; }
}

/**
 * The Mac isn't there, and may be waiting for its disk password after a
 * restart: another paired Mac at home can pass that on. Null when it can't help.
 */
async function diskInstead(mac, error) {
  if (!error?.offline || !diskCards()[mac.macId]) return null;
  const helpers = (await store.listMacs().catch(() => [])).filter((m) => m.macId !== mac.macId && !m.needsRepair);
  if (!helpers.length) return null;
  const ask = (helper) => {
    closeSheet();
    try { sessionStorage.setItem(DISK_WANTED, mac.macId); } catch {}
    start(helper);
  };
  return {
    label: tr('Unlock its disk', '解锁它的硬盘'),
    hint: tr('If it was just restarted, it may be waiting for its disk password. Another Mac at home can enter it.',
      '如果它刚重启过，可能停在硬盘密码，可以让家里另一台 Mac 帮忙输入。'),
    run: () => {
      stopAuto();
      if (helpers.length === 1) { ask(helpers[0]); return; }
      openSheet(tr('Which Mac is at home with it?', '哪台 Mac 和它在同一个网络？'),
        ...helpers.map((m) => menuItem(m.name, () => ask(m))), menuItem(tr('Cancel', '取消'), closeSheet));
    },
  };
}

/** Couldn't connect: what happened, what to do, and the steps one tap away. */
function showFailure(mac, text, { title = tr(`Couldn't connect to ${mac.name}`, `没连上 ${mac.name}`), again = null, error = null, disk = null } = {}) {
  const retry = again || { label: tr('Try again', '重试'), run: () => start(mac) };
  const other = tailscaleInstead(mac, error);
  show({
    face: 'stuck',
    title,
    text: [text, disk?.hint, other?.hint].filter(Boolean).join(' '),
    primary: other || retry,
    // The details are in the More menu as well.
    secondary: disk || (other ? retry : { label: tr('Connection details', '连接详情'), run: showDetails }),
    back: () => render(),
  });
}

/** The paired Macs: one is shown large, several as a list, none as a guide. */
async function render(note = '') {
  const macs = await store.listMacs().catch(() => []);
  // Anything that started meanwhile has the screen.
  if (starting || pairing || auto || live) return;
  // Each browser keeps its own pairing: an app installed from this browser
  // shares it, a separate app (another browser, an app that wraps web pages)
  // starts with none and pairs once on its own.
  if (!macs.length) {
    show({
      view: 'guide',
      title: tr('Pair your Mac', '配对你的 Mac'),
      text: note || tr('Once paired, this device reaches it from anywhere.', '配对一次，之后在哪里都能连上它。'),
      primary: { label: tr('Paste a pairing link', '粘贴配对链接'), run: pasteLink },
    });
    return;
  }
  keepStorage();
  macs.sort((a, b) => (b.lastConnected || b.paired || 0) - (a.lastConnected || a.paired || 0));
  if (macs.length > 1) {
    show({ view: 'list', title: tr('Your Macs', '你的 Mac'), text: note });
    showMacs(macs, { open: openMac, manage: manageMac });
    return;
  }
  const [mac] = macs;
  show({
    title: mac.name,
    text: note || macNote(mac),
    primary: { label: mac.needsRepair ? tr('Pair again', '重新配对') : tr('Connect', '连接'), run: () => openMac(mac) },
  });
}

function openMac(mac) {
  if (mac.needsRepair) showGuide();
  else start(mac);
}

function showGuide() {
  openSheet(tr('Pair a Mac', '配对 Mac'), fillSteps(el('ol', 'steps')),
    sheetButtons({ label: tr('Paste a link', '粘贴链接'), run: pasteLink }, { label: tr('Close', '关闭'), run: closeSheet }));
}

// Scanning opens the phone's default browser, which isn't always this app
// (an app on the iPhone's home screen keeps its own pairing). There, the link
// from "Copy Link" on the Mac is pasted instead.
function pasteLink() {
  const form = el('form');
  const field = el('input');
  field.type = 'url';
  field.placeholder = 'https://…/_tr/#pair=…';
  field.autocomplete = 'off';
  field.setAttribute('aria-label', tr('Pairing link', '配对链接'));
  const wrong = el('p', 'wrong');
  wrong.setAttribute('role', 'alert');
  wrong.hidden = true;
  const go = el('button', 'primary', tr('Pair', '配对'));
  go.type = 'submit';
  form.append(el('p', '', tr('In the TailRemote window on the Mac, click Copy Link under P2P Access and send it to this device. It works once, for 5 minutes.',
    '在 Mac 的 TailRemote 窗口里，点「P2P 连接」里的「复制链接」，发到这台设备。链接只能用一次，5 分钟内有效。')), field, wrong, go);
  form.onsubmit = (event) => {
    event.preventDefault();
    const link = readPairingLink(field.value);
    if (!link) {
      wrong.textContent = tr('That isn\'t a pairing link. Copy it again on the Mac.', '这不是配对链接，请在 Mac 上重新复制。');
      wrong.hidden = false;
      field.focus();
      return;
    }
    closeSheet();
    openLink(link);
  };
  openSheet(tr('Paste a pairing link', '粘贴配对链接'), form);
  field.focus();
}

function manageMac(mac) {
  openSheet(mac.name,
    menuItem(tr('Forget this Mac', '忘记这台 Mac'), () => forgetMac(mac), 'danger'),
    menuItem(tr('Cancel', '取消'), closeSheet));
}

function forgetMac(mac) {
  openSheet(tr(`Forget ${mac.name}?`, `忘记 ${mac.name}？`),
    el('p', '', tr('This device deletes the pairing. To connect again, scan a new code on the Mac.', '这台设备会删除配对信息。以后要再连接，需要在 Mac 上重新扫码。')),
    sheetButtons({ label: tr('Cancel', '取消'), run: closeSheet }, {
      label: tr('Forget', '忘记'),
      className: 'danger',
      run: async () => {
        await store.removeMac(mac.macId);
        const { [mac.macId]: gone, ...cards } = diskCards();
        if (gone) localStorage.setItem(DISK_CARDS, JSON.stringify(cards));
        await StaticCache.forget(mac.macId);
        closeSheet();
        render();
      },
    }));
}

async function showMore() {
  const macs = await store.listMacs().catch(() => []);
  const items = [];
  if (macs.length) items.push(menuItem(tr('Pair another Mac', '配对另一台 Mac'), showGuide));
  if (installPrompt) items.push(menuItem(tr('Install on this device', '安装到桌面'), install));
  items.push(menuItem(tr('Connection details', '连接详情'), showDetails));
  if (macs.length === 1) items.push(menuItem(tr(`Forget ${macs[0].name}`, `忘记 ${macs[0].name}`), () => forgetMac(macs[0]), 'danger'));
  openSheet(tr('More', '更多'), ...items);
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

// Install to the home screen: in the More menu where the browser offers it
// (Chrome on Android), a line at the bottom elsewhere, nothing once installed.
const standalone = () => matchMedia('(display-mode: standalone), (display-mode: fullscreen), (display-mode: minimal-ui)').matches ||
  navigator.standalone === true;
let installPrompt = null;
async function install() {
  closeSheet();
  const prompt = installPrompt;
  installPrompt = null;
  try { await prompt?.prompt(); } catch {}
}
function setupInstall() {
  const hint = $('installHint');
  if (standalone()) return;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    hint.hidden = true;
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    hint.hidden = true;
  });
  // No offer from the browser after a moment (Safari, Firefox, or Chrome
  // still deciding): how to do it by hand.
  setTimeout(() => {
    if (installPrompt || standalone()) return;
    hint.textContent = /iPhone|iPad/.test(navigator.userAgent)
      ? tr('To keep it on the home screen: Share, then Add to Home Screen.', '想放到主屏幕：点「分享」，再点「添加到主屏幕」。')
      : tr('To keep it on the home screen: browser menu, then Add to Home screen.', '想放到桌面：打开浏览器菜单，选「添加到主屏幕」。');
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

/**
 * The Mac shows one code for every phone: a paired one connects with it, a
 * new one, or one the Mac has removed meanwhile, pairs.
 */
async function openLink(link) {
  const macs = await store.listMacs().catch(() => []);
  const mac = macs.find((m) => m.macId === link.m && m.pub === link.k && !m.needsRepair);
  if (mac) await start(mac, { link });
  else await runPairing(link);
}

async function start(mac, { auto: automatic = false, link = null } = {}) {
  if (live || starting) return;
  if (!automatic) stopAuto();
  const attempt = new AbortController();
  starting = attempt;
  const startedAt = performance.now();
  freshDiag();
  const log = (step, st, detail) => diag.log(step, st, detail);
  // Four steps, a quarter of the Mac's screen each: found, answered,
  // connected, desktop loaded.
  const progress = (text, step) => {
    if (starting !== attempt) return;
    show({
      face: 'waking',
      lit: step / 5,
      title: automatic ? tr(`Reconnecting to ${mac.name}`, `正在重新连接 ${mac.name}`) : tr(`Connecting to ${mac.name}`, `正在连接 ${mac.name}`),
      text,
      secondary: { label: tr('Cancel', '取消'), run: cancel },
    });
  };
  const cancel = () => {
    stopAuto();
    starting = null;
    attempt.abort();
    resetViewer();
    render();
  };
  progress(tr('Looking for your Mac…', '正在找你的 Mac…'), 1);
  let conn = null;
  let stopBridge = null;
  const cleanUp = () => {
    stopBridge?.();
    conn?.pc?.close();
  };
  try {
    // The ways before the last one weren't there: don't wait as long for them
    // again. One that is there now opens well within this. Not after a direct
    // path when somebody taps Connect: Tailscale goes before it and may only
    // have been slow to wake up.
    const quick = (automatic && ['Tailscale', 'Direct P2P'].includes(lastPath)) || (lastPath || mac.lastPath) === 'Relay';
    // Moments after the relay was the only way, it most likely still is.
    conn = await connect(mac, progress, log, { signal: attempt.signal, quick, relayNow: automatic && lastPath === 'Relay' });
    attempt.signal.throwIfAborted();
    const link = createTunnelSwitch(conn.tunnel);
    stopBridge = await startBridge(link, log, { macId: mac.macId, others: (await store.listMacs().catch(() => [])).length > 1 });
    const info = await pathInfo(conn.pc, conn.relayed);
    lastPath = info?.kind || '';
    attempt.signal.throwIfAborted();
    progress(tr('Opening the desktop…', '正在打开桌面…'), 4);
    // The connect screen stays up until the viewer page has really loaded in
    // the frame.
    await loadViewer(attempt.signal, stopBridge.frame);
    attempt.signal.throwIfAborted();
    live = { ...conn, link, stopBridge, mac };
    starting = null;
    stopAuto();
    show({ face: 'awake', lit: 1, title: mac.name });
    revealViewer();
    console.info('TailRemote remote path', info, 'setup ms', conn.setupMs);
    remember(live);
    watchConnection(live);
    watchFirstFrame(live, info, conn.setupMs, startedAt);
  } catch (error) {
    cleanUp();
    // Cancelled: another screen, or another attempt, is already up.
    if (attempt.signal.aborted) return;
    starting = null;
    resetViewer();
    if (automatic && !error.permanent && !deviceKeyNotice()) {
      diag.log('reconnect', 'failed', { error: error.message || String(error) });
      scheduleReconnect(mac, error);
      return;
    }
    stopAuto();
    if (error.code === 'not-paired' && link) {
      await runPairing(link);
      return;
    }
    const repair = Boolean(deviceKeyNotice()) || error.code === 'not-paired';
    const disk = await diskInstead(mac, error);
    // Something else was started meanwhile.
    if (starting || live) return;
    showFailure(mac, deviceKeyNotice() || error.message || String(error),
      { again: repair ? { label: tr('Pair again', '重新配对'), run: showGuide } : null, error, disk });
  }
}

/** Keeps when this Mac was last reached, and its Tailscale page if it has one. */
async function remember(session) {
  const save = (more) => {
    session.mac = { ...session.mac, ...more };
    return store.putMac(session.mac).catch(() => {});
  };
  await save({ lastConnected: Date.now(), lastPath });
  const page = await askTailscalePage(session.tunnel);
  if (live === session && page !== null && page !== (session.mac.tailscale || '')) await save({ tailscale: page });
}

/**
 * Keeps the session connected. When nothing arrives any more, a new connection
 * is made next to the old one; whichever works first goes on, and the viewer
 * page stays as it is, with its last picture. Only when that doesn't work out
 * does this page's own screen come back and keep trying from there.
 *
 * "failed" counts as gone right away; "disconnected" may come back by itself
 * (a short gap), so it gets a few seconds. A network change (VPN off, Wi-Fi to
 * mobile data) while the link looks unwell: gone at once.
 */
function watchConnection(session) {
  let graceTimer = 0;
  let limitTimer = 0;
  let watch = createQuietWatch();
  let silentMs = 0;
  let spare = null; // AbortController of a new connection under way

  const giveUp = (error = null) => {
    if (live !== session) return;
    const mac = session.mac;
    disconnected();
    scheduleReconnect(mac, error);
  };

  /** Reads what has arrived; false when the session ended or moved on meanwhile. */
  const listen = async () => {
    const { pc, tunnel } = session;
    const heard = await packetsReceived(pc) ?? tunnel.heard;
    if (live !== session || session.pc !== pc) return false;
    silentMs = watch.sample(heard, performance.now());
    return true;
  };

  const renew = async (why) => {
    if (spare || live !== session) return;
    const attempt = spare = new AbortController();
    const t0 = performance.now();
    const silent = silentMs;
    diag.log('link-quiet', 'info', { ms: Math.round(silent), reason: why });
    let next = null;
    let failure = null;
    try {
      next = await connect(session.mac, () => {}, (step, st, detail) => { if (!attempt.signal.aborted) diag.log(step, st, detail); },
        { signal: attempt.signal, quick: true, relayNow: lastPath === 'Relay' });
    } catch (error) {
      failure = error;
    }
    // As it is now, not at the last look.
    if (next && !session.gone) await listen();
    if (attempt.signal.aborted || live !== session) { next?.pc.close(); return; }
    spare = null;
    if (failure) {
      diag.log('link-renew', 'failed', { error: failure.message || String(failure) });
      if (session.gone) giveUp(failure);
      return;
    }
    if (!session.gone && silentMs < QUIET_MS) {
      next.pc.close();
      diag.log('link-renew', 'info', { value: 'the old connection came back' });
      return;
    }
    takeOver(next, `after ${why === 'silent' ? `${(silent / 1000).toFixed(1)} s of silence` : why}, new link in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  };

  const takeOver = (next, note) => {
    const old = session.pc;
    clearTimeout(graceTimer);
    clearTimeout(limitTimer);
    session.gone = false;
    watch = createQuietWatch();
    silentMs = 0;
    Object.assign(session, next);
    session.link.use(next.tunnel);
    old.close();
    follow(note);
    // The picture has a connection of its own, which most likely went the
    // same way. An older viewer finds that out by itself.
    $('viewer').contentWindow.postMessage({ type: 'tr-new-link' }, location.origin);
  };

  const lost = (why) => {
    clearTimeout(graceTimer);
    if (live !== session || session.gone) return;
    // Disconnect was pressed and the link died before the Mac answered.
    if (session.leaving) { left(false); return; }
    session.gone = true;
    limitTimer = setTimeout(giveUp, RENEW_LIMIT_MS);
    renew(why);
  };

  /** Listens to the connection in use now, and tells the Mac's log about it. */
  const follow = (note = '') => {
    const { pc, ping, relayed } = session;
    pc.addEventListener('connectionstatechange', () => {
      if (session.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') lost(st);
      else if (st === 'disconnected') { clearTimeout(graceTimer); graceTimer = setTimeout(() => { if (session.pc === pc && pc.connectionState !== 'connected') lost('disconnected'); }, 4000); }
      else if (st === 'connected') clearTimeout(graceTimer);
    });
    // A moment later: right after it opens the browser doesn't know the path.
    setTimeout(async () => {
      const info = await pathInfo(pc, relayed).catch(() => null);
      if (live !== session || session.pc !== pc || !info) return;
      ping([`path ${info.kind}${info.over ? ` ${info.over}` : ''}`, info.rttMs == null ? '' : `${info.rttMs} ms`, note].filter(Boolean).join(', '));
      if (!note) return;
      lastPath = info.kind;
      diag.log('link-renew', 'ok', { value: [info.kind, info.over, note].filter(Boolean).join(', ') });
      remember(session);
    }, 2000);
  };
  follow();

  const look = setInterval(async () => {
    if (document.visibilityState === 'hidden') return;
    if (!await listen()) return;
    const { dc, ping } = session;
    // Behind an upload a ping only waits; the upload itself gets answers.
    if (dc.readyState === 'open' && !dc.bufferedAmount) ping();
    if (silentMs >= QUIET_MS) renew('silent');
  }, PING_MS);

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
    const alive = session.pc.connectionState === 'connected' && await session.probe?.(1500);
    diag.log('resume-check', alive ? 'ok' : 'info', { ms: Math.round(away), value: alive ? 'still connected' : 'reconnecting' });
    if (!alive && live === session) {
      const mac = session.mac;
      disconnected();
      clearTimeout(auto?.timer);
      auto = { mac, attempt: 0, timer: 0 };
      start(mac, { auto: true });
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  const onNetwork = () => {
    if (live !== session) return;
    setTimeout(() => {
      if (live === session && session.pc.connectionState !== 'connected') lost('network change');
    }, 1500);
  };
  window.addEventListener('online', onNetwork);
  navigator.connection?.addEventListener?.('change', onNetwork);
  session.unwatch = () => {
    clearTimeout(graceTimer);
    clearTimeout(limitTimer);
    clearInterval(look);
    spare?.abort(new Error('not needed any more'));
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
function loadViewer(signal, address = '/', timeoutMs = 25_000) {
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
    signal?.addEventListener('abort', () => {
      settled = true;
      clearTimeout(timer);
      frame.removeEventListener('load', onLoad);
      reject(signal.reason);
    }, { once: true });
    // Laid out at full size so the page measures the real screen, but not
    // shown or touchable until it has loaded.
    frame.style.visibility = 'hidden';
    frame.style.display = 'block';
    showInFrame(address);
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
 * own video connection after it loads. Logged with the connection time, so
 * the details show which part of a slow start was slow. The path (same
 * network or not, and its delay) shows over the picture for a moment.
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
    showPath(info);
  }, 250);
}

function revealViewer() {
  const frame = $('viewer');
  $('home').style.display = 'none';
  frame.style.visibility = 'visible';
  frame.classList.add('shown');
}

function resetViewer() {
  const frame = $('viewer');
  hidePath();
  frame.classList.remove('shown');
  frame.style.display = 'none';
  frame.style.visibility = 'hidden';
  showInFrame('about:blank');
  $('home').style.display = '';
}

/** Closes the link and brings this page's own screen back. */
function disconnected() {
  if (!live) return;
  live.unwatch?.();
  live.stopBridge();
  live.pc.close();
  live = null;
  resetViewer();
}

// The viewer's Disconnect button: it has already told the Mac; close the
// direct link and go back to the list of Macs.
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== $('viewer').contentWindow) return;
  if (event.data?.type === 'tr-disconnecting' && live) {
    live.leaving = true;
    // Nothing left to tell the Mac through.
    if (live.gone) left(false);
  }
  if (event.data?.type === 'tr-disconnect') left(event.data.told !== false);
  if (event.data?.type === 'tr-switch-mac') void chooseMac();
});

/**
 * "Switch Mac" in the viewer: the other paired Macs, over the picture. The one
 * on show is left as with its Disconnect button, so it gets its screen back,
 * and the chosen one is connected right after.
 */
let switchTo = null;
async function chooseMac() {
  const session = live;
  if (!session) return;
  const macs = (await store.listMacs().catch(() => [])).filter((m) => m.macId !== session.mac.macId);
  if (live !== session) return;
  macs.sort((a, b) => (b.lastConnected || 0) - (a.lastConnected || 0));
  const go = (mac) => {
    closeSheet();
    if (live !== session) return;
    switchTo = mac;
    // The viewer answers with tr-disconnect; one that doesn't isn't waited for.
    $('viewer').contentWindow.postMessage({ type: 'tr-leave' }, location.origin);
    setTimeout(() => {
      if (switchTo !== mac) return;
      if (live === session) left(false);
      else switchTo = null;
    }, LEAVE_MS);
  };
  openSheet(tr(`Connected to ${session.mac.name}`, `正在使用 ${session.mac.name}`),
    ...macs.map((mac) => menuItem(tr(`Switch to ${mac.name}`, `切换到 ${mac.name}`), () => go(mac))),
    // An app on the home screen has no tabs.
    ...(standalone() ? [] : [menuItem(tr('Open another one in a new tab', '在新标签页打开另一台'), () => { closeSheet(); window.open('/_tr/', '_blank', 'noopener'); })]),
    menuItem(tr('Cancel', '取消'), closeSheet));
}

/** After the viewer's Disconnect: the list again, and whether the Mac knows. */
function left(told) {
  stopAuto();
  disconnected();
  const next = switchTo;
  switchTo = null;
  if (next) { openMac(next); return; }
  render(told
    ? tr('Disconnected. The Mac has its screen back.', '已断开，Mac 的屏幕已恢复。')
    : tr('Disconnected. The Mac couldn\'t be told, so its screen comes back by itself in a moment.', '已断开。没能通知到 Mac，它的屏幕稍后会自己恢复。'));
}

/** How this phone is named in the Mac's list: the model where the browser tells it. */
async function phoneName() {
  let model = '';
  try { model = (await navigator.userAgentData?.getHighEntropyValues?.(['model']))?.model || ''; } catch {}
  const ua = navigator.userAgent || '';
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Android/.test(ua) ? 'Android' : navigator.userAgentData?.platform || navigator.platform || 'Phone';
  return `${model || kind} (${new Date().toLocaleDateString()})`;
}

async function runPairing(link) {
  if (pairing || starting || live) return;
  pairing = true;
  stopAuto();
  freshDiag();
  const name = link.n || 'Mac';
  const progress = (text, step) => show({
    face: 'waking',
    lit: step / 4,
    title: step === 3 ? tr('Click Allow on the Mac', '请在 Mac 上点「允许」') : tr(`Pairing with ${name}`, `正在和 ${name} 配对`),
    text,
  });
  progress(tr('Looking for your Mac…', '正在找你的 Mac…'), 1);
  try {
    const mac = await pair(link, await phoneName(), { log: (step, st, detail) => diag.log(step, st, detail), onPhase: progress });
    pairing = false;
    keepStorage();
    show({
      face: 'awake',
      lit: 1,
      title: tr(`${mac.name} is paired`, `已和 ${mac.name} 配对`),
      text: tr('This device can reach it from anywhere now.', '以后这台设备在哪里都能连上它。'),
      primary: { label: tr('Connect', '连接'), run: () => start(mac) },
    });
  } catch (error) {
    pairing = false;
    const expired = link.e && Date.now() / 1000 > link.e;
    showFailure({ name }, error.message || String(error), {
      title: tr(`Couldn't pair with ${name}`, `没能和 ${name} 配对`),
      again: expired ? { label: tr('How to pair', '查看配对步骤'), run: showGuide } : { label: tr('Try again', '重试'), run: () => runPairing(link) },
    });
  }
}

async function main() {
  document.documentElement.lang = tr('en', 'zh-Hans');
  $('more').setAttribute('aria-label', tr('More', '更多'));
  $('back').setAttribute('aria-label', tr('Back', '返回'));
  $('diagTitle').textContent = tr('Connection details', '连接详情');
  $('copyDiag').textContent = tr('Copy', '复制');
  $('diagLink').textContent = tr('Full check', '完整检查');
  $('closeDiag').textContent = tr('Close', '关闭');
  $('more').onclick = showMore;
  $('closeDiag').onclick = () => $('diag').close();
  $('copyDiag').onclick = async () => {
    const ok = await copyText(diag.text());
    $('copyDiag').textContent = ok ? tr('Copied', '已复制') : tr('Copy failed', '复制失败');
    setTimeout(() => { $('copyDiag').textContent = tr('Copy', '复制'); }, 2000);
  };
  closeOnOutsideTap($('sheet'));
  closeOnOutsideTap($('diag'));
  if (!window.isSecureContext) {
    show({ face: 'stuck', title: tr('This page needs HTTPS', '这个页面需要 HTTPS'), text: tr('Open it with an address that starts with https://.', '请用 https:// 开头的地址打开。') });
    return;
  }
  registerWorker();
  setupInstall();
  const link = readPairingLink();
  if (link) {
    // The pairing secret stays in memory only; drop it from the address bar.
    history.replaceState(null, '', '/_tr/');
    await openLink(link);
    return;
  }
  await render();
}

main();

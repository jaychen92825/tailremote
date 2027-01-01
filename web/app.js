import { api, readStorage, writeStorage } from './api.js';
import { inPip, pipSupported, togglePip } from './pip.js';
import { setAudioOffer } from './codec.js';
import { bumpDisplayModeVersion, resolveOfferMaxSize, sameOfferMaxSize, viewerIsFullscreen, viewerMatchTarget } from './display-mode.js';
import { createScreenFit } from './screen-fit.js';
import { installMouseLens } from './mouse-lens.js';
import { nearlySameFit, readFitPrefs, TEXT_SIZES, touchFitArea, touchFitTarget } from './touch-fit.js';
import { installDisplaySwitcher } from './display-switcher.js';
import { initLanguage, onLanguageChange, t } from './i18n.js';
import { createPressGate } from './link-watch.js';
import { createZoom, createDesktopView } from './zoom.js';
import { installInput } from './input.js';
import { installTransfer } from './transfer.js';
import { installMobileUI } from './mobile-ui.js';
import { installComputerMore } from './more-menu.js';
import { installPanels } from './panels.js';
import { $, initOverlay } from './overlay.js';
import { initSession } from './session.js';
import { createPictureSleep, createSleepNote } from './picture-sleep.js';
import { createWakeLock } from './wake-lock.js';
import { installDiskUnlock } from './disk-unlock.js';
import { installUnlock } from './unlock.js';
import { installPwaViewport } from './pwa-viewport.js';
import { createControl } from './control.js';
import { createRemoteMic } from './mic.js';
import { BACK_AGAIN_MS, createBackGuard, needsBackGuard } from './back-guard.js';

// Resizing the Mac's display takes a second or two; past this the page goes on
// with the size it has.
const MODE_TIMEOUT_MS = 10_000;

function measureViewerHz() {
  return new Promise((resolve) => {
    let done = false;
    let rafId = 0;
    const finish = (hz) => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      if (rafId) cancelAnimationFrame(rafId);
      resolve(hz);
    };
    const fallback = setTimeout(() => finish(60), 400);
    const deltas = [];
    let last = null;
    let skipped = 0;
    const step = (now) => {
      rafId = 0;
      if (done) return;
      if (last !== null) {
        const dt = now - last;
        if (dt > 0) {
          if (skipped < 2) skipped++;
          else deltas.push(dt);
        }
      }
      last = now;
      if (deltas.length < 14) {
        rafId = requestAnimationFrame(step);
        return;
      }
      deltas.sort((a, b) => a - b);
      const median = deltas[Math.floor(deltas.length / 2)];
      const hz = median > 0 ? 1000 / median : 60;
      finish(hz >= 110 ? 120 : hz >= 82 ? 90 : 60);
    };
    rafId = requestAnimationFrame(step);
  });
}

const DEFAULTS = {
  dataSaver: false,
  audio: true,
  touch: 'mouse',
  view: 'fit',
  hud: false,
  hudDetail: false,
};

startViewer();

function startViewer() {
  initLanguage();
  const codecQuery = new URLSearchParams(location.search).get('codec')?.toLowerCase();
  const debugCodec = codecQuery === 'h264' ? 'H264' : codecQuery === 'h265' ? 'H265' : 'auto';
  document.body.classList.add('view-mode');
  const video = $('screen');
  const touchViewer =
    matchMedia('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && matchMedia('(max-width: 1024px)').matches && !matchMedia('(pointer: fine)').matches);
  const phoneViewer = touchViewer && Math.min(screen.width, screen.height) < 600;
  document.body.classList.toggle('touch-mode', touchViewer);
  $('viewer').hidden = false;
  $('viewer').classList.remove('booting');
  const stage = $('stage');
  const toolbar = $('toolbar');
  const panel = $('panel');
  let host, display, prefs, input, panels, transfer, displaySwitcher, session, overlay;
  let unlockUi = null;
  let computerMore = null; // More on a computer
  let pictureSleep = null;
  let control = null; // who operates, of several devices
  let screenFit = null; // the virtual display in full screen, on a computer
  let hideTimer;
  let viewerHz = 60;
  let probeInFlight = false;
  let reprobeQueued = false;
  let selectionGeneration = 0;

  const getHost = () => host;
  const getDisplay = () => display;
  const syncCursorBaked = () => {
    stage.classList.toggle('cursor-baked', !touchViewer && Boolean(display?.cursorBaked));
  };
  const setDisplay = (next) => {
    display = next;
    syncCursorBaked();
    displaySwitcher?.refresh();
  };
  const getPrefs = () => prefs;
  let swapCtrlCmd = readStorage('localStorage', 'tailremote.swapCtrlCmd') === '1';
  const getSwapCtrlCmd = () => swapCtrlCmd;
  const setSwapCtrlCmd = (enabled) => {
    swapCtrlCmd = Boolean(enabled);
    writeStorage('localStorage', 'tailremote.swapCtrlCmd', swapCtrlCmd ? '1' : '0');
    input?.releaseAll?.();
  };
  const getCurrent = () => session?.current;
  // Phones and tablets: keep the screen on while a session is connected.
  if (touchViewer) createWakeLock(() => getCurrent()?.pc?.connectionState === 'connected').start();
  const beginSelection = () => ++selectionGeneration;
  const getSelectionGeneration = () => selectionGeneration;
  const isSelectionCurrent = (generation) => generation === selectionGeneration;

  function hostRefreshTier() {
    const rawHost = Number(display?.refreshRate) || 60;
    return rawHost >= 110 ? 120 : rawHost >= 82 ? 90 : 60;
  }
  function streamMode(p = prefs) {
    const dataSaver = Boolean(p?.dataSaver);
    return {
      fps: dataSaver ? 30 : Math.min(hostRefreshTier(), viewerHz),
      ...(host?.supportsQualityMode ? { dataSaver } : { updateBitrate: true, maxBitrateMbps: dataSaver ? 3 : null }),
    };
  }

  let streamQueue = Promise.resolve();

  function enqueueStreamUpdate(cur, run) {
    const next = streamQueue.then(async () => {
      if (getCurrent() !== cur) return;
      await run();
    });
    streamQueue = next.catch(() => {});
    return streamQueue;
  }

  function applyViewerFps() {
    const cur = getCurrent();
    if (!cur?.id || !prefs || cur.switching) return;
    const mode = streamMode(prefs);
    if (cur.fps === mode.fps || cur.pendingFps === mode.fps) return;
    const targetFps = mode.fps;
    cur.pendingFps = targetFps;
    enqueueStreamUpdate(cur, async () => {
      let sentFps = targetFps;
      try {
        if (!cur.id || !prefs || cur.switching) return;
        const latest = streamMode(prefs);
        if (cur.fps === latest.fps) return;
        sentFps = latest.fps;
        cur.pendingFps = sentFps;
        await api('/api/sessions/' + encodeURIComponent(cur.id) + '/stream', 'POST', {
          ...latest,
        });
        if (getCurrent() === cur && prefs && streamMode(prefs).fps === sentFps) cur.fps = sentFps;
      } catch {} finally {
        if (cur.pendingFps === sentFps || cur.pendingFps === targetFps) cur.pendingFps = null;
      }
    });
  }

  // Measuring takes up to 0.4 s and the answer hardly ever changes for a
  // device: start with last time's, and measure again beside the connection.
  const HZ_KEY = 'tailremote.viewerHz';
  const knownHz = Number(readStorage('localStorage', HZ_KEY));
  if ([60, 90, 120].includes(knownHz)) viewerHz = knownHz;

  function canReprobeViewerHz() {
    return (
      document.visibilityState === 'visible' &&
      Boolean(display && prefs) &&
      !prefs.dataSaver &&
      viewerHz < hostRefreshTier()
    );
  }

  // The first reading may also be lower than last time's (another screen);
  // later ones only correct a reading that came out too low.
  function applyMeasuredHz(hz, startup) {
    if (startup ? hz === viewerHz : hz <= viewerHz) {
      if (startup) writeStorage('localStorage', HZ_KEY, String(hz));
      return;
    }
    writeStorage('localStorage', HZ_KEY, String(hz));
    viewerHz = hz;
    if (!display || !prefs) return;
    const prevFps = prefs.fps;
    const nextFps = streamMode(prefs).fps;
    prefs.fps = nextFps;
    refreshBadges();
    if (nextFps !== prevFps) {
      save();
      applyViewerFps();
    }
  }

  function probeViewerHz(startup = false) {
    if (!startup && !canReprobeViewerHz()) return;
    if (probeInFlight) {
      if (!startup) reprobeQueued = true;
      return;
    }
    probeInFlight = true;
    measureViewerHz()
      .then((hz) => applyMeasuredHz(hz, startup))
      .finally(() => {
        probeInFlight = false;
        if (reprobeQueued) {
          reprobeQueued = false;
          probeViewerHz();
        }
      });
  }

  function syncViewerRefresh() {
    applyViewerFps();
    probeViewerHz();
  }

  probeViewerHz(true);

  const prefKey = () => 'tailremote.display.' + display.id;
  function save() {
    if (!display || !prefs) return;
    writeStorage('localStorage', prefKey(), JSON.stringify(Object.fromEntries(Object.entries(prefs).filter(([key]) => key !== 'codec'))));
  }
  const setLabel = (id, text) => {
    const el = $(id);
    const label = el.querySelector('.btnLabel');
    if (label) label.textContent = text;
    else el.textContent = text;
  };

  function refreshBadges() {
    unlockUi ??= installUnlock({
      button: $('unlockButton'),
      overlay: $('unlockOverlay'),
      getHost: () => host,
      isConnected: () => getCurrent()?.pc?.connectionState === 'connected',
      showToast: (msg, ms) => transfer?.showToast(msg, ms),
    });
    unlockUi.refresh();
    computerMore?.refresh();
    if (!display || !prefs) return;
    const isWin = host?.platform === 'windows';
    const target = viewerMatchTarget(host?.platform, {
      virtual: Boolean(display.isVirtual) && (isWin || prefs.view === 'window'), area: fillArea(display, prefs.view),
    });
    const curW = isWin ? (display.pixelWidth || display.width) : display.width;
    const curH = isWin ? (display.pixelHeight || display.height) : display.height;
    const mismatch = !phoneViewer && (curW !== target.width || curH !== target.height);
    $('displayMismatchDot').hidden = !mismatch;
    setLabel('qualityButton', t('toolbar.stream'));
    $('qualityMode').textContent = prefs.dataSaver ? t('panel.dataSaver') : t('panel.auto');
    $('qualityButton').title = t('toolbar.streamTitle');
  }

  function restoreStageFocus(expectedEl) {
    if (panel.open || !$('connection').hidden) return;
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (expectedEl && (active === expectedEl || expectedEl.contains?.(active)))
    ) {
      stage.focus({ preventScroll: true });
    }
  }

  function refreshSound() {
    if (!prefs) return;
    const active = prefs.audio && !video.muted;
    setLabel('sound', t('toolbar.sound'));
    $('sound').setAttribute('aria-pressed', String(active));
    $('sound').title = active ? t('toolbar.mute') : t('toolbar.unmute');
  }

  $('sound').onclick = async () => {
    const activeSession = getCurrent();
    if (!prefs || !activeSession?.id) return;
    const enable = !(prefs.audio && !video.muted);
    prefs.audio = enable;
    save();
    video.muted = !enable;
    refreshSound();
    if (!enable) {
      restoreStageFocus($('sound'));
      return;
    }
    const sound = $('sound');
    sound.title = t('toolbar.sound');
    const playing = video.play().then(() => null, (error) => error);
    try {
      if (!activeSession.audio) {
        sound.disabled = true;
        activeSession.pc.addTransceiver('audio', { direction: 'recvonly' });
        await setAudioOffer(activeSession.pc);
        const answer = await api('/api/sessions/' + encodeURIComponent(activeSession.id) + '/audio', 'POST', {
          sdp: activeSession.pc.localDescription.sdp,
        });
        if (getCurrent() !== activeSession) return;
        await activeSession.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
        activeSession.audio = true;
      }
      const playbackError = await playing;
      if (playbackError) throw playbackError;
    } catch (error) {
      if (getCurrent() !== activeSession) return;
      video.muted = true;
      prefs.audio = false;
      save();
      refreshSound();
      sound.title = t('toolbar.unmute');
    } finally {
      if (getCurrent() === activeSession) sound.disabled = false;
      restoreStageFocus(sound);
    }
  };

  // Hide the toolbar fullscreen toggle in macOS standalone --app= windows; keep it on Windows.
  const isMacClient = /Mac/i.test(navigator.platform || navigator.userAgent) && !/iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isMacStandalone = () =>
    isMacClient &&
    window.matchMedia('(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)').matches;
  const isOsFullscreen = () =>
    !document.fullscreenElement &&
    (window.matchMedia('(display-mode: fullscreen)').matches ||
      (window.innerWidth >= screen.width - 2 && window.innerHeight >= screen.availHeight - 2));
  // In full screen the picture has all of it: a pinned toolbar goes too, unless
  // it is pinned again there. Near the top edge its handle shows.
  let toolbarPinned = false;
  let pinnedInFull = false;
  $('viewer').addEventListener('pointermove', (e) => {
    $('revealBar').classList.toggle('near', e.clientY < 72);
  }, { passive: true, capture: true });
  const syncFullscreenButton = () => {
    const active = Boolean(document.fullscreenElement);
    // Phones and tablets never showed it (the bottom bar's button style made
    // it show again on 2.4.42+); the page there runs full screen as an app.
    const hideFull = touchViewer || !document.fullscreenEnabled || isMacStandalone() || (!active && isOsFullscreen());
    setLabel('full', active ? t('toolbar.exitFullscreen') : t('toolbar.fullscreen'));
    $('full').dataset.fullscreen = String(active);
    $('full').hidden = hideFull;
    $('viewer').classList.toggle('full', active);
    const prev = $('full').previousElementSibling;
    if (prev?.classList.contains('divider')) prev.hidden = hideFull;
  };
  document.addEventListener('fullscreenchange', () => {
    const active = Boolean(document.fullscreenElement);
    syncFullscreenButton();
    pinnedInFull = false;
    refreshPin();
    screenFit?.schedule();
    refreshBadges();
    if (active) navigator.keyboard?.lock?.()?.catch?.(() => {});
    else {
      navigator.keyboard?.unlock?.();
      input?.releaseAll?.();
    }
  });
  const onViewportChange = () => {
    syncFullscreenButton();
    refreshBadges();
    scheduleTouchFit();
    screenFit?.schedule();
  };
  window.addEventListener('resize', onViewportChange);
  screen?.orientation?.addEventListener?.('change', onViewportChange);
  syncFullscreenButton();
  $('full').onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (!isMacStandalone() && !isOsFullscreen()) {
      try {
        await $('viewer').requestFullscreen();
      } catch {
        // Some browsers offer full screen and then refuse it.
        // What is left is the window: the Mac's display can fill that.
        const canFill = display?.isVirtual && prefs?.view !== 'window' && !control?.watching;
        transfer?.showToast(t('full.refused'), {
          autoHideMs: 12000,
          ...(canFill && { actionLabel: t('panel.fillWindow'), onAction: () => { transfer.hideToast?.(); setView('window'); } }),
        });
      }
    }
    stage.focus({ preventScroll: true });
  };

  let hasPlayedFirstFrame = false;
  let initialHideUntil = 0;
  // Touch screens keep the toolbar in the bottom bar: no pin button there.
  if (touchViewer) $('pinBarButton').hidden = true;
  let pinnedForGood = readStorage('localStorage', 'tailremote.pinBar') === '1';
  function refreshPin() {
    toolbarPinned = document.fullscreenElement ? pinnedInFull : pinnedForGood;
    const btn = $('pinBarButton');
    btn.setAttribute('aria-pressed', String(toolbarPinned));
    btn.title = toolbarPinned ? t('toolbar.unpinTitle') : t('toolbar.pinTitle');
    if (toolbarPinned) {
      clearTimeout(hideTimer);
      toolbar.classList.remove('collapsed');
      $('revealBar').classList.remove('visible');
    } else {
      scheduleHide();
    }
  }
  $('pinBarButton').onclick = () => {
    if (document.fullscreenElement) pinnedInFull = !pinnedInFull;
    else {
      pinnedForGood = !pinnedForGood;
      writeStorage('localStorage', 'tailremote.pinBar', pinnedForGood ? '1' : '0');
    }
    refreshPin();
    restoreStageFocus($('pinBarButton'));
  };
  function reveal(delay = 2400) {
    toolbar.classList.remove('collapsed');
    $('revealBar').classList.remove('visible');
    scheduleHide(delay);
  }
  function canCollapse() {
    return hasPlayedFirstFrame && !toolbarPinned && !panel.open && $('connection').hidden &&
      !$('viewer').classList.contains('bar-dragging');
  }
  function collapse() {
    clearTimeout(hideTimer);
    if (!canCollapse()) return;
    toolbar.classList.add('collapsed');
    $('revealBar').classList.add('visible');
  }
  function scheduleHide(delay = 2400) {
    clearTimeout(hideTimer);
    if (!canCollapse()) return;
    const baseMs = typeof delay === 'number' ? delay : 2400;
    const waitMs = Math.max(baseMs, initialHideUntil - performance.now());
    hideTimer = setTimeout(() => {
      if (toolbarPinned || toolbar.matches(':focus-within') || panel.open) return;
      if ($('moreMenu') && !$('moreMenu').hidden) return scheduleHide(delay);
      collapse();
    }, waitMs);
  }
  refreshPin();

  let displayGoneAt = -Infinity;
  // The page couldn't reach the Mac at all (opened before Wi-Fi or Tailscale
  // was up): try again when the network or the page comes back, and now and
  // then by itself while it is looked at.
  const LOAD_RETRY_MS = [4000, 8000, 15000, 30000];
  let loadRetry = null; // { tries, timer, visit }
  function retryLoadLater(visit) {
    const tries = loadRetry?.tries ?? 0;
    clearTimeout(loadRetry?.timer);
    loadRetry = { tries: tries + 1, timer: 0, visit };
    if (tries < 12) loadRetry.timer = setTimeout(retryLoad, LOAD_RETRY_MS[Math.min(tries, LOAD_RETRY_MS.length - 1)]);
  }
  function retryLoad() {
    if (!loadRetry || document.visibilityState !== 'visible') return;
    if ($('connection').hidden || getCurrent()) { loadRetry = null; return; }
    clearTimeout(loadRetry.timer);
    void load({ again: true, visit: loadRetry.visit });
  }
  window.addEventListener('online', retryLoad);
  document.addEventListener('visibilitychange', retryLoad);

  function showNoDisplay(status) {
    const message = status.desktopSessionUnavailable
      ? t(status.runningAsRoot ? 'conn.desktopRoot' : 'conn.desktopUnavailable')
      : t('conn.noDisplay');
    overlay.showConnection(message, true);
    $('addVirtualButton').hidden = status.virtualDisplays === false;
    maybeAutoAddVirtual(status);
  }

  // visit: somebody opened the page or asked to connect, so a Mac that wants
  // this device allowed first may ask for it on its own screen.
  async function load({ again = false, visit = false } = {}) {
    if (!again) {
      clearTimeout(loadRetry?.timer);
      loadRetry = null;
    }
    const generation = beginSelection();
    panels?.closePanel();
    session.stopSession({ replace: true });
    display = null;
    syncCursorBaked();
    displaySwitcher?.refresh();
    prefs = null;
    session.setSuppressAutoReconnect(true);
    try {
      const status = await api('/api/status');
      if (!isSelectionCurrent(generation)) return;
      loadRetry = null;
      host = status;
      if (overlay.completedUpdateVersion && status.update?.current !== overlay.completedUpdateVersion) {
        overlay.clearCompletedUpdateVersion();
      }
      overlay.receiveHostUpdate(host.update);
      if (overlay.hostUpdating) return;
      if (host.sessionLocked) { overlay.showLocked(); return; }
      if (host.sameDevice) {
        overlay.showConnection(t('conn.sameDevice'), true);
        $('reconnect').hidden = true;
        return;
      }
      const routeID =
        location.pathname.split('/')[1] === 'display'
          ? decodeURIComponent(location.pathname.split('/')[2] || '')
          : null;
      const id = routeID ?? readStorage('localStorage', 'tailremote.lastDisplay');
      let next = host.displays.find((d) => d.id === id);
      const fellBackFromRoute = Boolean(routeID && !next);
      next ??= host.displays.find((d) => d.primary) || host.displays[0];
      if (!host.screenRecording && host.platform === 'macos')
        throw new Error(t('conn.needScreenPerm'));
      if (!next) {
        showNoDisplay(host);
        return;
      }
      if (fellBackFromRoute) {
        history.replaceState(history.state, '', '/display/' + encodeURIComponent(next.id) + location.search);
      }
      await selectDisplay(next, false, generation);
    } catch (error) {
      if (!isSelectionCurrent(generation)) return;
      if (error.status === 401 || error.authRequired) {
        loadRetry = null; // it answered; a retry would empty a half-typed code
        overlay.showAuth(visit);
        return;
      }
      const isPrereq = error.message === t('conn.needScreenPerm') || error.message === t('conn.displayGone');
      if (isPrereq) overlay.showConnection(error.message, true);
      else overlay.showConnection(t('conn.failed'), true, { context: 'Web Viewer status', error: error.detail || error.message || String(error) });
      // No answer, or a proxy's: a retry can help.
      if (!isPrereq && (!error.status || error.status >= 500)) retryLoadLater(visit);
    }
  }

  let diskUnlock = null;
  let loginNoted = false;
  /** The Mac waits for its password. A picture that comes later may already be
   *  the desktop's, with everything this page left out until then. */
  async function atLoginWindow() {
    if (!loginNoted) {
      loginNoted = true;
      transfer?.showToast(t('loginWindow.note'), 9000);
      return;
    }
    const status = await api('/api/status').catch(() => null);
    if (status && !status.loginWindow && host?.loginWindow) load();
  }

  // The room a virtual display is to fill, when that isn't the whole screen.
  function fillArea(shown, view) {
    return !touchViewer && shown?.isVirtual && view === 'window' ? touchFitArea() : null;
  }
  function savedView(id) {
    try { return JSON.parse(readStorage('localStorage', 'tailremote.display.' + id) || '{}')?.view; } catch { return ''; }
  }
  function setView(view) {
    if (!prefs) return;
    prefs.view = view;
    save();
    zoom.setViewMode(view);
    refreshBadges();
    screenFit?.schedule(0);
  }

  // A virtual display takes the size of this screen (on phones: applyTouchFit).
  async function matchViewerSize(shown) {
    if (!shown.isVirtual || phoneViewer) return shown;
    const isWin = host.platform === 'windows';
    const target = viewerMatchTarget(host.platform, { virtual: true, area: fillArea(shown, savedView(shown.id)) });
    const curW = isWin ? (shown.pixelWidth || shown.width) : shown.width;
    const curH = isWin ? (shown.pixelHeight || shown.height) : shown.height;
    const curHiDPI = !isWin && (shown.pixelWidth || shown.width) > shown.width;
    if (curW === target.width && curH === target.height && curHiDPI === target.hiDPI) return shown;
    try {
      return await api('/api/displays/' + encodeURIComponent(shown.id) + '/mode', 'POST', target, { timeoutMs: MODE_TIMEOUT_MS });
    } catch {
      // Keep current virtual mode if the host cannot apply this geometry.
      return shown;
    }
  }

  async function selectDisplay(next, push, generation = beginSelection(), matchViewer = true) {
    if (!isSelectionCurrent(generation)) return;
    if (matchViewer) next = await matchViewerSize(next);
    if (!isSelectionCurrent(generation)) return;
    if (display && display.id !== next.id) input?.releaseAll?.();
    const prevSession = getCurrent();
    const prevCodec = prefs?.codec;
    display = next;
    syncCursorBaked();
    let saved = {};
    try {
      const parsed = JSON.parse(readStorage('localStorage', prefKey()) || '{}');
      if (parsed && typeof parsed === 'object') saved = parsed;
    } catch {}
    prefs = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, saved[key] ?? value]));
    if (saved.dataSaver === undefined) {
      const oldBitrate = String(saved.maxBitrate ?? '');
      prefs.dataSaver = oldBitrate === '1' || oldBitrate === '6' || (typeof saved.fps === 'number' && saved.fps <= 30);
    } else {
      prefs.dataSaver = Boolean(prefs.dataSaver);
    }
    if (!['mouse', 'direct', 'touchscreen'].includes(prefs.touch)) prefs.touch = DEFAULTS.touch;
    prefs.codec = debugCodec;
    prefs.fps = streamMode(prefs).fps;
    const hostCodecs = Array.isArray(host.codecs) ? host.codecs : [];
    if (prefs.codec !== 'auto' && !hostCodecs.includes(prefs.codec)) prefs.codec = 'auto';
    save();
    writeStorage('localStorage', 'tailremote.lastDisplay', display.id);
    const path = '/display/' + encodeURIComponent(display.id);
    const url = path + location.search;
    // Going back to the display before is for computers; on a phone or tablet
    // back means leave (see back-guard.js), so no entry is added there.
    if (push && !touchViewer) history.pushState(null, '', url);
    else if (location.pathname !== path) history.replaceState(history.state, '', url);
    document.title =
      host.displays.length > 1
        ? host.name + ' · ' + display.name + ' · TailRemote'
        : host.name + ' · TailRemote';
    if (!touchViewer) zoom.setViewMode(prefs.view);
    setLabel('displayButton', display.name);
    // Which kind of screen: the icon shows it (virtual, the Mac's built-in
    // screen, or another monitor).
    $('displayButton').dataset.displayKind = display.isVirtual ? 'virtual' : (display.builtIn ? 'builtin' : 'external');
    $('displayButton').title = t('toolbar.displayTitle');
    displaySwitcher?.refresh();
    refreshBadges();
    refreshTouchMode();
    scheduleTouchFit(0);
    refreshSound();
    overlay.resetWeakNetworkDetector();
    overlay.refreshHud();
    const canSeamlessSwitch = () =>
      prevSession?.id &&
      getCurrent() === prevSession &&
      prevSession.pc?.connectionState === 'connected' &&
      !overlay.hostUpdating &&
      prevCodec === prefs.codec &&
      !session.hdrChanged() &&
      !(prefs.audio && !prevSession.audio) &&
      sameOfferMaxSize(prevSession.offerMaxSize, resolveOfferMaxSize(touchViewer, display, Boolean(prefs.dataSaver)));
    if (canSeamlessSwitch()) {
      try {
        while (prevSession.switching) {
          await prevSession.switching;
          if (!isSelectionCurrent(generation) || getCurrent() !== prevSession) return;
        }
        await streamQueue;
        if (!isSelectionCurrent(generation) || getCurrent() !== prevSession) return;
        if (canSeamlessSwitch()) {
          const mode = streamMode(prefs);
          const switchReq = api('/api/sessions/' + encodeURIComponent(prevSession.id) + '/display', 'POST', {
            displayId: display.id,
            ...mode,
            showCursor: false,
          });
          prevSession.switching = switchReq.catch(() => {});
          try {
            await switchReq;
          } finally {
            if (prevSession.switching) prevSession.switching = null;
          }
          if (!isSelectionCurrent(generation) || getCurrent() !== prevSession) return;
          prevSession.fps = mode.fps;
          applyViewerFps();
          overlay.refreshHud();
          session.claimTab(display.id);
          if (overlay.clearPlaybackResume?.() || prevSession.isPlaybackBlocked?.()) {
            overlay.showConnection(host?.name ? t('conn.connectingTo', { name: host.name }) : t('conn.connecting'), false);
            overlay.startSlowConnectDiag(prevSession);
          }
          prevSession.applyAudio?.();
          prevSession.sendRaw?.('request-keyframe');
          return;
        }
      } catch {
        if (!isSelectionCurrent(generation)) return;
      }
    }
    session.stopSession({ replace: true });
    // Touch mode on the virtual display: size it for this screen before the
    // stream starts. Started in parallel, a size change after connecting
    // meant a second connection and every window on the Mac laid out twice.
    if (touchViewer && display?.isVirtual && touchFitBody()) {
      clearTimeout(touchFitTimer);
      // The picture is gone from here on: say what is going on.
      overlay.showConnection(t('conn.connectingTo', { name: host.name }));
      await applyTouchFit({ reconnect: false }).catch(() => {});
      if (!isSelectionCurrent(generation)) return;
    }
    await session.connect();
  }

  function createDisplayConfigHandler(activeSession) {
    return async () => {
      if (getCurrent() !== activeSession) return;
      const gen = selectionGeneration;
      try {
        const status = await api('/api/status');
        if (getCurrent() !== activeSession || !isSelectionCurrent(gen)) return;
        host = status;
        const next = display ? status.displays.find((d) => d.id === display.id) : null;
        if (next) {
          await selectDisplay(next, false, beginSelection(), false);
        } else {
          const fallback = status.displays.find((d) => d.primary) || status.displays[0];
          if (fallback) {
            history.replaceState(history.state, '', '/display/' + encodeURIComponent(fallback.id) + location.search);
            await selectDisplay(fallback, false, beginSelection(), false);
          } else {
            panels?.closePanel();
            session.stopSession();
            display = null;
            syncCursorBaked();
            displaySwitcher?.refresh();
            prefs = null;
            session.setSuppressAutoReconnect(true);
            showNoDisplay(status);
          }
        }
      } catch (err) {
        if (getCurrent() === activeSession && isSelectionCurrent(gen)) {
          overlay.showConnection(t('conn.failed'), true, { context: 'Display refresh', error: err.detail || err.message || String(err) });
        }
      }
    };
  }

  session = initSession({
    getOfferFps: hostRefreshTier,
    touchViewer,
    getHost,
    getDisplay,
    getPrefs,
    refreshSound,
    scheduleHide,
    onFirstFrame: () => {
      // A new connection: tell the Mac again to fill the front window on the
      // virtual display. Disconnect, the hold running out or the Mac's
      // keyboard turn that off on the Mac, while this page still thought it
      // was on, so after a reconnect apps were no longer filled.
      autoFitSent = null;
      syncAutoFit();
      if (!hasPlayedFirstFrame) {
        hasPlayedFirstFrame = true;
        introduceGestures();
        initialHideUntil = performance.now() + 2800;
        reveal(2800);
      } else {
        scheduleHide();
      }
      screenFit?.schedule();
      if (host?.loginWindow) atLoginWindow();
      else {
        diskUnlock ??= installDiskUnlock({
          button: $('diskButton'),
          viewer: $('viewer'),
          getHost,
          restoreFocus: () => restoreStageFocus(),
        });
        diskUnlock.connected();
      }
    },
    onVideoPlaying: syncViewerRefresh,
    onDisplayChange: createDisplayConfigHandler,
    onSessionReady: applyViewerFps,
    onDisplayGone: () => {
      if (performance.now() - displayGoneAt < 10_000) return false;
      displayGoneAt = performance.now();
      void load().then(() => {
        if (display && getCurrent()) transfer?.showToast(t('conn.displayGoneNow', { name: display.name }), 6000);
      });
      return true;
    },
    getInput: () => input,
    getTransfer: () => transfer,
    getControl: () => control,
    getOverlay: () => overlay,
    isPictureAsleep: () => pictureSleep?.state === 'asleep',
  });
  const sleepNote = createSleepNote({ parent: $('viewer'), before: $('connection'), touchViewer });
  pictureSleep = createPictureSleep({
    getSession: getCurrent,
    video,
    supported: () => host?.pictureSleep === true,
    hasPicture: () => $('connection').hidden && video.videoWidth > 0,
    audible: () => Boolean(prefs?.audio && !video.muted),
    // Keys meant for the Mac, not for a panel or button of this page.
    isPicture: (target) => target === document.body || target === document.documentElement ||
      target === $('softKeyboard') || stage.contains(target),
    readFrames: async (cur) => (await session.readInboundVideoDiag(cur.pc))?.framesDecoded ?? null,
    watchPicture: session.watchPicture,
    beforeSleep: () => input?.releaseAll?.(),
    onChange: sleepNote.show,
  });
  overlay = initOverlay({
    getHost,
    getPrefs,
    getPanels: () => panels,
    getTransfer: () => transfer,
    session,
    reveal,
    load,
  });

  $('revealBar').onclick = (e) => {
    reveal();
    if (e?.detail > 0) restoreStageFocus($('revealBar'));
  };
  $('switchDirection').onclick = () => session.connect(true);
  $('keepDirection').onclick = () => overlay.showConnection(t('conn.kept'), true);
  $('reconnect').onclick = () => {
    document.body.classList.remove('disconnected');
    load({ visit: true });
  };
  $('switchMacHere').onclick = () => $('switchMacButton').click();
  $('dataSaverButton').onclick = () => {
    if (overlay.hostUpdating || !display || !prefs) return;
    session.resetStartupRecovery();
    prefs.dataSaver = true;
    prefs.fps = streamMode(prefs).fps;
    save();
    refreshBadges();
    session.connect();
  };
  $('fallbackH264Button').onclick = () => {
    if (overlay.hostUpdating || !display || !prefs) return;
    session.resetStartupRecovery();
    session.resetHevcAutoFallback();
    prefs.codec = 'H264';
    save();
    refreshBadges();
    session.connect();
  };
  // A MacBook with its lid closed has no screen to show (the host leaves the
  // dark built-in panel out of its list), so add the virtual display right
  // away instead of waiting for a tap. Once per page, so a failure isn't retried
  // in a loop; the button stays for another try.
  let autoVirtualTried = false;
  function maybeAutoAddVirtual(status) {
    if (autoVirtualTried || !status?.lidClosed || status.virtualDisplays === false) return;
    autoVirtualTried = true;
    setTimeout(() => {
      const button = $('addVirtualButton');
      if (!button.hidden && !button.disabled) button.onclick();
    }, 0);
  }
  $('addVirtualButton').onclick = async () => {
    const button = $('addVirtualButton');
    button.disabled = true;
    const generation = beginSelection();
    try {
      const created = await api('/api/displays', 'POST', touchFitBody() || viewerMatchTarget(host?.platform, { virtual: true }));
      await selectDisplay(created, true, generation);
    } catch (error) {
      if (!isSelectionCurrent(generation)) return;
      if (error.code === 'vdd-not-installed') overlay.showConnection(error.message, true);
      else overlay.showConnection(t('conn.failed'), true, { context: 'Add virtual display', error: error.detail || error.message || String(error) });
      button.hidden = false;
    } finally {
      button.disabled = false;
    }
  };
  // Remote microphone (in the More menu).
  const remoteMic = createRemoteMic({
    getSession: getCurrent,
    showToast: (msg, ms) => transfer?.showToast(msg, ms),
    onChange: (on) => {
      $('micButton')?.setAttribute('aria-pressed', String(on));
      // The microphone's own button is inside the More menu.
      $('moreButton')?.classList.toggle('mic-live', on);
    },
  });
  // Several devices on one Mac: only one of them operates it.
  control = createControl({
    parent: $('viewer'),
    before: $('connection'),
    giveButton: $('giveControlButton'),
    getSession: getCurrent,
    showToast: (msg, ms) => transfer?.showToast(msg, ms),
    restoreFocus: () => restoreStageFocus(),
    onChange: (watching) => {
      input?.releaseAll?.();
      panels?.closePanel();
      computerMore?.refresh();
      if (watching) {
        remoteMic.stop();
        if (document.activeElement === $('softKeyboard')) $('softKeyboard').blur();
      } else void operateAgain();
    },
  });
  onLanguageChange(control.refresh);
  if ($('micButton')) $('micButton').onclick = () => remoteMic.toggle();
  window.addEventListener('pagehide', () => remoteMic.stop());
  // Toolbar upload: pick files on this device and send them to the Mac.
  // Mini window (system picture-in-picture), where the browser has it.
  const pipButton = $('pipButton');
  // While the picture is in the mini window, the page behind it shows only a
  // short note and a way back, not an empty black frame and the controls.
  let pipNotice = null;
  const syncPipPage = (on) => {
    document.body.classList.toggle('in-pip', on);
    if (on && !pipNotice) {
      pipNotice = document.createElement('div');
      pipNotice.id = 'pipNotice';
      const text = document.createElement('p');
      text.textContent = t('pip.playing');
      const back = document.createElement('button');
      back.type = 'button';
      back.textContent = t('pip.back');
      back.onclick = async () => {
        try { if (inPip(video)) await togglePip(video); } catch {}
        syncPipButton();
      };
      pipNotice.append(text, back);
      $('viewer')?.append(pipNotice);
    }
    if (pipNotice) pipNotice.hidden = !on;
  };
  const syncPipButton = () => {
    pipButton.hidden = !pipSupported(video);
    const on = inPip(video);
    pipButton.setAttribute('aria-pressed', String(on));
    syncPipPage(on);
  };
  pipButton.onclick = async () => {
    try {
      await togglePip(video);
    } catch (err) {
      transfer?.showToast(t('toolbar.pipFailed'), 4000);
    }
    syncPipButton();
  };
  for (const name of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged', 'loadedmetadata']) {
    video.addEventListener(name, syncPipButton);
  }
  syncPipButton();
  // Mini window on its own when this page goes to the background, where the
  // browser allows it: Chrome on a computer (134 and later) asks the page
  // through this media session action, but only for audible media in the top
  // frame (the Tailscale page with sound on, not the remote page's frame).
  // Chrome on Android has no such automatic mini window yet, so phones keep
  // the button. Both calls are no-ops where unsupported.
  try { video.autoPictureInPicture = true; video.setAttribute('autopictureinpicture', ''); } catch {}
  try {
    navigator.mediaSession?.setActionHandler?.('enterpictureinpicture', async () => {
      if (!getCurrent() || inPip(video) || !pipSupported(video)) return;
      try { await togglePip(video); } catch {}
      syncPipButton();
    });
  } catch {}
  $('disconnectButton').onclick = () => {
    if (!session.canDisconnect()) return;
    remoteMic.stop();
    void session.disconnect();
  };
  // Only on the remote page, which knows the other paired Macs and shows them.
  $('switchMacButton').hidden = window.parent === window || !new URLSearchParams(location.search).has('more');
  $('switchMacButton').onclick = () => window.parent.postMessage({ type: 'tr-switch-mac' }, location.origin);
  $('uploadButton').onclick = () => {
    if (!getCurrent()) return;
    $('uploadInput').click();
  };
  $('uploadInput').onchange = () => {
    const files = $('uploadInput').files;
    transfer?.uploadFiles(files).catch((err) => transfer.showToast(err?.message || String(err), 5000));
    $('uploadInput').value = '';
  };
  toolbar.onpointerenter = () => clearTimeout(hideTimer);
  toolbar.onpointerleave = () => scheduleHide();
  toolbar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.open) {
      e.preventDefault();
      stage.focus({ preventScroll: true });
      collapse();
    }
  });
  stage.addEventListener('pointerdown', () => {
    if (!toolbar.classList.contains('collapsed') && !panel.open) collapse();
  });

  const zoom = touchViewer ? createZoom(stage, video) : createDesktopView(stage, video, $('desktopExtent'), () => (
    display && display.width > 0 ? display.pixelWidth / display.width : 1
  ));
  transfer = installTransfer({
    stage,
    zoom,
    getCurrent,
    getDisplay,
    getHostName: () => host?.name || 'host',
    restoreStageFocus,
  });
  const tempMouse = { on: false };
  const pressGate = createPressGate({
    isStalled: () => overlay?.isStalled() ?? false,
    onHeld: () => overlay?.nudgeStallNote(),
  });
  input = installInput({
    zoom,
    touchViewer,
    stage,
    touchCursor: $('touchCursor'),
    lens: touchViewer ? installMouseLens({ stage, video, zoom, touchCursor: $('touchCursor'), getDisplay }) : null,
    softKeyboard: $('softKeyboard'),
    // Temporary mouse mode (dragged out of the keyboard button) acts as mouse
    // mode for input only; the saved mode, and so the display fit, stay.
    mode: () => (tempMouse.on ? 'mouse' : prefs?.touch || DEFAULTS.touch),
    getHost,
    getDisplay,
    getSwapCtrlCmd,
    send: (data) => (pictureSleep.allow(data) && control.allow(data) && pressGate.allow(data) ? getCurrent()?.sendInput(data) ?? false : false),
    cancelPending: () => getCurrent()?.sendInput.cancelPending?.(),
    onBeforePaste: (...args) => (control.watching ? false : transfer.syncClipboardBeforePaste(...args)),
    onRemoteClipboardAction: transfer.noteRemoteClipboardAction,
  });
  panels = installPanels({
    panel,
    toolbar,
    zoom,
    touchViewer,
    input,
    getHost,
    setHost: (next) => {
      host = next;
      displaySwitcher?.refresh();
    },
    getDisplay,
    setDisplay,
    getPrefs,
    getSwapCtrlCmd,
    setSwapCtrlCmd,
    getCurrent,
    save,
    setView,
    streamMode,
    enqueueStreamUpdate,
    selectDisplay,
    beginSelection,
    getSelectionGeneration,
    isSelectionCurrent,
    connect: session.connect,
    hdrChanged: session.hdrChanged,
    onHdrChange: session.onHdrChange,
    load,
    refreshBadges,
    refreshHud: overlay.refreshHud,
    onDataSaverDisabled: syncViewerRefresh,
    subscribeRtcStats: overlay.subscribeRtcStats,
    copyQuality: overlay.copyQuality,
    getLatestRtcStats: overlay.getLatestRtcStats,
    getPerfSummary: () => overlay.getPerfSummary(),
    scheduleHide,
    clearHideTimer: () => clearTimeout(hideTimer),
    onHostUpdate: overlay.receiveHostUpdate,
    showToast: (msg, ms) => transfer.showToast(msg, ms),
    restoreStageFocus,
  });
  displaySwitcher = installDisplaySwitcher({
    toolbar,
    container: $('displaySwitcher'),
    items: $('displaySwitcherItems'),
    moreButton: $('displayMoreButton'),
    getHost,
    getDisplay,
    phoneViewer,
    onSelectDisplay: (nextDisplay) => selectDisplay(nextDisplay, true),
    onOpenPanel: (trigger) => panels.openDisplayPanel(trigger),
    onClosePanel: () => panels.closePanel(),
    restoreStageFocus,
    getMoreLabel: () => t('toolbar.displayTitle'),
  });
  if (!touchViewer) {
    computerMore = installComputerMore({
      input,
      getLink: overlay.getLink,
      getHost,
      isWatching: () => control.watching,
      openApps: panels.openApps,
      closePanel: panels.closePanel,
      restoreStageFocus,
      showToast: (msg, ms) => transfer?.showToast(msg, ms),
    });
    computerMore.refresh();
  }
  const { refreshTouchMode, introduceGestures } = installMobileUI({
    touchViewer,
    getLink: overlay.getLink,
    tempMouse,
    showToast: (msg, ms) => transfer?.showToast(msg, ms),
    openApps: (trigger, start) => panels.openApps(trigger, start),
    // More room for the app in front, one step at a time (the Mac goes back
    // to the normal width when another app comes to the front).
    widenApp: async () => {
      if (!display?.isVirtual) return;
      try {
        const done = await api('/api/windows/widen', 'POST', { display: display.id, fontSteps: phoneViewer ? 2 : 0 });
        transfer?.showToast(t(!done.wider ? 'widen.reset' : done.last ? 'widen.last' : 'widen.done', { app: done.app }), 4500);
      } catch (error) {
        transfer?.showToast(error.message, 4500);
      }
    },
    zoom,
    input,
    getHost,
    getPrefs,
    getDisplay: () => display,
    save,
    onTouchModeChange: () => scheduleTouchFit(0),
    closePanel: panels.closePanel,
    restoreStageFocus,
  });

  // Home Screen app on iOS: undo WebKit's shrunk viewport after an app switch.
  if (touchViewer) {
    installPwaViewport({
      element: $('viewer'),
      keyboardOpen: () => zoom.keyboardOpen,
      onFixed: () => scheduleTouchFit(0),
    });
  }

  // Touchscreen mode on a phone or tablet: keep the host's virtual display
  // shaped like the visible stage, so the stream fills the screen in both
  // orientations. Physical displays are left alone.
  let touchFitTimer = 0;
  let touchFitBusy = false;
  function touchFitBody() {
    if (!touchViewer || prefs?.touch !== 'touchscreen') return null;
    return touchFitTarget({
      area: touchFitArea(),
      kind: phoneViewer ? 'phone' : 'tablet',
      platform: host?.platform,
      dpr: window.devicePixelRatio,
      textScale: TEXT_SIZES[readFitPrefs().text] || 1,
    });
  }
  function scheduleTouchFit(delay = 400) {
    if (!touchViewer) return;
    clearTimeout(touchFitTimer);
    touchFitTimer = setTimeout(applyTouchFit, delay);
  }
  // Touch mode on the virtual display: ask the Mac to fill whatever window is
  // in front there, also ones never moved with the app manager, so a window
  // left wider than the screen (after switching from mouse mode) is fitted.
  // In mouse mode windows keep their size; only what is cut off is made to fit
  // (widenOnly).
  let autoFitSent = null;
  function syncAutoFit() {
    const lock = readFitPrefs().lock;
    const widenOnly = prefs?.touch !== 'touchscreen';
    const want = touchViewer && prefs && host?.platform === 'macos' && display?.isVirtual
      ? display.id + (lock ? ':lock' : '') + (widenOnly ? ':widen' : '') : '';
    if (want === autoFitSent) return;
    autoFitSent = want;
    api('/api/windows/autofit', 'POST', want
      ? { enabled: true, display: display.id, fontSteps: phoneViewer ? 2 : 0, lock, widenOnly }
      : { enabled: false }).catch(() => { autoFitSent = null; });
  }
  // Fixed size: once the virtual display is fitted, keep it until the
  // orientation or the text size changes. Toolbars sliding, the keyboard,
  // coming back from another app and app switches on the Mac leave it alone.
  let lockedFit = null; // { display, portrait, text }
  window.addEventListener('tailremote:fitprefs', () => {
    lockedFit = null;
    syncAutoFit();
    scheduleTouchFit(0);
  });
  // Right after the page comes back from another app, phones report passing
  // sizes for a moment (and iOS may still be fixing its viewport): don't
  // resize the Mac's display for those; fit once things have settled.
  let resumeUntil = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !touchViewer) return;
    resumeUntil = performance.now() + 1800;
    scheduleTouchFit(1900);
  });
  async function applyTouchFit({ reconnect = true } = {}) {
    syncAutoFit();
    if (touchFitBusy) return scheduleTouchFit();
    const wait = resumeUntil - performance.now();
    if (wait > 0) return scheduleTouchFit(wait + 50);
    if (!host || !display?.isVirtual) return;
    // The soft keyboard shrinks the stage; do not resize the host for it.
    // (The key bar is shown, or collapsed, whenever the keyboard is open.)
    if (zoom.keyboardOpen) return;
    const target = touchFitBody();
    if (!target) return;
    const fitPrefs = readFitPrefs();
    const portrait = target.height >= target.width;
    if (nearlySameFit(display, target, host.platform)) {
      lockedFit ??= { display: display.id, portrait, text: fitPrefs.text };
      return;
    }
    if (fitPrefs.lock && lockedFit && lockedFit.display === display.id &&
        lockedFit.portrait === portrait && lockedFit.text === fitPrefs.text) return;
    touchFitBusy = true;
    const updated = await resizeDisplay(target, reconnect);
    if (updated) lockedFit = { display: updated.id, portrait, text: fitPrefs.text };
    touchFitBusy = false;
  }
  /** The display as it became; nothing if the Mac kept the mode it had. */
  async function resizeDisplay(target, reconnect = true) {
    const generation = selectionGeneration;
    try {
      bumpDisplayModeVersion();
      const updated = await api('/api/displays/' + encodeURIComponent(display.id) + '/mode', 'POST', target, { timeoutMs: MODE_TIMEOUT_MS });
      bumpDisplayModeVersion();
      if (!isSelectionCurrent(generation) || display?.id !== updated.id) return null;
      input?.releaseAll?.();
      if (host?.displays) {
        host = { ...host, displays: host.displays.map((d) => (d.id === updated.id ? updated : d)) };
      }
      setDisplay(updated);
      refreshBadges();
      const connState = getCurrent()?.pc?.connectionState;
      if (reconnect && (updated.reconnectRequired || ['failed', 'disconnected', 'closed'].includes(connState))) session.connect();
      return updated;
    } catch {
      return null; // It cannot apply this geometry.
    }
  }
  if (!touchViewer) {
    const inPixels = () => host?.platform === 'windows'; // a Mac is told points
    screenFit = createScreenFit({
      isFull: () => viewerIsFullscreen(),
      follows: () => prefs?.view === 'window',
      canResize: () => ['macos', 'windows'].includes(host?.platform) && !control.watching &&
        document.visibilityState === 'visible' && getCurrent()?.pc?.connectionState === 'connected',
      getDisplay: () => display,
      getArea: () => touchFitArea(),
      target: (hiDPI) => viewerMatchTarget(host.platform, { hiDPI, virtual: true, area: touchFitArea() }),
      current: (d) => (inPixels()
        ? { width: d.pixelWidth || d.width, height: d.pixelHeight || d.height, hiDPI: false }
        : { width: d.width, height: d.height, hiDPI: (d.pixelWidth || d.width) > d.width }),
      resize: resizeDisplay,
    });
  }

  // The device that operated before this one fitted the Mac to itself.
  async function operateAgain() {
    const activeSession = getCurrent();
    const generation = selectionGeneration;
    const still = () => getCurrent() === activeSession && isSelectionCurrent(generation) && !control.watching;
    try {
      const status = await api('/api/status');
      const shown = status.displays.find((d) => d.id === display?.id);
      if (!still() || !shown) return;
      host = status;
      setDisplay(shown);
      autoFitSent = lockedFit = null;
      screenFit?.forget();
      syncAutoFit();
      if (touchFitBody()) return scheduleTouchFit(0);
      const updated = await matchViewerSize(shown);
      if (!still() || updated === shown) return;
      bumpDisplayModeVersion();
      setDisplay(updated);
      refreshBadges();
      if (updated.reconnectRequired) session.connect();
    } catch {
      // It stays as the other one left it.
    }
  }

  const backGuard = needsBackGuard(touchViewer) ? createBackGuard({
    isActive: () => Boolean(getCurrent()),
    onFirstBack: () => {
      if (display) history.replaceState(null, '', '/display/' + encodeURIComponent(display.id) + location.search);
      transfer?.showToast(t('nav.backAgain'), BACK_AGAIN_MS);
    },
  }) : null;
  if (backGuard) document.addEventListener('pointerup', () => backGuard.arm(), { capture: true, passive: true });
  window.addEventListener('popstate', (event) => {
    if (backGuard?.onPopState(event)) return;
    load();
  });
  window.addEventListener('pagehide', () => {
    beginSelection();
    session.retireOnPageHide();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) load({ visit: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncViewerRefresh();
  });
  onLanguageChange(() => {
    if (display) {
      setLabel('displayButton', display.name);
      $('displayButton').title = t('toolbar.displayTitle');
    }
    displaySwitcher?.refresh();
    refreshBadges();
    if (prefs) {
      refreshSound();
      refreshTouchMode(false);
    }
    refreshPin();
    const activeFS = Boolean(document.fullscreenElement);
    setLabel('full', activeFS ? t('toolbar.exitFullscreen') : t('toolbar.fullscreen'));
    if (panel.open) panels.closePanel();
  });
  load({ visit: true });
}

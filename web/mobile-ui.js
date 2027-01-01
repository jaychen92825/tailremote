import { readStorage, writeStorage } from './api.js';
import { t } from './i18n.js';
import { installHoldKey } from './hold-key.js';
import { readShortcuts, shortcutIcon, shortcutLabel, shortcutName, shortcutRepeats, shortcutSlides, writeShortcuts } from './shortcuts.js';
import { shortcutIconSvg } from './shortcut-settings.js';
import { installDockLayout } from './dock-layout.js';
import { installGestureCard } from './gesture-card.js';
import { installMorePopup } from './more-menu.js';

const $ = (id) => document.getElementById(id);

function el(tag, text, css) {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (css) n.className = css;
  return n;
}

// How far a finger slides on the held app switcher button for the next app.
const SLIDE_STEP = 34;
// A finger on a row that scrolls has this long to show whether it scrolls or
// presses (see hold-key.js).
const PRESS_WAIT_MS = 90;

export function installMobileUI({
  touchViewer,
  getLink,
  zoom,
  input,
  getHost,
  getPrefs,
  getDisplay = () => null,
  save,
  closePanel,
  restoreStageFocus,
  onTouchModeChange = () => {},
  tempMouse = { on: false },
  showToast = () => {},
  openApps = () => {},
  widenApp = null,
}) {
  const mouseDock = $('mouseDock');
  const dockKeyboard = $('dockKeyboard');
  const dockApps = $('dockApps');
  const mouseButton = $('mouseButton');
  const keyBar = $('keyBar');
  const softKeyboard = $('softKeyboard');
  const keyBarToggle = $('keyBarToggle');

  // The row of special keys (Esc, Tab, arrows, modifiers) shown above the
  // phone keyboard can be turned off from the toolbar; the choice is kept.
  // keyBar.hidden still means "the soft keyboard is open"; turning the row
  // off only collapses it, so it takes no screen space.
  const KEY_BAR_PREF = 'tailremote.keyBar';
  let keyBarEnabled = true;
  try {
    keyBarEnabled = localStorage.getItem(KEY_BAR_PREF) !== '0';
  } catch {}
  function applyKeyBarEnabled() {
    setClass(keyBar, 'collapsed', !keyBarEnabled);
    keyBarToggle?.setAttribute('aria-pressed', String(keyBarEnabled));
  }

  function setClass(node, name, on) {
    if (!node?.classList) return;
    if (on) node.classList.add(name);
    else node.classList.remove(name);
  }

  function setDockHidden(node, hidden) {
    if (!node) return;
    setClass(node, 'dock-hidden', hidden);
    node.setAttribute?.('aria-hidden', String(hidden));
    if ('inert' in node) node.inert = hidden;
  }

  applyKeyBarEnabled();
  if (keyBarToggle) {
    // Keep the soft keyboard open while the button is tapped.
    keyBarToggle.addEventListener('pointerdown', (e) => {
      if (!keyBar.hidden) e.preventDefault();
    });
    keyBarToggle.addEventListener('mousedown', (e) => {
      if (!keyBar.hidden) e.preventDefault();
    });
    keyBarToggle.onclick = () => {
      keyBarEnabled = !keyBarEnabled;
      try {
        localStorage.setItem(KEY_BAR_PREF, keyBarEnabled ? '1' : '0');
      } catch {}
      applyKeyBarEnabled();
      if (!keyBar.hidden) syncKeyBarPosition();
    };
  }

  let draggingCount = 0;

  // Touch screen mode: the keyboard, Apps and shortcut buttons sit in a low
  // bar at the bottom (the picture ends above it), which folds away, and any
  // of them can be dragged out to stay on the screen (see dock-layout.js).
  // The screen fit sizes the Mac's display for the stage that is left.
  const dock = installDockLayout({
    viewer: $('viewer'),
    bar: $('dockBar'),
    slots: $('dockBarSlots'),
    keys: $('dockKeys'),
    arrangeButton: $('dockArrange'),
    doneButton: $('dockArrangeDone'),
    collapseButton: $('dockCollapse'),
    openButton: $('dockOpen'),
    buttons: [dockKeyboard, dockApps],
    toolbar: $('toolbar'),
    showToast,
    t,
    // Shortcuts dragged into another order: their list in Settings follows.
    onOrder: (ids) => writeShortcuts(readShortcuts({ platform: getHost()?.platform })
      .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))),
    // Same as a text-size change: forget the locked fit and fit again.
    onStripChange: () => globalThis.dispatchEvent?.(new Event('tailremote:fitprefs')),
  });

  // The shortcut buttons: one per saved shortcut, pressed and let go with the
  // finger, exactly as long as it stays.
  const shortcutButtons = new Map(); // id: { button, keys }
  let shortcutsShown = '';
  function makeShortcutButton(id) {
    const button = document.createElement('button');
    button.id = id;
    button.type = 'button';
    button.className = 'touch-only dock-key';
    button.setAttribute('aria-pressed', 'false');
    const entry = { button, keys: [] };
    let slid = 0;
    installHoldKey(button, {
      press: () => {
        slid = 0;
        return input.chordPress(entry.keys, { repeat: shortcutRepeats(entry.keys) });
      },
      wait: () => (dock.scrolls(button) ? PRESS_WAIT_MS : 0),
      // The app switcher is open while the button is held: slide to the app.
      onSlide: (dx) => {
        if (!shortcutSlides(entry.keys)) return;
        const step = Math.trunc(dx / SLIDE_STEP);
        for (; slid < step; slid++) input.keyTap('ArrowRight');
        for (; slid > step; slid--) input.keyTap('ArrowLeft');
      },
      onPress: () => input.flushPendingTap?.(),
    });
    return entry;
  }
  function syncShortcuts() {
    const platform = getHost()?.platform;
    // Not before it is known what is on the other end: the first list depends on it.
    if (!platform) return;
    const list = readShortcuts({ platform });
    const now = JSON.stringify(list);
    if (now === shortcutsShown) return;
    shortcutsShown = now;
    for (const id of [...shortcutButtons.keys()]) if (!list.some((s) => s.id === id)) shortcutButtons.delete(id);
    dock.setShortcuts(list.map(({ id, keys }) => {
      const entry = shortcutButtons.get(id) || makeShortcutButton(id);
      shortcutButtons.set(id, entry);
      entry.keys = keys;
      const { button } = entry;
      const icon = shortcutIcon(keys);
      if (icon) button.innerHTML = shortcutIconSvg(icon);
      else button.textContent = shortcutLabel(keys);
      return button;
    }));
  }
  globalThis.addEventListener?.('tailremote:shortcuts', () => refreshTouchMode(false));

  function refreshTouchMode(syncPointer = true) {
    if (!touchViewer) {
      dock.setActive(false);
      mouseDock.hidden = true;
      if (dockKeyboard) dockKeyboard.hidden = true;
      if (dockApps) dockApps.hidden = true;
      return;
    }
    const prefs = getPrefs();
    if (!prefs) return;
    // Direct (zoom in on the Mac's own big screen) is only offered for a
    // physical display; on the virtual display, sized for this device, it
    // means touch screen.
    if (prefs.touch === 'direct' && getDisplay()?.isVirtual) {
      prefs.touch = 'touchscreen';
      save();
    }
    const mode = ['mouse', 'touchscreen', 'direct'].includes(prefs.touch) ? prefs.touch : 'mouse';
    // Every touch mode uses the bottom bar (mouse mode's buttons sit above it).
    dock.setActive(true);
    if (mode === 'mouse') tempMouse.on = false;
    const mouseOn = mode === 'mouse' || tempMouse.on;
    const kbOpen = !keyBar.hidden;
    dock.setKeyboardOpen(kbOpen);
    if (draggingCount === 0) {
      mouseDock.style.transition = '';
      mouseDock.style.transform = '';
    }
    setDockHidden(mouseDock, !mouseOn || kbOpen);
    mouseDock.hidden = false;
    if (dockKeyboard) {
      setClass(dockKeyboard, 'dock-solo', !mouseOn);
      setClass(dockKeyboard, 'temp-mouse', tempMouse.on);
      setDockHidden(dockKeyboard, kbOpen);
      dockKeyboard.setAttribute('aria-pressed', String(kbOpen));
      const kbLabel = t(tempMouse.on ? 'mouse.tempExit' : 'toolbar.keys');
      dockKeyboard.setAttribute('aria-label', kbLabel);
      dockKeyboard.title = tempMouse.on ? kbLabel : t('mouse.tempHint');
      dockKeyboard.hidden = false;
    }
    syncShortcuts();
    for (const { button, keys } of shortcutButtons.values()) {
      setDockHidden(button, kbOpen);
      const name = shortcutName(keys, t);
      button.setAttribute('aria-label', name);
      button.title = name;
    }
    if (dockApps) {
      const show = getHost()?.platform === 'macos' && !getHost().loginWindow;
      setClass(dockApps, 'dock-solo', !mouseOn);
      setDockHidden(dockApps, kbOpen);
      dockApps.hidden = !show;
    }
    mouseButton.dataset.inputMode = mode;
    const modeName = t(mode === 'touchscreen' ? 'toolbar.touchMode' : mode === 'direct' ? 'toolbar.directMode' : 'toolbar.mouse');
    mouseButton.querySelector('.btnLabel').textContent = modeName;
    const modeLabel = t('toolbar.inputModeAria', { mode: modeName });
    mouseButton.setAttribute('aria-label', modeLabel);
    mouseButton.title = modeLabel;
    if (syncPointer) {
      if (mouseOn) input.showCursor();
      else input.syncCursor();
    }
  }

  mouseButton.addEventListener('pointerdown', () => {
    input.flushPendingTap?.();
  });

  mouseButton.onclick = () => {
    input.flushPendingTap?.();
    const prefs = getPrefs();
    if (!prefs) return;
    input.releaseAll();
    tempMouse.on = false;
    const modes = getDisplay()?.isVirtual ? ['mouse', 'touchscreen'] : ['mouse', 'touchscreen', 'direct'];
    prefs.touch = modes[(modes.indexOf(prefs.touch) + 1) % modes.length];
    save();
    refreshTouchMode();
    onTouchModeChange();
    restoreStageFocus?.(mouseButton);
    introduceGestures();
  };

  for (const btn of mouseDock.querySelectorAll('[data-mouse-btn]')) {
    const code = Number(btn.dataset.mouseBtn);
    let activeDrag = null;
    const release = (e) => {
      if (activeDrag && e?.pointerId != null && e.pointerId !== activeDrag.id) return;
      const wasMoved = Boolean(activeDrag?.moved);
      activeDrag = null;
      if (wasMoved) {
        draggingCount = Math.max(0, draggingCount - 1);
        if (draggingCount === 0) {
          mouseDock.classList.remove('dragging');
          mouseDock.style.transition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
          mouseDock.style.transform = '';
        }
      }
      if (!btn.classList.contains('held')) return;
      btn.classList.remove('held');
      if (e?.pointerId != null && btn.hasPointerCapture?.(e.pointerId)) {
        btn.releasePointerCapture(e.pointerId);
      }
      input.mouseButtonUp(code);
    };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (activeDrag) return;
      btn.classList.add('held');
      try { btn.setPointerCapture?.(e.pointerId); } catch {}
      activeDrag = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
      };
      input.mouseButtonDown(code);
    });
    btn.addEventListener('pointermove', (e) => {
      if (!activeDrag || e.pointerId !== activeDrag.id) return;
      e.preventDefault();
      e.stopPropagation();
      const ox = e.clientX - activeDrag.startX;
      const oy = e.clientY - activeDrag.startY;
      if (!activeDrag.moved) {
        if (Math.hypot(ox, oy) < 8) return;
        activeDrag.moved = true;
        activeDrag.lastX = e.clientX;
        activeDrag.lastY = e.clientY;
        draggingCount += 1;
        mouseDock.classList.add('dragging');
      }
      const tx = (14 * Math.tanh(ox / 60)).toFixed(2);
      const ty = ((oy < 0 ? 6 : 2) * Math.tanh(oy / 50)).toFixed(2);
      mouseDock.style.transition = 'none';
      mouseDock.style.transform = `translate3d(calc(-50% + ${tx}px), ${ty}px, 0) scale(var(--dock-scale, 1))`;
      const dx = e.clientX - activeDrag.lastX;
      const dy = e.clientY - activeDrag.lastY;
      activeDrag.lastX = e.clientX;
      activeDrag.lastY = e.clientY;
      if (dx || dy) input.dragMouse(dx, dy);
    });
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
  }

  const mouseWheel = $('mouseWheel');
  if (mouseWheel) {
    let wheelDrag = null;
    let wheelOffset = 0;
    const wheelAccel = (speedPxPerMs) => {
      const t = Math.max(0, Math.min(1, (speedPxPerMs - 0.18) / 1.32));
      return 1 + 1.4 * t * t * (3 - 2 * t);
    };
    const tickWheelHold = (now) => {
      if (!wheelDrag) return;
      const dt = Math.min(0.05, Math.max(0, (now - wheelDrag.lastTickAt) / 1000));
      wheelDrag.lastTickAt = now;
      const offset = wheelDrag.currentY - wheelDrag.startY;
      const absOffset = Math.abs(offset) * (offset > 0 ? 1.35 : 1);
      if (absOffset >= 20 && now - wheelDrag.lastMoveAt >= 280 && dt > 0) {
        const excess = Math.min(48, absOffset - 20);
        const speed = 110 + excess * 9;
        const step = Math.sign(offset) * speed * dt;
        wheelOffset = (wheelOffset + step * 0.45) % 600;
        mouseWheel.style.setProperty('--wheel-offset', wheelOffset.toFixed(1) + 'px');
        input.scroll(0, step);
      }
      wheelDrag.autoRaf = requestAnimationFrame(tickWheelHold);
    };
    const endWheel = (e, triggerTap) => {
      if (!wheelDrag || (e && wheelDrag.id !== e.pointerId)) return;
      const wasScrolled = wheelDrag.scrolled;
      if (wheelDrag.autoRaf) cancelAnimationFrame(wheelDrag.autoRaf);
      if (e?.pointerId != null && mouseWheel.hasPointerCapture?.(e.pointerId)) {
        mouseWheel.releasePointerCapture(e.pointerId);
      }
      mouseWheel.classList.remove('held', 'scrolling');
      wheelDrag = null;
      if (triggerTap && !wasScrolled) {
        input.mouseButtonDown(1);
        input.mouseButtonUp(1);
      }
    };
    mouseWheel.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { mouseWheel.setPointerCapture?.(e.pointerId); } catch {}
      mouseWheel.classList.add('held');
      const now = performance.now();
      wheelDrag = {
        id: e.pointerId,
        startY: e.clientY,
        lastY: e.clientY,
        currentY: e.clientY,
        scrolled: false,
        lastMoveAt: now,
        lastEventAt: now,
        lastTickAt: now,
        velEma: 0,
        autoRaf: 0,
      };
    });
    mouseWheel.addEventListener('pointermove', (e) => {
      if (!wheelDrag || wheelDrag.id !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const now = performance.now();
      const dy = e.clientY - wheelDrag.lastY;
      wheelDrag.currentY = e.clientY;
      if (!wheelDrag.scrolled) {
        if (Math.abs(e.clientY - wheelDrag.startY) < 4) return;
        wheelDrag.scrolled = true;
        mouseWheel.classList.remove('held');
        mouseWheel.classList.add('scrolling');
        wheelDrag.lastTickAt = now;
        wheelDrag.autoRaf = requestAnimationFrame(tickWheelHold);
      }
      const gapMs = now - wheelDrag.lastEventAt;
      wheelDrag.lastEventAt = now;
      if (gapMs > 90) {
        wheelDrag.velEma = 0;
      }
      if (Math.abs(dy) >= 0.5) {
        wheelDrag.lastMoveAt = now;
        const dtMs = Math.max(4, Math.min(80, gapMs));
        const instSpeed = Math.abs(dy) / dtMs;
        wheelDrag.velEma = wheelDrag.velEma > 0 ? wheelDrag.velEma * 0.6 + instSpeed * 0.4 : instSpeed;
      }
      wheelDrag.lastY = e.clientY;
      wheelOffset = (wheelOffset + dy) % 600;
      mouseWheel.style.setProperty('--wheel-offset', wheelOffset.toFixed(1) + 'px');
      const dirGain = dy > 0 ? 1.45 : 1;
      const accel = wheelAccel(wheelDrag.velEma);
      input.scroll(0, dy * 2.2 * dirGain * accel);
    });
    mouseWheel.addEventListener('pointerup', (e) => endWheel(e, true));
    mouseWheel.addEventListener('pointercancel', (e) => endWheel(e, false));
    mouseWheel.addEventListener('lostpointercapture', (e) => endWheel(e, false));
  }

  const KB_DISMISS_DEBOUNCE_MS = 300;
  const unobstructedHeightByWidth = new Map();
  let hadVisibleKeyboard = false;
  const initialViewportHeight = window.visualViewport?.height || window.innerHeight || 0;
  if (window.innerWidth > 0 && initialViewportHeight > 0) {
    unobstructedHeightByWidth.set(window.innerWidth, initialViewportHeight);
  }
  let kbOpenWidth = 0;
  let kbBaselineHeight = 0;
  let kbMinHeight = 0;
  let kbDismissTimer = 0;
  let kbClosedAt = -Infinity;

  function cancelKbDismissTimer() {
    if (kbDismissTimer) {
      clearTimeout(kbDismissTimer);
      kbDismissTimer = 0;
    }
  }

  function currentKeyboardMetrics() {
    const vv = window.visualViewport;
    const currentWidth = window.innerWidth || 0;
    const currentHeight = vv ? vv.height : (window.innerHeight || 0);
    const kbOffset = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    return { currentWidth, currentHeight, kbOffset };
  }

  // While the soft keyboard is up, a small switch at the bottom right picks
  // how the picture makes room: shrink to fit above the keyboard (as before),
  // or push up at full width (its top goes off the screen). Remembered.
  const KB_VIEW_PREF = 'tailremote.kbView';
  const readKbView = () => {
    try { return localStorage.getItem(KB_VIEW_PREF) === 'push' ? 'push' : 'shrink'; } catch { return 'shrink'; }
  };
  const kbView = touchViewer ? document.createElement('div') : null;
  if (kbView) {
    kbView.id = 'kbViewMode';
    kbView.hidden = true;
    kbView.setAttribute('role', 'group');
    kbView.setAttribute('aria-label', t('kb.viewMode'));
    const KB_VIEW_ICONS = {
      // Shrink: the picture gets smaller (arrows pointing in).
      shrink: '<path d="M2.5 2.5 6 6M6 3.25V6H3.25M13.5 2.5 10 6M10 3.25V6h2.75M2.5 13.5 6 10M6 12.75V10H3.25M13.5 13.5 10 10M10 12.75V10h2.75"/>',
      // Push up: the picture moves up over the keyboard line.
      push: '<path d="M8 10.5V2.75M4.75 6 8 2.75 11.25 6M2.5 13.25h11"/>',
    };
    for (const value of ['shrink', 'push']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.kbView = value;
      const name = t(value === 'push' ? 'kb.viewPush' : 'kb.viewShrink');
      b.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' + KB_VIEW_ICONS[value] + '</svg>';
      b.setAttribute('aria-label', name);
      b.title = name;
      // Keep the focus (and so the keyboard) where it is.
      b.addEventListener('pointerdown', (e) => e.preventDefault());
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        try { localStorage.setItem(KB_VIEW_PREF, value); } catch {}
        syncKbView();
        syncKeyBarPosition();
      };
      kbView.append(b);
    }
    // Long press on the switch: a readout of the numbers push up works from,
    // so one screenshot shows where it goes wrong. Press again to hide.
    let debugBox = null, debugTimer = 0, pressTimer = 0;
    const pushNumbers = () => {
      const vv = window.visualViewport;
      const bar = keyBar.getBoundingClientRect?.();
      const z = zoom?.pushDebug?.() || {};
      const n = (v) => (v == null ? '-' : Math.round(v));
      return [
        'push: ' + z.result + '  mode ' + readKbView(),
        'inner ' + n(window.innerWidth) + 'x' + n(window.innerHeight) + '  dpr ' + window.devicePixelRatio,
        'vv h ' + n(vv?.height) + ' top ' + n(vv?.offsetTop) + ' scale ' + (vv?.scale ?? '-'),
        'scrollY ' + n(window.scrollY) + '  keyBar ' + n(bar?.top) + '-' + n(bar?.bottom) + (keyBar.hidden ? ' hidden' : ''),
        'stage ' + z.stage + '  fitLock ' + z.fitLock,
        'frame ' + z.frameTop + '..' + z.frameBottom + ' (h ' + z.frameHeight + ')  target ' + z.pushBottom,
        'inset ' + z.keyboardInset + ' margin ' + z.keyboardMargin + '  scale ' + z.scale + (z.userPanned ? '  moved' : ''),
        'video ' + z.video + '  body ' + document.body.className,
      ].join('\n');
    };
    const toggleDebug = () => {
      if (debugBox) {
        clearInterval(debugTimer);
        debugBox.remove();
        debugBox = null;
        return;
      }
      debugBox = document.createElement('pre');
      debugBox.id = 'kbDebug';
      document.body.append(debugBox);
      const tick = () => { if (debugBox) debugBox.textContent = pushNumbers(); };
      tick();
      debugTimer = setInterval(tick, 400);
    };
    kbView.addEventListener('pointerdown', () => {
      clearTimeout(pressTimer);
      pressTimer = setTimeout(toggleDebug, 700);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      kbView.addEventListener(type, () => clearTimeout(pressTimer));
    }
    // Also from a computer over USB (Chrome DevTools console).
    window.__tailremotePushNumbers = pushNumbers;
    $('viewer')?.append(kbView);
  }
  function syncKbView() {
    if (!kbView) return;
    const mode = readKbView();
    for (const b of kbView.children) b.setAttribute('aria-pressed', String(b.dataset.kbView === mode));
  }
  syncKbView();

  function resetKeyboardUi({ closeInput = false, force = true } = {}) {
    if (kbView) kbView.hidden = true;
    zoom?.setFitLock?.(null);
    cancelKbDismissTimer();
    hadVisibleKeyboard = false;
    kbClosedAt = performance.now();
    if (closeInput) input.closeSoftKeyboard();
    if (force || !keyBar.hidden) {
      keyBar.hidden = true;
      zoom?.setKeyboardOpen?.(false);
      zoom?.setKeyboardInset?.(0);
      refreshTouchMode();
    }
  }

  function dismissStaleSoftKeyboard() {
    resetKeyboardUi({ closeInput: true, force: false });
  }

  function syncKeyBarPosition() {
    if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
    const { currentWidth, currentHeight, kbOffset } = currentKeyboardMetrics();
    keyBar.style.setProperty('--kb-offset', kbOffset + 'px');
    if (keyBar.hidden) {
      cancelKbDismissTimer();
      if (currentWidth > 0 && currentHeight > 0) {
        const prev = unobstructedHeightByWidth.get(currentWidth) || 0;
        const closing = performance.now() - kbClosedAt < 700;
        if (!closing || currentHeight >= prev) {
          unobstructedHeightByWidth.set(currentWidth, currentHeight);
        }
      }
    } else {
      if (currentWidth !== kbOpenWidth) {
        const prevWidth = kbOpenWidth;
        const prevBaseline = kbBaselineHeight;
        kbOpenWidth = currentWidth;
        kbMinHeight = currentHeight;
        const known = unobstructedHeightByWidth.get(currentWidth);
        if (known != null) {
          kbBaselineHeight = known;
        } else {
          const sw = window.screen?.width || 0;
          const sh = window.screen?.height || 0;
          const prevScreenH = prevWidth > 0 && sw > 0 && sh > 0
            ? (Math.abs(prevWidth - sw) <= Math.abs(prevWidth - sh) ? sh : sw)
            : 0;
          const chromeInset = prevScreenH > prevBaseline && prevBaseline > 0
            ? Math.min(120, prevScreenH - prevBaseline)
            : 0;
          kbBaselineHeight = Math.max(currentHeight, prevWidth - chromeInset);
        }
      } else if (currentHeight > 0) {
        if (kbMinHeight === 0 || currentHeight < kbMinHeight) {
          kbMinHeight = currentHeight;
        }
        if (currentHeight > kbBaselineHeight) {
          kbBaselineHeight = currentHeight;
        }
        if (currentWidth > 0 && currentHeight > (unobstructedHeightByWidth.get(currentWidth) || 0)) {
          unobstructedHeightByWidth.set(currentWidth, currentHeight);
        }
        if (kbMinHeight > 0 && currentHeight - kbMinHeight >= 80) {
          hadVisibleKeyboard = true;
        }
      }
      const layoutShrink = Math.max(0, kbBaselineHeight - currentHeight);
      const effectiveKbHeight = Math.max(kbOffset, layoutShrink);
      if (effectiveKbHeight >= 80) {
        hadVisibleKeyboard = true;
        cancelKbDismissTimer();
      } else if (hadVisibleKeyboard && effectiveKbHeight < 75 && !kbDismissTimer) {
        kbDismissTimer = setTimeout(() => {
          kbDismissTimer = 0;
          if (keyBar.hidden) return;
          const m = currentKeyboardMetrics();
          const shrink = Math.max(0, kbBaselineHeight - m.currentHeight);
          if (Math.max(m.kbOffset, shrink) < 75) {
            dismissStaleSoftKeyboard();
          }
        }, KB_DISMISS_DEBOUNCE_MS);
      }
    }
    const barHeight = keyBarEnabled ? (keyBar.offsetHeight || 82) : 0;
    const rowHeight = keyBarEnabled ? (keyBar.firstElementChild?.offsetHeight || 32) : 4;
    const rowMargin = rowHeight + 4;
    const inset = keyBar.hidden ? 0 : kbOffset + barHeight;
    // keyBar.hidden is the one record of whether the keyboard is up.
    zoom?.setKeyboardOpen?.(!keyBar.hidden);
    if (kbView) {
      kbView.hidden = keyBar.hidden;
      kbView.style.bottom = `${kbOffset + (keyBarEnabled && !keyBar.hidden ? barHeight : 0) + 8}px`;
    }
    if (!keyBar.hidden && readKbView() === 'push') {
      // The stage as it was before the keyboard took its room.
      const rect = $('stage')?.getBoundingClientRect?.();
      const shrink = Math.max(0, kbBaselineHeight - currentHeight);
      zoom?.setFitLock?.(rect ? { width: rect.width, height: rect.height + shrink } : null);
    } else {
      zoom?.setFitLock?.(null);
    }
    zoom?.setKeyboardInset?.(inset, input.getAnchorClientY?.(), rowMargin);
    // Push up: the picture's bottom goes right onto the top edge of what
    // covers it, measured: the key bar (open or folded), or the keyboard.
    if (!keyBar.hidden && readKbView() === 'push') {
      const barTop = keyBar.getBoundingClientRect?.().top;
      const vv = window.visualViewport;
      const kbTop = vv ? vv.offsetTop + vv.height : window.innerHeight;
      zoom?.setPushBottom?.(barTop > 0 ? Math.min(barTop, kbTop) : kbTop);
    } else {
      zoom?.setPushBottom?.(null);
    }
  }
  if (touchViewer) {
    window.addEventListener('resize', syncKeyBarPosition);
    window.visualViewport?.addEventListener('resize', syncKeyBarPosition);
    // Back from another app: iOS closes the keyboard while the page is away
    // without telling it, so the key bar and its inset could stay and shrink
    // the picture. Drop them unless the keyboard is really still up.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      setTimeout(() => {
        if (!keyBar.hidden && !input.isSoftKeyboardOpen()) resetKeyboardUi({ force: true });
        else syncKeyBarPosition();
      }, 250);
    });
    window.visualViewport?.addEventListener('scroll', syncKeyBarPosition);
    $('stage')?.addEventListener?.('touchstart', () => {
      if (kbDismissTimer) dismissStaleSoftKeyboard();
    }, { capture: true, passive: true });
  }

  const modButtons = new Map();
  input.onModifiersChange = () => {
    for (const [code, b] of modButtons) {
      b.setAttribute('aria-pressed', String(input.hasModifier(code)));
    }
  };

  function buildKeyBar() {
    keyBar.replaceChildren();
    modButtons.clear();
    const platform = getHost()?.platform;
    const isWin = platform === 'windows';
    const isLinux = platform === 'linux';
    const mods = isWin
      ? [
          ['ControlLeft', 'Ctrl'],
          ['MetaLeft', 'Win'],
          ['AltLeft', 'Alt'],
          ['ShiftLeft', 'Shift'],
        ]
      : isLinux
        ? [
            ['ControlLeft', 'Ctrl'],
            ['MetaLeft', 'Super'],
            ['AltLeft', 'Alt'],
            ['ShiftLeft', 'Shift'],
          ]
        : [
            ['ControlLeft', '⌃'],
            ['AltLeft', '⌥'],
            ['MetaLeft', '⌘'],
            ['ShiftLeft', '⇧'],
          ];
    const quickCombos =
      isWin || isLinux
        ? [
            ['ControlLeft', 'KeyC', '^C'],
            ['ControlLeft', 'KeyV', '^V'],
            ['AltLeft', 'Tab', 'Alt⇥'],
          ]
        : [
            ['MetaLeft', 'KeyC', '⌘C'],
            ['MetaLeft', 'KeyV', '⌘V'],
            // Back to the last app; with ⌘ latched, Tab steps through them.
            ['MetaLeft', 'Tab', '⌘⇥'],
          ];

    const preventBlur = (btn) => {
      btn.addEventListener('pointerdown', (e) => e.preventDefault());
      btn.addEventListener('mousedown', (e) => e.preventDefault());
    };

    const addTap = (row, code, label, name = '', repeats = false) => {
      const b = el('button', label);
      b.type = 'button';
      if (name) b.setAttribute('aria-label', name);
      preventBlur(b);
      if (repeats) {
        // Held, it repeats, as on a keyboard (moving through text, deleting).
        installHoldKey(b, { press: () => input.keyPress(code) });
      } else {
        b.onclick = () => input.keyTap(code);
      }
      row.append(b);
    };

    const addMod = (row, code, label) => {
      const b = el('button', label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(input.hasModifier(code)));
      // A symbol: say the key's name.
      const name = { Control: 'Control', Alt: 'Option', Meta: 'Command', Shift: 'Shift' }[code.replace(/Left|Right/, '')];
      if (name && label.length === 1) b.setAttribute('aria-label', name);
      preventBlur(b);
      b.onclick = () => input.toggleModifier(code);
      modButtons.set(code, b);
      row.append(b);
    };

    const topRow = el('div', null, 'keyBarRow');
    addTap(topRow, 'Escape', 'Esc');
    addTap(topRow, 'Tab', 'Tab');
    const arrowGroup = el('div', null, 'keyBarArrows');
    for (const [code, label, name] of [
      ['ArrowUp', '▲', 'key.up'],
      ['ArrowDown', '▼', 'key.down'],
      ['ArrowLeft', '◀', 'key.left'],
      ['ArrowRight', '▶', 'key.right'],
    ]) {
      addTap(arrowGroup, code, label, t(name), true);
    }
    topRow.append(arrowGroup);
    addTap(topRow, 'Delete', 'Del', t('key.delete'), true);

    const botRow = el('div', null, 'keyBarRow');
    for (const [code, label] of mods) addMod(botRow, code, label);
    for (const [modCode, keyCode, label] of quickCombos) {
      const b = el('button', label);
      b.type = 'button';
      b.setAttribute('aria-label', t({ KeyC: 'key.copy', KeyV: 'key.paste', Tab: 'key.lastApp' }[keyCode]));
      preventBlur(b);
      b.onclick = () => input.keyCombo(modCode, keyCode);
      botRow.append(b);
    }

    const hideBtn = el('button', '⌄', 'keyBarHide');
    hideBtn.type = 'button';
    hideBtn.setAttribute('aria-label', t('keys.hide'));
    preventBlur(hideBtn);
    hideBtn.onclick = () => {
      resetKeyboardUi({ closeInput: true });
      if (input.isAndroidProxy?.()) hideBtn.blur?.();
      else restoreStageFocus?.(hideBtn);
    };
    botRow.append(hideBtn);
    keyBar.append(topRow, botRow);
  }

  function onSoftKeyboardOpened() {
    if (!touchViewer) return;
    cancelKbDismissTimer();
    hadVisibleKeyboard = false;
    const currentWidth = window.innerWidth || 0;
    const currentHeight = window.visualViewport?.height || window.innerHeight || 0;
    kbOpenWidth = currentWidth;
    kbMinHeight = currentHeight;
    const known = unobstructedHeightByWidth.get(currentWidth) || 0;
    kbBaselineHeight = Math.max(known, currentHeight);
    if (currentWidth > 0 && currentHeight > known && performance.now() - kbClosedAt >= 700) {
      unobstructedHeightByWidth.set(currentWidth, currentHeight);
    }
    buildKeyBar();
    keyBar.hidden = false;
    zoom?.setKeyboardOpen?.(true);
    refreshTouchMode();
    syncKeyBarPosition();
    setTimeout(syncKeyBarPosition, 120);
  }
  if (input.isAndroidProxy?.()) {
    input.setOnSoftKeyboardStateChange?.((open) => {
      if (open) onSoftKeyboardOpened();
      else resetKeyboardUi();
    });
  } else {
    softKeyboard.addEventListener('focus', onSoftKeyboardOpened);
    softKeyboard.addEventListener('blur', () => {
      resetKeyboardUi();
    });
  }

  const toggleSoftKeyboard = () => {
    input.flushPendingTap?.();
    closePanel();
    if (input.isSoftKeyboardOpen()) {
      input.closeSoftKeyboard();
    } else {
      input.openSoftKeyboard();
    }
  };
  // Temporary mouse mode: drag a finger out of the keyboard button to get the
  // mouse (the finger keeps moving the pointer, and the mouse buttons show);
  // tap the button, now showing a mouse, to go back. The saved input mode
  // doesn't change, so the display isn't refitted.
  let toldTempMouse = false;
  function setTempMouse(on) {
    if (tempMouse.on === on) return;
    input.releaseAll();
    tempMouse.on = on;
    refreshTouchMode();
    if (on && !toldTempMouse) {
      toldTempMouse = true;
      showToast(t('mouse.tempOn'), 3500);
    }
  }
  if (dockKeyboard) {
    let drag = null;
    let swallowClick = false;
    dockKeyboard.addEventListener('pointerdown', (e) => {
      swallowClick = false;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, active: false };
      try { dockKeyboard.setPointerCapture?.(e.pointerId); } catch {}
    });
    dockKeyboard.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.active) {
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 14) return;
        const prefs = getPrefs();
        if (!prefs || prefs.touch === 'mouse' || !keyBar.hidden) {
          drag = null;
          return;
        }
        drag.active = true;
        swallowClick = true;
        if (!tempMouse.on) setTempMouse(true);
        input.showCursor();
      } else {
        e.preventDefault();
        input.dragMouse(e.clientX - drag.x, e.clientY - drag.y);
      }
      drag.x = e.clientX;
      drag.y = e.clientY;
    });
    const end = (e) => {
      if (drag && e.pointerId === drag.id) drag = null;
    };
    dockKeyboard.addEventListener('pointerup', end);
    dockKeyboard.addEventListener('pointercancel', end);
    dockKeyboard.addEventListener('lostpointercapture', end);
    dockKeyboard.onclick = (e) => {
      e.stopPropagation();
      if (swallowClick) {
        swallowClick = false;
        return;
      }
      if (tempMouse.on) {
        setTempMouse(false);
        return;
      }
      toggleSoftKeyboard();
    };
  }
  // "More" in the toolbar on phones and tablets: the buttons used less often
  // move into a small menu under it, so the bar fits without scrolling.
  const moreWrap = $('moreWrap');
  const moreButton = $('moreButton');
  const moreMenu = $('moreMenu');
  if (touchViewer && moreWrap && moreButton && moreMenu) {
    // Grouped: picture and sound, input, the Mac, then Disconnect on its own.
    // The bar keeps input mode, display, More and full screen; Apps has its
    // own button at the bottom.
    const groups = [
      { label: 'toolbar.group.view', ids: ['qualityButton', 'sound', 'pipButton'] },
      { label: 'toolbar.group.input', ids: ['shortcutsButton', 'dockArrange', 'keyBarToggle', 'micButton', 'uploadButton', 'gestureButton'] },
      { label: 'toolbar.group.mac', ids: ['giveControlButton', 'widenButton', 'switchMacButton', 'unlockButton', 'diskButton'] },
      { label: '', ids: ['disconnectButton'], className: 'moreDanger' },
    ];
    const sections = [];
    for (const group of groups) {
      const items = group.ids.map((id) => $(id)).filter(Boolean);
      if (!items.length) continue;
      const section = document.createElement('div');
      section.className = 'moreGroup' + (group.className ? ' ' + group.className : '');
      section.setAttribute('role', 'group');
      if (group.label) {
        const heading = document.createElement('div');
        heading.className = 'moreGroupLabel';
        heading.dataset.i18n = group.label;
        heading.textContent = t(group.label);
        section.setAttribute('aria-label', t(group.label));
        section.append(heading);
      }
      for (const item of items) {
        item.setAttribute('role', 'menuitem');
        section.append(item);
      }
      moreMenu.append(section);
      sections.push({ section, items });
    }
    // The Apps button in the bar repeats the one at the bottom.
    const appsButton = $('appsButton');
    if (appsButton && dockApps) appsButton.remove();
    moreWrap.hidden = false;
    // A group whose buttons are all hidden (unlock not offered, say) goes too.
    const refreshGroups = () => {
      const widen = $('widenButton');
      if (widen) widen.hidden = !(widenApp && getHost()?.platform === 'macos' && getDisplay()?.isVirtual);
      // Set in the app manager, which only a Mac has.
      const shortcuts = $('shortcutsButton');
      if (shortcuts) shortcuts.hidden = getHost()?.platform !== 'macos';
      // Some are only out of sight, while another device operates the Mac.
      for (const { section, items } of sections) section.hidden = items.every((item) => item.hidden || getComputedStyle(item).display === 'none');
    };
    if ($('widenButton')) $('widenButton').onclick = () => widenApp?.();
    if ($('shortcutsButton')) $('shortcutsButton').onclick = () => openApps(moreButton, 'shortcuts');
    installMorePopup({ wrap: moreWrap, button: moreButton, menu: moreMenu, closePanel, getLink, onOpen: refreshGroups });
  }

  const gestureButton = $('gestureButton');
  let gestureCard = null;
  // Once in each mode, with the first picture or on the first change to it:
  // say what the fingers do.
  function introduceGestures() {
    gestureCard?.openOnce();
  }
  if (touchViewer && gestureButton) {
    gestureCard = installGestureCard({
      viewer: $('viewer'),
      getMode: () => (tempMouse.on ? 'mouse' : getPrefs()?.touch),
      isMac: () => getHost()?.platform === 'macos',
      closeOthers: () => closePanel?.(),
    });
    gestureButton.hidden = false;
    gestureButton.onclick = () => gestureCard.open();
  }

  if (dockApps) {
    dockApps.addEventListener('pointerdown', (e) => e.preventDefault());
    dockApps.onclick = (e) => {
      e.stopPropagation();
      input.flushPendingTap?.();
      openApps(dockApps);
    };
  }

  return { refreshTouchMode, introduceGestures };
}

export function installBarDrag(toolbar, clearHideTimer, scheduleHide, restoreStageFocus) {
  const viewer = $('viewer');
  const key = 'tailremote.barOffset';
  let ratio = Math.max(-1, Math.min(1, Number(readStorage('localStorage', key)) || 0));
  let limit = 0;
  let offset = 0;
  let pointer = null;
  let suppressClick = false;

  function position(x) {
    offset = x;
    viewer.style.setProperty('--bar-x', x + 'px');
  }

  function clamp(x) {
    return Math.max(-limit, Math.min(limit, x));
  }

  // On phones and tablets the toolbar is part of the bar at the bottom, which
  // stays where it is.
  const inDock = () => Boolean(toolbar.closest('#dockBar'));

  function resize() {
    if (inDock()) {
      limit = 0;
      if (offset) position(0);
      return;
    }
    const width = window.innerWidth;
    const margin = Math.max(48, Math.round(width * 0.08));
    limit = Math.max(0, Math.floor((width - toolbar.offsetWidth) / 2 - margin));
    const x = pointer?.dragging ? clamp(offset) : Math.round(ratio * limit);
    if (x !== offset) position(x);
  }
  new ResizeObserver(resize).observe(toolbar);
  window.addEventListener('resize', resize);

  function start(e) {
    if (!e.isPrimary || e.button !== 0) return;
    // Its buttons are being moved, or this is the open More menu.
    if (toolbar.classList.contains('arranging') || e.target.closest?.('#moreMenu')) return;
    if (pointer) finish({ type: 'blur', pointerType: e.pointerType });
    suppressClick = false;
    resize();
    if (!limit) return;
    clearHideTimer();
    viewer.classList.add('bar-dragging');
    pointer = { id: e.pointerId, bar: e.currentTarget, start: e.clientX, offset };
    pointer.bar.addEventListener('lostpointercapture', finish);
    window.addEventListener('blur', finish);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
  }

  function move(e) {
    if (e.pointerId !== pointer.id) return;
    if (!(e.buttons & 1)) return finish(e);
    const dx = e.clientX - pointer.start;
    if (!pointer.dragging) {
      if (Math.abs(dx) <= 6) return;
      pointer.dragging = true;
      try { pointer.bar.setPointerCapture(e.pointerId); } catch {}
    }
    const x = pointer.offset + dx;
    position(Math.abs(x) <= 18 ? 0 : clamp(x));
  }

  function finish(e) {
    const { id, bar, dragging } = pointer;
    if (e.type !== 'blur' && e.pointerId !== id) return;
    if (e.type === 'lostpointercapture' && e.target !== bar) return;
    bar.removeEventListener('lostpointercapture', finish);
    window.removeEventListener('blur', finish);
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', finish, true);
    window.removeEventListener('pointercancel', finish, true);
    pointer = null;
    viewer.classList.remove('bar-dragging');
    if (dragging) {
      if (bar.hasPointerCapture(id)) bar.releasePointerCapture(id);
      suppressClick = true;
      if (limit) {
        ratio = offset / limit;
        writeStorage('localStorage', key, String(ratio));
      }
    }
    // A button that was only clicked sees to the focus itself: the More menu
    // keeps it, for the arrow keys.
    if (dragging || !e.target?.closest?.('button')) restoreStageFocus(bar);
    if (e.pointerType === 'mouse' && bar === toolbar && toolbar.matches(':hover')) return;
    scheduleHide();
  }

  for (const bar of [toolbar, $('revealBar')]) {
    bar.addEventListener('pointerdown', start);
    bar.addEventListener('click', (e) => {
      if (!suppressClick || !e.detail) return;
      suppressClick = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  }
}

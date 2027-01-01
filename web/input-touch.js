import { takeDismissTap } from './dismiss-tap.js';
import { clearPendingWheel } from './input-sender.js';
import { installSoftKeyboard } from './input-soft-keyboard.js';

const clamp = (n) => Math.max(0, Math.min(1, n));

const GAIN_FROM = 0.35; // CSS px per ms: below this the pointer moves as far as the finger
const GAIN_FULL = 1.3; // a quick swipe
const GAIN_MAX = 4.5;

/**
 * How much farther than the finger the pointer goes at this speed: the same
 * distance when slow, so small targets stay easy, then more and more, so two
 * quick swipes cross the screen. Trackpads do the same (libinput: 1 to 1 at
 * normal speed, then rising to at most 3.5). It used to stop at 1.6, which
 * took six swipes from the bottom to the top of a phone.
 */
export function mouseGain(frameWidth, speedPxPerMs) {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(speedPxPerMs)) return 1;
  const t = clamp((speedPxPerMs - GAIN_FROM) / (GAIN_FULL - GAIN_FROM));
  return 1 + (GAIN_MAX - 1) * t ** 1.2;
}

/**
 * The finger's speed, smoothed. It falls faster than it rises: slowing down
 * near the target has to bring the fine movement back at once, or the pointer
 * shoots past.
 */
export function smoothSpeed(before, now) {
  if (!(before > 0)) return now;
  const keep = now < before ? 0.3 : 0.4;
  return before * keep + now * (1 - keep);
}

export function installTouchInput({
  stage,
  zoom,
  touchViewer,
  touchCursor,
  lens = null,
  softKeyboard,
  mode,
  remoteMagnify = () => false,
  touchScrollScale = () => 1,
  state,
  modifiers,
  pointAt,
  pointer,
  commitTap,
  send,
  transmit,
  emitKey,
  enqueue,
  paste,
  keyTap,
  clearLatched,
  consumeLatched,
  releaseLatchedCodes,
  onBeforePaste,
  onRemoteClipboardAction,
  pasteModifier,
  onHardwareKey,
  onProxyBlur,
  isCapturingPaste,
}) {
  const { latched } = state;
  const mouseDock = document.getElementById('mouseDock');
  const statsHud = document.getElementById('statsHud');
  let dockRect = null;
  let hudRect = null;
  const invalidateDockRect = () => { dockRect = null; };
  const invalidateHudRect = () => { hudRect = null; };
  if (touchViewer && mouseDock) {
    window.addEventListener('resize', invalidateDockRect, { passive: true });
    window.visualViewport?.addEventListener('resize', invalidateDockRect, { passive: true });
    let dockHidden = mouseDock.hidden || mouseDock.classList.contains('dock-hidden');
    new MutationObserver(() => {
      const hidden = mouseDock.hidden || mouseDock.classList.contains('dock-hidden');
      if (hidden !== dockHidden) {
        dockHidden = hidden;
        invalidateDockRect();
      }
    }).observe(mouseDock, { attributes: true, attributeFilter: ['hidden', 'class'] });
    mouseDock.addEventListener('transitionend', invalidateDockRect, { passive: true });
    new ResizeObserver(invalidateDockRect).observe(mouseDock);
  }
  if (statsHud) {
    window.addEventListener('resize', invalidateHudRect, { passive: true });
    window.visualViewport?.addEventListener('resize', invalidateHudRect, { passive: true });
    new MutationObserver(invalidateHudRect).observe(statsHud, {
      attributes: true,
      attributeFilter: ['hidden'],
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function updateHudAvoidance(cx, cy) {
    if (!statsHud || statsHud.hidden) return;
    if (!hudRect) hudRect = statsHud.getBoundingClientRect();
    const pad = 12;
    const near =
      cx >= hudRect.left - pad &&
      cx <= hudRect.right + pad &&
      cy >= hudRect.top - pad &&
      cy <= hudRect.bottom + pad;
    statsHud.classList.toggle('cursor-near', near);
  }

  let clickPulseTimer = null;
  let hardwarePointer = false;
  function onHardwarePointer(event) {
    if (event.pointerType === 'mouse' && !hardwarePointer) {
      hardwarePointer = true;
      renderCursor();
    }
  }
  if (touchCursor && !touchViewer) touchCursor.hidden = true;
  if (touchViewer) {
    window.addEventListener('pointermove', onHardwarePointer, { passive: true });
    window.addEventListener('pointerdown', onHardwarePointer, { passive: true });
  }
  function renderCursor() {
    if (!touchViewer || !touchCursor) return;
    const { frame, viewport } = zoom;
    const visible = Boolean(!hardwarePointer && mode() === 'mouse' && frame && viewport);
    touchCursor.hidden = !visible;
    if (!visible) {
      lens?.hide();
      if (mouseDock?.classList.contains('cursor-under')) mouseDock.classList.remove('cursor-under');
      if (statsHud?.classList.contains('cursor-near')) statsHud.classList.remove('cursor-near');
      return;
    }
    const x = frame.left - viewport.left + state.pos.x * frame.width;
    const y = frame.top - viewport.top + state.pos.y * frame.height;
    const z = zoom.scale || 1;
    const cursorScale = 0.42 + 0.58 * Math.min(1, Math.max(0, (z - 1) / 2));
    touchCursor.style.transform =
      'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) scale(' + cursorScale.toFixed(3) + ')';
    lens?.follow(x, y, state.pos, state.buttons !== 0);
    if (mouseDock && !mouseDock.hidden && !mouseDock.classList.contains('dock-hidden')) {
      if (!dockRect) dockRect = mouseDock.getBoundingClientRect();
      const r = dockRect;
      const cx = viewport.left + x;
      const cy = viewport.top + y;
      let under = cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
      if (under) {
        // Clip hit area to the 76px top corner radius.
        const rx = Math.min(76, r.width / 2);
        const ry = Math.min(76, r.height);
        if (cy < r.top + ry) {
          const leftCx = r.left + rx;
          const rightCx = r.right - rx;
          const archCy = r.top + ry;
          if (cx < leftCx) {
            const dx = (cx - leftCx) / rx;
            const dy = (cy - archCy) / ry;
            under = dx * dx + dy * dy <= 1;
          } else if (cx > rightCx) {
            const dx = (cx - rightCx) / rx;
            const dy = (cy - archCy) / ry;
            under = dx * dx + dy * dy <= 1;
          }
        }
      }
      mouseDock.classList.toggle('cursor-under', under);
    } else {
      mouseDock?.classList.remove('cursor-under');
    }
    updateHudAvoidance(viewport.left + x, viewport.top + y);
    if (state.buttons !== 0 || gesture?.holdReady) {
      touchCursor.classList.add('pressed');
    } else if (!clickPulseTimer) {
      touchCursor.classList.remove('pressed');
    }
  }

  function pulseCursorClick() {
    if (!touchCursor || touchCursor.hidden) return;
    clearTimeout(clickPulseTimer);
    touchCursor.classList.add('pressed');
    clickPulseTimer = setTimeout(() => {
      clickPulseTimer = null;
      if (!state.buttons && !gesture?.holdReady) touchCursor.classList.remove('pressed');
    }, 45);
  }
  if (touchViewer && 'onChange' in zoom) zoom.onChange = renderCursor;

  let gesture;
  let holdTimer;
  function clampCursorToViewport() {
    const { frame, viewport } = zoom;
    if (!frame || !viewport) return;
    const left = Math.max(0, (viewport.left - frame.left) / frame.width);
    const right = Math.min(1, (viewport.right - frame.left) / frame.width);
    const top = Math.max(0, (viewport.top - frame.top) / frame.height);
    const bottom = Math.min(1, (viewport.bottom - frame.top) / frame.height);
    state.pos = {
      x: Math.max(left, Math.min(right, state.pos.x)),
      y: Math.max(top, Math.min(bottom, state.pos.y)),
    };
    renderCursor();
  }

  let mouseLastTs = 0;
  let mouseVelEma = 0;

  function moveMouse(dx, dy) {
    const { frame, viewport } = zoom;
    if (!frame || !viewport) return;
    const now = performance.now();
    const dist = Math.hypot(dx, dy);
    let g = 1;
    if (dist > 0) {
      const gapMs = mouseLastTs ? now - mouseLastTs : 0;
      mouseLastTs = now;
      if (gapMs > 80) {
        mouseVelEma = 0;
      } else if (gapMs > 0) {
        const dtMs = Math.max(4, Math.min(80, gapMs));
        const instSpeed = dist / dtMs;
        mouseVelEma = smoothSpeed(mouseVelEma, instSpeed);
      }
      g = mouseGain(frame.width, mouseVelEma);
    } else {
      mouseLastTs = now;
      mouseVelEma = 0;
    }
    state.pos = {
      x: clamp(state.pos.x + (dx * g) / frame.width),
      y: clamp(state.pos.y + (dy * g) / frame.height),
    };
    if (zoom.isZoomed && (dx || dy)) {
      const sx = frame.left + frame.width * state.pos.x;
      const sy = frame.top + frame.height * state.pos.y;
      const margin = Math.min(32, viewport.width * 0.12, viewport.height * 0.12);
      let bottom = viewport.bottom - margin;
      if (mouseDock && !mouseDock.hidden && !mouseDock.classList.contains('dock-hidden')) {
        if (!dockRect) dockRect = mouseDock.getBoundingClientRect();
        if (dockRect.height > 0) bottom = Math.max(viewport.top + margin, Math.min(bottom, dockRect.top - 28));
      }
      let panX = 0,
        panY = 0;
      if (sx < viewport.left + margin) panX = viewport.left + margin - sx;
      else if (sx > viewport.right - margin) panX = viewport.right - margin - sx;
      if (sy < viewport.top + margin) panY = viewport.top + margin - sy;
      else if (sy > bottom) panY = bottom - sy;
      if (panX || panY) zoom.panBy(panX, panY);
    }
    renderCursor();
    if ((dx || dy) && !touchCursor?.hidden) lens?.moved();
  }

  function center(touches) {
    let x = 0,
      y = 0;
    for (const t of touches) {
      x += t.clientX;
      y += t.clientY;
    }
    return { x: x / touches.length, y: y / touches.length };
  }

  function span(touches) {
    return Math.hypot(
      touches[1].clientX - touches[0].clientX,
      touches[1].clientY - touches[0].clientY,
    );
  }

  const EDGE_MARGIN = 40;
  const EDGE_MIN_SPEED = 140;
  const EDGE_MAX_SPEED = 360;
  let edgePanRaf = 0;
  let edgePanLastTs = 0;

  const INERTIA_FRICTION = 7.5;
  const SCROLL_INERTIA_FRICTION = 5.5;
  const INERTIA_MIN_SPEED = 140;
  const INERTIA_MAX_SPEED = 2800;
  const INERTIA_STOP_SPEED = 18;
  const INERTIA_CATCH_SPEED = 180;
  const INERTIA_MAX_IDLE_MS = 65;
  const INERTIA_BOUNCE_MIN = 220;
  const INERTIA_BOUNCE_CAP = 520;
  const PAIR_TAP_RADIUS = 12;
  const TOUCH_PRESS_MS = 420;
  const TOUCH_SLOP = 8;
  const TOUCH_PAIR_SLOP = 12;
  // Right after the second finger lands, a quick two-finger tap often spreads
  // or slides a little as the fingers land and lift; it only becomes a scroll
  // or a pinch past this much movement in that first moment.
  const TOUCH_PAIR_TAP_SLOP = 32;
  const TOUCH_PAIR_TAP_MS = 180;
  // Where the last one-finger tap was on the page (for the two-finger tap's ripple).
  let lastTapClient = null;
  const THUMB_ZOOM_WINDOW_MS = 150;
  const THUMB_ZOOM_RADIUS = 32;
  let inertiaRaf = 0;
  let inertiaKind = '';
  let inertiaLastTs = 0;
  let inertiaVx = 0;
  let inertiaVy = 0;
  let inertiaScrollX = 0.5;
  let inertiaScrollY = 0.5;
  let inertiaScrollScale = 1;
  let pendingTap = null;
  let pendingTapTimer = null;

  function clearPendingTap() {
    if (pendingTapTimer) {
      clearTimeout(pendingTapTimer);
      pendingTapTimer = null;
    }
    pendingTap = null;
  }

  // Immediate local sign that a tap was sent, where the finger was. It only
  // confirms the phone sent the click; the Mac's reaction comes with the
  // video. Used where no cursor is shown (touchscreen mode).
  let tapRipple = null;
  function showTapRipple(x, y, hold = false) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!tapRipple && !document.body?.append) return;
    if (!tapRipple) {
      tapRipple = document.createElement('div');
      tapRipple.className = 'tapRipple';
      tapRipple.setAttribute('aria-hidden', 'true');
      document.body.append(tapRipple);
    }
    tapRipple.style.left = x + 'px';
    tapRipple.style.top = y + 'px';
    const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    tapRipple.animate?.(
      hold
        // A ring that grows and stays a moment: held long enough, the word
        // gets selected on release, or drag now.
        ? [{ opacity: 0, transform: 'scale(0.7)' }, { opacity: 0.95, transform: 'scale(1.7)', offset: 0.35 }, { opacity: 0, transform: 'scale(1.8)' }]
        : [{ opacity: 0.9, transform: 'scale(0.55)' }, { opacity: 0, transform: 'scale(1.25)' }],
      { duration: still ? 1 : hold ? 520 : 260, easing: 'ease-out' },
    );
  }

  function emitPendingTap(tap, direct = false) {
    if (!tap || !tap.target) return;
    state.pos = tap.target;
    pulseCursorClick();
    pointer('move', 0, tap.mods, 0, direct, false);
    const button = tap.button ?? 0;
    // clicks: 2 sends a double click (the Mac counts quick clicks at one spot),
    // which selects the word there.
    for (let i = 0; i < (tap.clicks || 1); i += 1) {
      pointer('down', button, tap.mods, 0, direct, false);
      pointer('up', button, tap.mods, 0, direct, false);
    }
  }

  function flushPendingTap() {
    const tap = pendingTap;
    clearPendingTap();
    if (!tap || !tap.target) return;
    commitTap(tap, emitPendingTap);
  }

  function trackVelocity(g, dx, dy) {
    const now = performance.now();
    const dt = (now - g.velTs) / 1000;
    if (dt > 0.001) {
      const ivx = dx / dt;
      const ivy = dy / dt;
      g.lastSpeed = Math.hypot(ivx, ivy);
      if (dt > 0.08) {
        g.vx = ivx;
        g.vy = ivy;
      } else {
        const alpha = Math.min(1, dt / 0.03);
        g.vx = g.vx * (1 - alpha) + ivx * alpha;
        g.vy = g.vy * (1 - alpha) + ivy * alpha;
      }
      g.velTs = now;
    }
  }

  function stopPanInertia() {
    if (inertiaRaf) {
      cancelAnimationFrame(inertiaRaf);
      inertiaRaf = 0;
    }
    if (inertiaKind === 'scroll') clearPendingWheel();
    inertiaKind = '';
    inertiaLastTs = 0;
    inertiaVx = 0;
    inertiaVy = 0;
  }

  function stepPanInertia(ts) {
    inertiaRaf = 0;
    const beforeFrame = zoom.frame;
    if (!beforeFrame || (inertiaKind === 'pan' && !zoom.isZoomed && zoom.keyboardInset <= 0)) {
      stopPanInertia();
      return;
    }
    const dt = inertiaLastTs ? Math.max(0, (ts - inertiaLastTs) / 1000) : 1 / 60;
    inertiaLastTs = ts;
    if (dt > 0) {
      const friction = inertiaKind === 'scroll' ? SCROLL_INERTIA_FRICTION : INERTIA_FRICTION;
      const decay = Math.exp(-friction * dt);
      const scale = (1 - decay) / friction;
      const stepX = inertiaVx * scale;
      const stepY = inertiaVy * scale;
      if (inertiaKind === 'scroll') {
        if (Math.hypot(stepX, stepY) >= 0.05) {
          send({ type: 'wheel', touch: true, x: inertiaScrollX, y: inertiaScrollY, dx: -stepX * inertiaScrollScale, dy: -stepY * inertiaScrollScale, modifiers: modifiers() });
        }
      } else {
        const prevLeft = beforeFrame.left;
        const prevTop = beforeFrame.top;
        zoom.panBy(stepX, stepY);
        const afterFrame = zoom.frame;
        if (!afterFrame) {
          stopPanInertia();
          return;
        }
        if (Math.abs(stepX) > 0.05 && Math.abs(afterFrame.left - prevLeft) < 0.01) {
          const hitVx = inertiaVx;
          inertiaVx = 0;
          if (Math.abs(hitVx) >= INERTIA_BOUNCE_MIN && Math.abs(inertiaVy) < INERTIA_STOP_SPEED) {
            const impulse = Math.max(-INERTIA_BOUNCE_CAP, Math.min(INERTIA_BOUNCE_CAP, hitVx * 0.28));
            stopPanInertia();
            zoom.settle?.(impulse, 0);
            return;
          }
        }
        if (Math.abs(stepY) > 0.05 && Math.abs(afterFrame.top - prevTop) < 0.01) {
          const hitVy = inertiaVy;
          inertiaVy = 0;
          if (Math.abs(hitVy) >= INERTIA_BOUNCE_MIN && Math.abs(inertiaVx) < INERTIA_STOP_SPEED) {
            const impulse = Math.max(-INERTIA_BOUNCE_CAP, Math.min(INERTIA_BOUNCE_CAP, hitVy * 0.28));
            stopPanInertia();
            zoom.settle?.(0, impulse);
            return;
          }
        }
      }
      inertiaVx *= decay;
      inertiaVy *= decay;
    }
    if (Math.hypot(inertiaVx, inertiaVy) < INERTIA_STOP_SPEED) {
      stopPanInertia();
      return;
    }
    inertiaRaf = requestAnimationFrame(stepPanInertia);
  }

  function startInertia(kind, vx, vy, scrollScale = 1) {
    const speed = Math.hypot(vx, vy);
    if (speed < INERTIA_MIN_SPEED) return;
    if (kind === 'pan' && !zoom.isZoomed && zoom.keyboardInset <= 0) return;
    if (speed > INERTIA_MAX_SPEED) {
      const cap = INERTIA_MAX_SPEED / speed;
      vx *= cap;
      vy *= cap;
    }
    inertiaKind = kind;
    inertiaVx = vx;
    inertiaVy = vy;
    inertiaScrollX = state.pos.x;
    inertiaScrollY = state.pos.y;
    inertiaScrollScale = scrollScale;
    inertiaLastTs = 0;
    if (!inertiaRaf) inertiaRaf = requestAnimationFrame(stepPanInertia);
  }

  function edgeAxisVelocity(coord, low, high) {
    const distLow = coord - low;
    if (distLow < EDGE_MARGIN) {
      return EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * clamp(1 - distLow / EDGE_MARGIN);
    }
    const distHigh = high - coord;
    if (distHigh < EDGE_MARGIN) {
      return -(EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * clamp(1 - distHigh / EDGE_MARGIN));
    }
    return 0;
  }

  function stopEdgeAutoPan() {
    if (edgePanRaf) {
      cancelAnimationFrame(edgePanRaf);
      edgePanRaf = 0;
    }
    edgePanLastTs = 0;
  }

  function stepEdgeAutoPan(ts) {
    edgePanRaf = 0;
    if (!gesture || !gesture.direct || !gesture.drag || !zoom.isZoomed) {
      edgePanLastTs = 0;
      return;
    }
    const vp = zoom.viewport;
    const beforeFrame = zoom.frame;
    if (!vp || !beforeFrame) {
      edgePanLastTs = 0;
      return;
    }
    const vx = edgeAxisVelocity(gesture.last.x, vp.left, vp.left + vp.width);
    const vy = edgeAxisVelocity(gesture.last.y, vp.top, vp.top + vp.height);
    if (!vx && !vy) {
      edgePanLastTs = 0;
      return;
    }
    const dt = edgePanLastTs ? Math.min(0.05, Math.max(0, (ts - edgePanLastTs) / 1000)) : 1 / 60;
    edgePanLastTs = ts;
    if (dt > 0) {
      const prevLeft = beforeFrame.left;
      const prevTop = beforeFrame.top;
      zoom.panBy(vx * dt, vy * dt);
      const afterFrame = zoom.frame;
      if (
        afterFrame &&
        afterFrame.width > 0 &&
        afterFrame.height > 0 &&
        (Math.abs(afterFrame.left - prevLeft) > 0.01 || Math.abs(afterFrame.top - prevTop) > 0.01)
      ) {
        state.pos.x = clamp((gesture.last.x - afterFrame.left) / afterFrame.width);
        state.pos.y = clamp((gesture.last.y - afterFrame.top) / afterFrame.height);
        pointer('move', 0, modifiers());
      }
    }
    edgePanRaf = requestAnimationFrame(stepEdgeAutoPan);
  }

  function updateEdgeAutoPan() {
    if (!gesture || !gesture.direct || !gesture.drag || !zoom.isZoomed || !zoom.viewport) {
      stopEdgeAutoPan();
      return;
    }
    const vp = zoom.viewport;
    const vx = edgeAxisVelocity(gesture.last.x, vp.left, vp.left + vp.width);
    const vy = edgeAxisVelocity(gesture.last.y, vp.top, vp.top + vp.height);
    if (!vx && !vy) {
      stopEdgeAutoPan();
      return;
    }
    if (!edgePanRaf) {
      edgePanLastTs = 0;
      edgePanRaf = requestAnimationFrame(stepEdgeAutoPan);
    }
  }

  function pressGestureButton(button, mods) {
    if (gesture.direct) {
      state.pos = gesture.target;
      pointer('move', 0, mods);
    }
    pointer('down', button, mods);
  }

  function clickGesture(button) {
    if (gesture.direct && !gesture.target) return;
    const mods = modifiers();
    pulseCursorClick();
    pressGestureButton(button, mods);
    pointer('up', button, mods);
  }

  function endDrag() {
    stopEdgeAutoPan();
    if (gesture?.drag) {
      pointer('up', 0, modifiers());
      gesture.drag = false;
    }
    clearTimeout(holdTimer);
  }


  // Touchscreen mode interprets the gesture before sending any button-down.
  // In particular, a swipe must never become a desktop selection drag.
  function startTouchscreen(g, touches) {
    g.target = pointAt(g.start.x, g.start.y);
    const scale = touchScrollScale();
    g.scrollScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    if (g.count >= 2) {
      g.kind = 'touchPair';
      g.span = span(touches);
      g.startSpan = g.span;
      g.pairAt = performance.now();
      // The cursor stays where the last tap left it: a two-finger tap
      // anywhere right-clicks there.
      if (g.restPos) state.pos = g.restPos;
      return;
    }
    if (g.target) state.pos = g.target;
    g.kind = 'touchPress';
    if (!g.target) return;
    holdTimer = setTimeout(() => {
      if (gesture !== g || g.kind !== 'touchPress' || state.buttons) return;
      g.kind = 'touchHold';
      showTapRipple(g.start.x, g.start.y, true);
      try { navigator.vibrate?.(10); } catch {}
    }, TOUCH_PRESS_MS);
  }

  // Three fingers, like a Mac trackpad: swipe left or right switches the
  // Mac's desktop (Space), up opens Mission Control, down shows the app's
  // windows (Control + an arrow key, the Mac's own shortcuts). Only on a Mac
  // host, at normal size and with the keyboard down: zoomed in, or with the
  // keyboard up (push up), three fingers still move the picture.
  const SWIPE3_DISTANCE = 64;
  function swipe3Allowed() {
    return remoteMagnify() && !zoom.isZoomed && !zoom.keyboardOpen;
  }
  function swipe3Move(g, p) {
    if (g.kind !== 'swipe3') return;
    const dx = p.x - g.start.x;
    const dy = p.y - g.start.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE3_DISTANCE) return;
    const arrow = Math.abs(dx) >= Math.abs(dy)
      ? (dx < 0 ? 'ArrowRight' : 'ArrowLeft') // fingers left: the next desktop on the right
      : (dy < 0 ? 'ArrowUp' : 'ArrowDown');
    g.kind = 'swipe3Done'; // once per gesture
    enqueue(() => {
      emitKey('down', 'ControlLeft', 0);
      emitKey('down', arrow, 0);
      emitKey('up', arrow, 0);
      emitKey('up', 'ControlLeft', 0);
    });
    try { navigator.vibrate?.(10); } catch {}
  }

  function finishTouchMagnify(g, emitWire = true) {
    if (g?.kind !== 'touchMagnify') return;
    if (emitWire) send({ type: 'magnify', phase: 'end', ...g.magnifyPoint, amount: 0 });
    g.kind = 'touchFinished';
  }

  function moveTouchscreen(g, touches, p, dx, dy) {
    if (g.count >= 2) {
      const distance = span(touches);
      if (g.kind === 'touchPair') {
        const spread = Math.abs(distance - g.startSpan);
        const travel = Math.hypot(p.x - g.start.x, p.y - g.start.y);
        const slop = performance.now() - g.pairAt < TOUCH_PAIR_TAP_MS ? TOUCH_PAIR_TAP_SLOP : TOUCH_PAIR_SLOP;
        if (Math.max(spread, travel) < slop) return;
        const pinch = spread >= travel * 0.7 && spread >= 10;
        if (pinch && g.count === 2 && g.target && remoteMagnify()) {
          g.kind = 'touchMagnify';
          g.magnifyPoint = g.target;
          send({ type: 'magnify', phase: 'begin', ...g.magnifyPoint, amount: 0 });
        } else if (pinch) {
          g.kind = 'pinch';
          g.pinchStartScale = zoom.scale;
          g.pinchStartSpan = g.startSpan;
        } else if (g.count >= 3 && swipe3Allowed()) {
          g.kind = 'swipe3';
        } else if (g.count >= 3 || zoom.isZoomed) {
          g.kind = 'pan';
        } else if (g.target) {
          g.kind = 'scroll';
        } else {
          g.kind = 'touchFinished';
        }
      }
      if (g.kind === 'touchMagnify' && g.span > 0 && distance > 0) {
        const amount = distance / g.span - 1;
        if (Number.isFinite(amount) && amount) {
          send({ type: 'magnify', phase: 'change', ...g.magnifyPoint, amount });
        }
      } else if (g.kind === 'pinch' && g.pinchStartSpan > 0) {
        zoom.zoomAt(g.pinchStartScale * distance / g.pinchStartSpan, g.last, p, true);
      } else if (g.kind === 'scroll') {
        send({ type: 'wheel', touch: true, ...g.target, dx: -dx * g.scrollScale, dy: -dy * g.scrollScale, modifiers: modifiers() });
        trackVelocity(g, dx, dy);
      } else if (g.kind === 'pan') {
        zoom.panBy(dx, dy);
      } else if (g.kind === 'swipe3') {
        swipe3Move(g, p);
      }
      g.span = distance;
    } else {
      if (!g.target) return;
      if (g.kind === 'touchPress' || g.kind === 'touchHold') {
        if (Math.hypot(p.x - g.start.x, p.y - g.start.y) < TOUCH_SLOP) return;
        clearTimeout(holdTimer);
        if (g.kind === 'touchHold') {
          g.kind = 'touchDrag';
          g.drag = true;
          state.pos = g.target;
          pointer('move', 0, modifiers());
          pointer('down', 0, modifiers());
        } else {
          g.kind = 'scroll';
        }
      }
      if (g.kind === 'scroll') {
        send({ type: 'wheel', touch: true, ...g.target, dx: -dx * g.scrollScale, dy: -dy * g.scrollScale, modifiers: modifiers() });
        trackVelocity(g, dx, dy);
      } else if (g.kind === 'touchDrag') {
        const next = pointAt(p.x, p.y, true);
        if (next) state.pos = next;
        pointer('move', 0, modifiers());
      }
    }
    g.moved = true;
    g.last = p;
    if (g.drag) updateEdgeAutoPan();
  }

  function finishTouchscreen(g, remaining) {
    if (g.drag) {
      endDrag();
    } else if (g.kind === 'touchMagnify') {
      finishTouchMagnify(g);
    } else if (g.kind === 'pinch' || g.kind === 'pan') {
      zoom.settle?.();
    } else if (remaining === 0 && g.kind === 'scroll') {
      if (g.lastSpeed >= INERTIA_MIN_SPEED && performance.now() - g.velTs <= INERTIA_MAX_IDLE_MS) {
        state.pos = g.target;
        startInertia('scroll', g.vx, g.vy, g.scrollScale);
      }
    } else if (remaining === 0 && g.target && !g.caughtInertia && g.kind === 'touchPress') {
      lastTapClient = { x: g.start.x, y: g.start.y };
      showTapRipple(g.start.x, g.start.y);
      softKb.resetSoftKeyboardBuffer();
      commitTap({ target: g.target, mods: modifiers(), button: 0 }, emitPendingTap);
    } else if (remaining === 0 && g.target && !g.caughtInertia && g.kind === 'touchHold') {
      // Long press, as on a phone: select the word under the finger (a
      // double click). Long press and drag still selects a range.
      lastTapClient = { x: g.start.x, y: g.start.y };
      showTapRipple(g.start.x, g.start.y);
      softKb.resetSoftKeyboardBuffer();
      commitTap({ target: g.target, mods: modifiers(), button: 0, clicks: 2 }, emitPendingTap);
    } else if (g.kind === 'touchPair' && g.pairTap && !g.caughtInertia && (g.restPos || g.target)) {
      // Two-finger tap anywhere: right click where the cursor is (where the
      // last tap left it), so the fingers needn't cover what they open.
      const ripple = g.restPos && g.restClient ? g.restClient : g.start;
      showTapRipple(ripple.x, ripple.y);
      softKb.resetSoftKeyboardBuffer();
      commitTap({ target: g.restPos || g.target, mods: modifiers(), button: 2 }, emitPendingTap);
    }
    // Do not reinterpret the one finger left after a multi-touch gesture as a tap.
    gesture = null;
  }

  let ignoring = false;
  stage.addEventListener(
    'touchstart',
    (event) => {
      if (!touchViewer || !zoom.frame) return;
      if (hardwarePointer) {
        hardwarePointer = false;
        renderCursor();
      }
      if (event.cancelable) event.preventDefault();
      // This touch closed a menu or a panel: that is all it does, until every
      // finger is up again.
      if (takeDismissTap()) ignoring = true;
      if (ignoring) return;
      // A touch on a fling that is still visibly moving only stops it (no
      // click). On its slow tail (under INERTIA_CATCH_SPEED, about the last
      // 0.4 s) the touch is a normal tap again: the remote picture lags, so
      // the page often looks still there and a swallowed tap reads as a
      // missed click. Touchscreen mode used to swallow taps for the whole
      // fling (up to about 0.9 s).
      const caughtInertia = Boolean(inertiaRaf && Math.hypot(inertiaVx, inertiaVy) >= INERTIA_CATCH_SPEED);
      stopPanInertia();
      zoom.stopSettle?.();
      const prior = gesture;
      endDrag();
      finishTouchMagnify(gesture);
      const touches = event.targetTouches;
      const count = touches.length;
      if (!count) return;
      const p = center(touches);
      const touchscreen = mode() === 'touchscreen' && !state.buttons;
      const direct = (mode() === 'direct' || touchscreen) && !state.buttons;
      const now = performance.now();
      const zoomArm = Boolean(
        direct && !touchscreen &&
        count === 1 &&
        !caughtInertia &&
        pendingTap &&
        Math.hypot(p.x - pendingTap.x, p.y - pendingTap.y) <= THUMB_ZOOM_RADIUS,
      );
      if (zoomArm) {
        clearTimeout(pendingTapTimer);
        pendingTapTimer = null;
      } else if (pendingTap) {
        flushPendingTap();
      }
      if (document.activeElement !== softKeyboard) stage.focus({ preventScroll: true });
      gesture = {
        count,
        last: p,
        start: p,
        direct,
        touchscreen,
        moved: false,
        startedAt: prior?.startedAt ?? now,
        swiped: false,
        drag: false,
        holdReady: false,
        caughtInertia,
        zoomArm,
        zoomAnchor: null,
        zoomStartScale: 1,
        zoomStartY: p.y,
        vx: 0,
        vy: 0,
        lastSpeed: 0,
        velTs: now,
        // A two-finger tap: both fingers came down together, or the second
        // joined a plain press (not a drag, a hold or a scroll).
        pairTap: touchscreen && count === 2 &&
          (!prior || (prior.touchscreen && prior.kind === 'touchPress' && !prior.moved)),
        // Where the cursor was before this gesture (a second finger joining a
        // press keeps the first finger's record).
        restPos: prior?.touchscreen && prior.kind === 'touchPress' && !prior.moved && count === 2
          ? prior.restPos : (state.pos ? { ...state.pos } : null),
        restClient: prior?.touchscreen && prior.kind === 'touchPress' && !prior.moved && count === 2
          ? prior.restClient : lastTapClient,
      };
      if (touchscreen) {
        startTouchscreen(gesture, touches);
        return;
      }
      if (count >= 3) {
        gesture.kind = 'pan';
      } else if (count === 2) {
        gesture.kind = 'pair';
        gesture.startSpan = span(touches);
        gesture.moved = Boolean(prior && (
          prior.count > 1 || prior.holdReady || prior.drag || prior.swiped ||
          (prior.moved && now - prior.startedAt >= 200)
        ));
        if (prior?.holdReady) renderCursor();
        gesture.target = direct ? pointAt(p.x, p.y) : state.pos;
        if (gesture.target) state.pos = gesture.target;
      } else {
        if (direct) {
          gesture.target = pointAt(p.x, p.y);
          if (!gesture.target) return;
          state.pos = gesture.target;
        } else {
          moveMouse(0, 0);
          pointer('move', 0, modifiers());
          if (state.buttons) return;
        }
        holdTimer = setTimeout(() => {
          if (gesture.moved || state.buttons) return;
          gesture.holdReady = true;
          gesture.zoomArm = false;
          clearPendingTap();
          renderCursor();
          try { navigator.vibrate?.(4); } catch {}
        }, direct ? 380 : 480);
      }
    },
    { passive: false },
  );

  stage.addEventListener(
    'touchmove',
    (event) => {
      if (!gesture || !zoom.frame) return;
      if (event.cancelable) event.preventDefault();
      const g = gesture;
      const touches = event.targetTouches;
      if (touches.length !== g.count) {
        stopEdgeAutoPan();
        return;
      }
      const p = center(touches);
      const dx = p.x - g.last.x,
        dy = p.y - g.last.y;
      const travel = Math.hypot(dx, dy);
      if (g.touchscreen) {
        moveTouchscreen(g, touches, p, dx, dy);
        return;
      }
      if (g.count === 2) {
        const distance = span(touches);
        if (g.kind === 'pair') {
          const totalSpread = Math.abs(distance - g.startSpan);
          const totalTravel = Math.hypot(p.x - g.start.x, p.y - g.start.y);
          if (Math.max(totalSpread, totalTravel) < PAIR_TAP_RADIUS) return;
          // Lock once using cumulative motion: spread zooms, parallel motion scrolls.
          g.kind = totalSpread >= totalTravel * 0.7 && totalSpread >= 10 ? 'pinch' : 'scroll';
          if (g.kind === 'pinch') {
            g.pinchStartScale = zoom.scale;
            g.pinchStartSpan = distance;
          }
        }
        if (g.kind === 'pinch') {
          if (g.pinchStartSpan > 0) zoom.zoomAt((g.pinchStartScale * distance) / g.pinchStartSpan, g.last, p, true);
          if (!g.direct) {
            clampCursorToViewport();
          }
        } else {
          send({ type: 'wheel', touch: true, ...state.pos, dx: -dx, dy: -dy, modifiers: modifiers() });
          trackVelocity(g, dx, dy);
        }
      } else {
        if (!g.moved && travel < (g.count === 1 ? 5 : 3)) return;
        if (!g.moved) clearTimeout(holdTimer);
        if (g.count === 1 && !g.swiped) g.swiped = Math.hypot(p.x - g.start.x, p.y - g.start.y) >= PAIR_TAP_RADIUS;
        if (g.holdReady) {
          g.holdReady = false;
          g.drag = true;
          pressGestureButton(0, modifiers());
        }
        if (g.zoomArm) {
          const totalDx = p.x - g.start.x;
          const totalDy = p.y - g.start.y;
          if (Math.hypot(totalDx, totalDy) < 8) return;
          g.zoomArm = false;
          if (Math.abs(totalDy) >= Math.abs(totalDx) * 0.7) {
            clearPendingTap();
            const f = zoom.frame;
            g.kind = 'oneHandZoom';
            g.zoomAnchor = g.target
              ? g.start
              : { x: f.left + f.width / 2, y: f.top + f.height / 2 };
            g.zoomStartScale = zoom.scale;
            g.zoomStartY = p.y;
          } else {
            flushPendingTap();
          }
        }
        if (g.kind === 'oneHandZoom') {
          const requested = g.zoomStartScale * Math.exp((p.y - g.zoomStartY) / 150);
          zoom.zoomAt(requested, g.zoomAnchor, g.zoomAnchor, true);
          g.moved = true;
          g.last = p;
          return;
        }
        if (g.count >= 3 && (g.kind === 'swipe3' || g.kind === 'swipe3Done' || (g.kind === 'pan' && !g.moved && swipe3Allowed()))) {
          if (g.kind === 'pan') g.kind = 'swipe3';
          swipe3Move(g, p);
          g.moved = true;
          g.last = p;
          return;
        }
        if (g.kind === 'pan' || (g.direct && !g.drag)) {
          zoom.panBy(dx, dy, g.direct && g.count === 1);
          if (g.direct && g.count === 1) trackVelocity(g, dx, dy);
        } else {
          if (g.direct) {
            const next = pointAt(p.x, p.y, true);
            if (next) state.pos = next;
          } else {
            moveMouse(dx, dy);
          }
          pointer('move', 0, modifiers());
        }
      }
      g.moved = true;
      g.last = p;
      if (g.direct && g.drag) updateEdgeAutoPan();
    },
    { passive: false },
  );

  stage.addEventListener(
    'touchend',
    (event) => {
      if (!event.targetTouches.length) ignoring = false;
      if (!gesture) return;
      if (event.cancelable) event.preventDefault();
      stopEdgeAutoPan();
      clearTimeout(holdTimer);
      if (gesture.touchscreen) {
        finishTouchscreen(gesture, event.targetTouches.length);
        return;
      }
      if (event.targetTouches.length) return;
      if (gesture.drag) endDrag();
      else if (gesture.kind === 'oneHandZoom') {
        zoom.settle?.();
      } else if (gesture.kind === 'pinch' || gesture.kind === 'pan') {
        zoom.settle?.();
        if (!gesture.direct) {
          clampCursorToViewport();
          pointer('move', 0, modifiers());
        }
      } else if (gesture.holdReady || (!gesture.moved && !gesture.caughtInertia)) {
        if (gesture.holdReady || gesture.kind === 'pair') {
          gesture.holdReady = false;
          if (gesture.kind !== 'pair' || performance.now() - gesture.startedAt < 600) clickGesture(2);
        } else if (gesture.direct) {
          if (gesture.zoomArm) {
            flushPendingTap();
            clickGesture(0);
          } else {
            softKb.resetSoftKeyboardBuffer();
            pendingTap = {
              target: gesture.target,
              mods: modifiers(),
              x: gesture.start.x,
              y: gesture.start.y,
            };
            pendingTapTimer = setTimeout(flushPendingTap, THUMB_ZOOM_WINDOW_MS);
          }
        } else {
          clickGesture(0);
        }
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      } else if (gesture.kind === 'scroll' && gesture.moved) {
        if (
          gesture.lastSpeed >= INERTIA_MIN_SPEED &&
          performance.now() - gesture.velTs <= INERTIA_MAX_IDLE_MS
        ) {
          startInertia('scroll', gesture.vx, gesture.vy);
        }
      } else if (gesture.direct && !gesture.drag && gesture.count === 1 && gesture.moved) {
        if (zoom.isOutOfBounds?.()) {
          zoom.settle?.();
        } else if (
          gesture.lastSpeed >= INERTIA_MIN_SPEED &&
          performance.now() - gesture.velTs <= INERTIA_MAX_IDLE_MS
        ) {
          startInertia('pan', gesture.vx, gesture.vy);
        }
      } else {
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      }
      gesture = null;
    },
    { passive: false },
  );

  stage.addEventListener('touchcancel', () => {
    ignoring = false;
    clearPendingTap();
    stopPanInertia();
    zoom.settle?.();
    endDrag();
    finishTouchMagnify(gesture);
    gesture = null;
    renderCursor();
  });

  const softKb = installSoftKeyboard({
    stage,
    touchViewer,
    softKeyboard,
    latched,
    modifiers,
    send,
    transmit,
    emitKey,
    enqueue,
    paste,
    keyTap,
    clearLatched,
    consumeLatched,
    releaseLatchedCodes,
    onBeforePaste,
    onRemoteClipboardAction,
    pasteModifier,
    onHardwareKey,
    onProxyBlur,
    isCapturingPaste,
  });

  return {
    renderCursor,
    updateHudAvoidance,
    clearHudAvoidance: () => statsHud?.classList.remove('cursor-near'),
    moveMouse,
    flushPendingTap,
    cancelGesture(emitWire = true) {
      finishTouchMagnify(gesture, emitWire);
      clearPendingTap();
      mouseLastTs = 0;
      mouseVelEma = 0;
      stopPanInertia();
      zoom.stopSettle?.();
      stopEdgeAutoPan();
      clearTimeout(holdTimer);
      gesture = null;
      renderCursor();
    },
    isTouchGestureActive: () => Boolean(gesture),
    ...softKb,
  };
}

// A screen button that works like a key: the Mac's key goes down when a
// finger lands on it and up when the finger leaves, so a tap is a tap and a
// long press is a long press (push-to-talk, for one).

/**
 * Wires the button. `press` presses the key and returns its release.
 *
 * `wait` gives the milliseconds to wait before pressing (0: at once), for a
 * button in a row that scrolls: a finger that moves away in that time is
 * scrolling and presses nothing, a finger that lifts has tapped.
 * `onSlide` gets how far the finger has moved sideways while it holds.
 */
export function installHoldKey(button, { press, onPress = () => {}, wait = () => 0, onSlide = null }) {
  let release = null; // set while the key is down
  let finger = null; // the pointer on the button
  let timer = 0;
  let touchedAt = -Infinity; // when a finger or the mouse last used it
  const down = () => {
    timer = 0;
    release = press() || (() => {});
    button.classList.add('held');
    button.setAttribute('aria-pressed', 'true');
    onPress();
  };
  const up = () => {
    clearTimeout(timer);
    timer = 0;
    if (finger) touchedAt = performance.now();
    finger = null;
    if (!release) return;
    const done = release;
    release = null;
    done();
    button.classList.remove('held');
    button.setAttribute('aria-pressed', 'false');
  };
  button.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (finger) return;
    finger = { id: e.pointerId, x: e.clientX, y: e.clientY };
    try { button.setPointerCapture?.(e.pointerId); } catch {}
    const ms = e.pointerType === 'mouse' ? 0 : wait();
    if (ms > 0) timer = setTimeout(down, ms);
    else down();
  });
  button.addEventListener('pointermove', (e) => {
    if (!finger || e.pointerId !== finger.id) return;
    const dx = e.clientX - finger.x;
    if (timer && Math.hypot(dx, e.clientY - finger.y) > 8) up();
    else if (release) onSlide?.(dx);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, (e) => {
      if (!finger || e.pointerId !== finger.id) return;
      // Lifted before the wait was over: a tap.
      if (timer && type === 'pointerup') {
        clearTimeout(timer);
        down();
      }
      up();
    });
  }
  // While the key is down the row must not scroll away from under the finger.
  button.addEventListener('touchmove', (e) => {
    if (release && e.cancelable) e.preventDefault();
  }, { passive: false });
  // No click, menu or text selection from the long press.
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    // A screen reader or keyboard clicks without a pointer. (The click some
    // browsers send after a touch looks the same: that one has had its turn.)
    if (e.detail === 0 && !release && performance.now() - touchedAt > 700) press()?.();
  });
  button.addEventListener('contextmenu', (e) => e.preventDefault());
  globalThis.document?.addEventListener('visibilitychange', () => {
    if (globalThis.document.visibilityState === 'hidden') up();
  });
  globalThis.addEventListener?.('pagehide', up);
  return { release: up, get held() { return release != null; } };
}

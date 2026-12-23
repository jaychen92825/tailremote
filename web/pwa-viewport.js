// Home Screen web app (iOS, and installed apps on Android): after switching back from another app, WebKit
// sometimes lays the page out in a viewport shorter than the screen (by about
// the status bar's height) and keeps it that way, so the whole picture gets
// smaller. This is a WebKit bug (https://bugs.webkit.org/show_bug.cgi?id=313800);
// hiding and showing a full-height element makes WebKit measure the viewport
// again, which brings the full height back in the cases where that works.
//
// The tallest height seen for each width is remembered; with the page drawn
// edge to edge (viewport-fit=cover, black-translucent status bar), a page as
// wide as the screen should also be as tall as it. When the page comes
// back to the front, or the viewport shrinks while no keyboard is open, and the
// height is short of that, the viewer is flipped once, then checked again.

const SLACK = 4;

// Whether the viewport looks shrunk by the bug: a standalone app, no keyboard,
// and a height clearly short of the tallest seen at this width.
// The height a full-screen page of this width should have, from the screen
// size, or 0 when the page isn't as wide as the screen (split view).
export function screenHeightFor(width, screen) {
  const a = Math.round(Number(screen?.width) || 0);
  const b = Math.round(Number(screen?.height) || 0);
  if (!(a > 0 && b > 0)) return 0;
  const short = Math.min(a, b), long = Math.max(a, b);
  if (width === short) return long;
  if (width === long) return short;
  return 0;
}

export function viewportShrunk({ standalone, width, height, tallest, keyboardOpen }) {
  if (!standalone || keyboardOpen) return false;
  if (!(width > 0 && height > 0 && tallest > 0)) return false;
  return height < tallest - SLACK;
}

export function installPwaViewport({
  win = globalThis.window,
  doc = globalThis.document,
  element,
  keyboardOpen = () => false,
  onFixed = () => {},
} = {}) {
  if (!win || !doc || !element) return { check() {} };
  const standalone = Boolean(win.navigator?.standalone) ||
    Boolean(win.matchMedia?.('(display-mode: standalone)').matches);
  if (!standalone) return { check() {} };
  // On iOS the page is drawn edge to edge, so a full-width page should be as
  // tall as the screen. Android keeps the system bars out of the page, so
  // there only the tallest height seen counts.
  const ios = /iP(hone|ad|od)/.test(win.navigator?.userAgent || '') ||
    (win.navigator?.platform === 'MacIntel' && win.navigator?.maxTouchPoints > 1);
  const tallest = new Map(); // width -> tallest height
  const size = () => ({ width: Math.round(win.innerWidth || 0), height: Math.round(win.innerHeight || 0) });

  function remember() {
    const { width, height } = size();
    if (!(width > 0 && height > 0) || keyboardOpen()) return;
    if (height > (tallest.get(width) || 0)) tallest.set(width, height);
  }

  function shrunk() {
    const { width, height } = size();
    const best = Math.max(tallest.get(width) || 0, ios ? screenHeightFor(width, win.screen) : 0);
    return viewportShrunk({ standalone, width, height, tallest: best, keyboardOpen: keyboardOpen() });
  }

  function flip() {
    const before = element.style.display;
    element.style.display = 'none';
    void element.offsetHeight; // force WebKit to lay out without it
    element.style.display = before;
    void element.offsetHeight;
    win.scrollTo?.(0, 0);
  }

  let timers = [];
  let selfResize = false;
  function check() {
    for (const id of timers) clearTimeout(id);
    timers = [];
    // iOS reports the size a little after the page shows again, sometimes
    // well after.
    for (const delay of [150, 700, 1500]) {
      timers.push(setTimeout(() => {
        if (doc.visibilityState === 'hidden') return;
        if (!shrunk()) {
          remember();
          return;
        }
        flip();
        setTimeout(() => {
          // Let everything that sizes itself on resize (the picture, the key
          // bar) measure again, even if WebKit didn't send a resize.
          selfResize = true;
          try { win.dispatchEvent?.(new win.Event('resize')); } finally { selfResize = false; }
          remember();
          if (!shrunk()) onFixed();
        }, 120);
      }, delay));
    }
  }

  remember();
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'visible') check();
  });
  win.addEventListener('pageshow', check);
  win.addEventListener('resize', () => {
    if (selfResize) return;
    if (shrunk()) check();
    else remember();
  });
  win.screen?.orientation?.addEventListener?.('change', check);
  return { check };
}

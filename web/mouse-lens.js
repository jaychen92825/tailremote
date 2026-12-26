// A magnifier for mouse mode on touch screens: while the pointer moves, a
// round window shows what is under its tip, enlarged, with the tip in the
// middle. For small buttons, text edges and window corners on a Mac screen
// that is shown much smaller than it is. On by default; the app manager's
// Settings turn it off, kept in localStorage.
//
// It stays away from the pointer: right next to it, it covered the very menu
// the pointer was in. It sits outside the picture where there is room, or in
// a corner, and changes corners when the pointer or a menu comes near.
//
// It is drawn from the picture already on the page, so it costs no network
// and shows the Mac's own pixels, which a small picture has more of than the
// phone can show.

import { localStore } from './api.js';

export const LENS_PREF = 'tailremote.mouseLens';
const LINGER_MS = 1600;

export function mouseLensEnabled(storage = localStore()) {
  try {
    return storage?.getItem(LENS_PREF) !== 'off';
  } catch {
    return true;
  }
}

export function setMouseLensEnabled(on, storage = localStore()) {
  try {
    storage?.setItem(LENS_PREF, on ? 'on' : 'off');
  } catch {}
  globalThis.dispatchEvent?.(new Event('tailremote:mouselens'));
}

const between = (n, low, high) => Math.max(low, Math.min(high, n));

/** Diameter in CSS pixels for a picture area of this size. */
export function lensSize(width, height) {
  return Math.round(between(Math.min(width, height) * 0.33, 120, 176));
}

/**
 * How much to enlarge: enough for one Mac point to be 1.5 CSS pixels, so
 * controls come out larger than on the Mac itself. 0 when the picture is
 * already zoomed in that far and a magnifier would only be in the way.
 */
export function lensZoom(cssPerPoint) {
  if (!(cssPerPoint > 0)) return 3;
  if (cssPerPoint >= 1.8) return 0;
  return between(1.5 / cssPerPoint, 2, 5);
}

const EDGE = 8;

/**
 * Where a menu that belongs to this point can be, in CSS pixels: mostly below
 * and to the right, but menus also open upwards or to the left. perPoint: CSS
 * pixels per Mac point.
 */
export function menuArea({ x, y }, { width, height, perPoint }) {
  const w = between(300 * perPoint, 110, width * 0.55);
  const h = between(460 * perPoint, 150, height * 0.6);
  return { left: x - w * 0.35, right: x + w * 0.65, top: y - h * 0.35, bottom: y + h * 0.65 };
}

const shared = (a, b) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/**
 * Where the window goes.
 * - Next to the picture, moving along with the pointer, when a black border
 *   around the picture has room: it covers nothing there.
 * - Otherwise in the corner where it covers least of what is around the tip
 *   and around the last click (a menu opened there stays readable while the
 *   pointer moves through it). It stays in its corner while that is out of
 *   the way, and is never over the tip. Top corners first: the hand and the
 *   on-screen mouse are at the bottom.
 * picture: its edges; dock: height kept free at the bottom; spot: the last
 * answer's.
 */
export function placeLens({ x, y, size, width, height, picture, perPoint = 0.5, click = null, spot = null, safeTop = 0, dock = 0 }) {
  const r = size / 2;
  const need = size + 2 * EDGE;
  const top = safeTop + EDGE + r;
  const bottom = Math.max(top, height - dock - EDGE - r);
  const alongX = between(x, r + EDGE, Math.max(r + EDGE, width - r - EDGE));
  const alongY = between(y, top, bottom);
  if (picture) {
    const free = {
      above: picture.top - safeTop >= need && { cx: alongX, cy: picture.top - EDGE - r },
      left: picture.left >= need && { cx: picture.left - EDGE - r, cy: alongY },
      right: width - picture.right >= need && { cx: picture.right + EDGE + r, cy: alongY },
    };
    const name = free[spot] ? spot : ['above', 'left', 'right'].find((key) => free[key]);
    if (name) return { spot: name, docked: false, ...free[name] };
  }
  const around = [menuArea({ x, y }, { width, height, perPoint })];
  if (click) {
    // Only while the pointer is still about there: in that menu, or in one
    // that opened from it.
    const area = menuArea(click, { width, height, perPoint });
    const w = (area.right - area.left) / 2;
    const h = (area.bottom - area.top) / 2;
    if (x > area.left - w && x < area.right + w && y > area.top - h && y < area.bottom + h) around.push(area);
  }
  const corners = {
    topLeft: { cx: r + EDGE, cy: top },
    topRight: { cx: width - r - EDGE, cy: top },
    bottomLeft: { cx: r + EDGE, cy: bottom },
    bottomRight: { cx: width - r - EDGE, cy: bottom },
  };
  // How much is in the way: 1 is a window full of what the pointer is at.
  const cost = (name) => {
    const { cx, cy } = corners[name];
    const box = { left: cx - r, right: cx + r, top: cy - r, bottom: cy + r };
    const near = Math.hypot(x - cx, y - cy) < r + 26 ? 10 : 0;
    const low = name.startsWith('bottom') ? 0.3 : 0;
    return near + low + around.reduce((sum, area) => sum + shared(area, box), 0) / (size * size);
  };
  const best = Object.keys(corners).reduce((a, b) => (cost(b) < cost(a) - 1e-6 ? b : a));
  // Worth moving only if it is in the way here and clearly less so there.
  const stay = corners[spot] && (cost(spot) < 0.12 || cost(spot) - cost(best) < 0.12);
  const name = stay ? spot : best;
  return { spot: name, docked: true, ...corners[name] };
}

/**
 * Which part of the picture to draw where, with the tip in the middle. Cut at
 * the picture's edges by hand: browsers disagree about source areas that
 * reach outside a video.
 */
export function lensCrop({ pos, size, zoom, frameWidth, frameHeight, videoWidth, videoHeight }) {
  const sw = (size / zoom / frameWidth) * videoWidth;
  const sh = (size / zoom / frameHeight) * videoHeight;
  const sx = pos.x * videoWidth - sw / 2;
  const sy = pos.y * videoHeight - sh / 2;
  const left = Math.max(0, sx);
  const top = Math.max(0, sy);
  const right = Math.min(videoWidth, sx + sw);
  const bottom = Math.min(videoHeight, sy + sh);
  if (!(right > left && bottom > top)) return null;
  // Destination as fractions of the window.
  return {
    sx: left, sy: top, sw: right - left, sh: bottom - top,
    dx: (left - sx) / sw, dy: (top - sy) / sh, dw: (right - left) / sw, dh: (bottom - top) / sh,
  };
}

export function installMouseLens({ stage, video, zoom, touchCursor, getDisplay }) {
  let enabled = mouseLensEnabled();
  let root = null;
  let canvas = null;
  let context = null;
  let pointer = null;
  let shape = null;
  let at = null; // { x, y, pos, held }
  let shown = false;
  let spot = null;
  let click = null; // where the button last went down: a menu may be open there
  let safeTop = 0;
  let dock = 0;
  let size = 0;
  let lingerTimer = 0;
  let frameRequest = 0;
  let videoRequest = 0;

  window.addEventListener('tailremote:mouselens', () => {
    enabled = mouseLensEnabled();
    if (!enabled) hide();
  });

  function build() {
    root = document.createElement('div');
    root.id = 'mouseLens';
    root.setAttribute('aria-hidden', 'true');
    canvas = document.createElement('canvas');
    pointer = document.createElement('div');
    pointer.className = 'lensPointer';
    root.append(canvas, pointer);
    stage.append(root);
    // Opaque: the corners of the picture's edge show as black.
    context = canvas.getContext('2d', { alpha: false });
  }

  function copyPointer() {
    const key = touchCursor?.dataset.shape || 'default';
    if (key === shape) return;
    shape = key;
    const svg = touchCursor?.querySelector('svg');
    pointer.replaceChildren(...(svg ? [svg.cloneNode(true)] : []));
    for (const name of ['--cx', '--cy']) {
      pointer.style.setProperty(name, touchCursor?.style.getPropertyValue(name) || '');
    }
  }

  function draw() {
    frameRequest = 0;
    const { frame, viewport } = zoom;
    if (!shown || !at || !frame || !viewport) return;
    const points = getDisplay?.()?.width;
    const perPoint = points > 0 ? frame.width / points : 0;
    const times = lensZoom(perPoint);
    if (!times || !video.videoWidth) return hide();
    const nextSize = lensSize(viewport.width, viewport.height);
    const scale = between(window.devicePixelRatio || 1, 1, 3);
    const pixels = Math.round(nextSize * scale);
    if (size !== nextSize || canvas.width !== pixels) {
      size = nextSize;
      root.style.width = root.style.height = size + 'px';
      canvas.width = canvas.height = pixels;
    }
    const left = frame.left - viewport.left;
    const top = frame.top - viewport.top;
    const place = placeLens({
      x: at.x, y: at.y, size, width: viewport.width, height: viewport.height,
      picture: { left, top, right: left + frame.width, bottom: top + frame.height },
      perPoint: perPoint || 0.5, click, spot, safeTop, dock,
    });
    spot = place.spot;
    // Slides from corner to corner; next to the picture it follows at once.
    root.classList.toggle('docked', place.docked);
    root.style.transform =
      'translate3d(' + (place.cx - size / 2).toFixed(1) + 'px,' + (place.cy - size / 2).toFixed(1) + 'px,0)';
    copyPointer();
    pointer.classList.toggle('pressed', at.held);
    context.fillStyle = '#000';
    context.fillRect(0, 0, pixels, pixels);
    const crop = lensCrop({
      pos: at.pos, size, zoom: times,
      frameWidth: frame.width, frameHeight: frame.height,
      videoWidth: video.videoWidth, videoHeight: video.videoHeight,
    });
    if (!crop) return;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    try {
      context.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh,
        crop.dx * pixels, crop.dy * pixels, crop.dw * pixels, crop.dh * pixels);
    } catch {}
  }

  const redraw = () => { if (shown && !frameRequest) frameRequest = requestAnimationFrame(draw); };

  // What is under the pointer changes too (a button lighting up, a menu).
  function watchPicture() {
    if (!shown || videoRequest || typeof video.requestVideoFrameCallback !== 'function') return;
    videoRequest = video.requestVideoFrameCallback(() => {
      videoRequest = 0;
      if (!shown) return;
      redraw();
      watchPicture();
    });
  }

  function linger() {
    clearTimeout(lingerTimer);
    lingerTimer = setTimeout(() => {
      // A button is held (dragging, resizing a window): stay.
      if (at?.held) linger();
      else hide();
    }, LINGER_MS);
  }

  /** What the window keeps clear of, measured once each time it appears. */
  function measureEdges() {
    const { viewport } = zoom;
    if (!viewport) return;
    safeTop = Math.max(0, (parseFloat(getComputedStyle(root).getPropertyValue('--safe-top')) || 0) - viewport.top);
    const mouse = document.getElementById('mouseDock');
    const box = mouse && !mouse.hidden && !mouse.classList.contains('dock-hidden') ? mouse.getBoundingClientRect() : null;
    dock = box?.height > 0 ? Math.max(0, viewport.top + viewport.height - box.top) : 0;
  }

  /** The pointer moved: show the window, and keep it a little longer. */
  function moved() {
    if (!enabled || !at) return;
    if (!shown) {
      if (!root) build();
      shown = true;
      measureEdges();
      // Drawn and placed before it is seen, so it doesn't slide in.
      draw();
      if (!shown) return;
      void root.offsetWidth;
      root.classList.add('shown');
      watchPicture();
    }
    linger();
  }

  /** The pointer is drawn here now (called for every change). */
  function follow(x, y, pos, held) {
    if (held && !at?.held) {
      click = { x, y };
      if (shown) linger();
    }
    at = { x, y, pos, held };
    redraw();
  }

  function hide() {
    clearTimeout(lingerTimer);
    lingerTimer = 0;
    if (!shown) return;
    shown = false;
    root.classList.remove('shown');
    if (frameRequest) cancelAnimationFrame(frameRequest);
    frameRequest = 0;
    if (videoRequest) video.cancelVideoFrameCallback?.(videoRequest);
    videoRequest = 0;
  }

  return { moved, follow, hide };
}

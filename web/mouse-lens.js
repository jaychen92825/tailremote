// A magnifier for mouse mode on touch screens: while the pointer moves, a
// round window shows what is under its tip, enlarged, with the tip in the
// middle. For small buttons, text edges and window corners on a Mac screen
// that is shown much smaller than it is. On by default; the app manager's
// Settings turn it off, kept in localStorage.
//
// It has one fixed place, so the eye always knows where to look: outside the
// picture where there is room, else the top right corner. Following the
// pointer, it covered the menu the pointer was in; choosing the best corner
// all the time, it flew about while one was reading it. Now it steps aside to
// the top left only when the pointer runs into it or a click opens something
// under it, and is back in its place the next time it appears.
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
const CLEAR = 24; // between the window's rim and the tip

/**
 * Where a menu opened by a click here most likely is, in CSS pixels: from the
 * click to the right and down, moved left as far as it has to be to fit the
 * page. A list that opens around its current choice also reaches up a little.
 * perPoint: CSS pixels per Mac point.
 */
export function menuArea({ x, y }, { width, height, perPoint }) {
  const w = Math.min(between(260 * perPoint, 110, 240), width);
  const h = between(460 * perPoint, 150, height * 0.6);
  const left = between(x - w * 0.12, 0, width - w);
  return { left, right: left + w, top: y - h * 0.25, bottom: y + h * 0.75 };
}

/** Is the pointer still about where that click was: in the menu it opened, or in one that opened from it? */
export function nearClick({ x, y }, click, view) {
  if (!click) return false;
  const area = menuArea(click, view);
  const w = (area.right - area.left) / 2;
  const h = (area.bottom - area.top) / 2;
  return x > area.left - w && x < area.right + w && y > area.top - h && y < area.bottom + h;
}

const shared = (a, b) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/**
 * Where the window goes: a fixed place, not one that depends on where exactly
 * the pointer is.
 * - 'above', 'besideRight', 'besideLeft': in the middle of a black border
 *   around the picture that has room. It covers nothing there and never moves.
 * - 'right': the top right corner, its normal place on a picture that fills
 *   the page. App menus open from the left, and the hand and the on-screen
 *   mouse are at the bottom.
 * - 'left': the top left corner, only when the pointer is about to go under
 *   the window or a menu opened by the last click would be.
 * spot: where it is now, null when it is just appearing. While it is showing
 * it moves for the pointer or a new click only, and doesn't go back.
 * click: a click to judge now (a new one, or the last one when appearing).
 * picture: the picture's edges.
 */
export function placeLens({ x, y, size, width, height, picture = null, perPoint = 0.5, click = null, spot = null, safeTop = 0, dock = 0 }) {
  const r = size / 2;
  const need = size + 2 * EDGE;
  const top = safeTop + EDGE + r;
  if (picture) {
    const middle = Math.max(top, (safeTop + height - dock) / 2);
    const free = {
      above: picture.top - safeTop >= need && { cx: width / 2, cy: picture.top - EDGE - r },
      besideRight: width - picture.right >= need && { cx: picture.right + EDGE + r, cy: middle },
      besideLeft: picture.left >= need && { cx: picture.left - EDGE - r, cy: middle },
    };
    const name = free[spot] ? spot : Object.keys(free).find((key) => free[key]);
    if (name) return { spot: name, ...free[name] };
  }
  const places = {
    right: { cx: width - r - EDGE, cy: top },
    left: { cx: r + EDGE, cy: top },
  };
  const away = (name) => Math.hypot(x - places[name].cx, y - places[name].cy) - r;
  const covers = (name) => {
    if (!click) return 0;
    const { cx, cy } = places[name];
    const box = { left: cx - r, right: cx + r, top: cy - r, bottom: cy + r };
    return shared(menuArea(click, { width, height, perPoint }), box) / (size * size);
  };
  let name = places[spot] ? spot : 'right';
  const other = name === 'right' ? 'left' : 'right';
  // Appearing, it keeps more distance, so it isn't pushed away right after.
  const inTheWay = away(name) < (places[spot] ? CLEAR : 3 * CLEAR);
  if (inTheWay ? away(other) > away(name) : covers(name) > 0.12 && covers(other) < covers(name) - 0.12 && away(other) >= CLEAR) {
    name = other;
  }
  return { spot: name, ...places[name] };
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
  let clicked = false; // it went down since the last drawing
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
    const view = { width: viewport.width, height: viewport.height, perPoint: perPoint || 0.5 };
    if (!nearClick(at, click, view)) click = null;
    const place = placeLens({
      ...view, x: at.x, y: at.y, size, spot, safeTop, dock,
      picture: { left, top, right: left + frame.width, bottom: top + frame.height },
      click: clicked || !spot ? click : null,
    });
    clicked = false;
    spot = place.spot;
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
      spot = null;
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
      clicked = true;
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

// A magnifier for mouse mode on touch screens: while the pointer moves, a
// round window next to it shows what is under its tip, enlarged, with the tip
// in the middle. For small buttons, text edges and window corners on a Mac
// screen that is shown much smaller than it is. On by default; the app
// manager's Settings turn it off, kept in localStorage.
//
// It is drawn from the picture already on the page, so it costs no network
// and shows the Mac's own pixels, which a small picture has more of than the
// phone can show.

import { localStore } from './api.js';

export const LENS_PREF = 'tailremote.mouseLens';
const LINGER_MS = 1200;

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
  return Math.round(between(Math.min(width, height) * 0.36, 124, 184));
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

// Space kept between the tip and the window: the arrow hangs down and to the
// right of its tip, so below and right need more.
const GAP = { above: 20, below: 36, left: 20, right: 34 };
const EDGE = 6;

/**
 * Where the window goes: above the tip, or, without room there, below, left
 * or right of it. It stays on its side while that still fits, so it doesn't
 * jump back and forth. Never over the tip.
 */
export function placeLens({ x, y, size, width, height, side = null }) {
  const r = size / 2;
  const spots = {
    above: { cx: x, cy: y - GAP.above - r, room: y - GAP.above - size - EDGE },
    below: { cx: x, cy: y + GAP.below + r, room: height - (y + GAP.below + size + EDGE) },
    left: { cx: x - GAP.left - r, cy: y, room: x - GAP.left - size - EDGE },
    right: { cx: x + GAP.right + r, cy: y, room: width - (x + GAP.right + size + EDGE) },
  };
  let next = side && spots[side]?.room >= 0 ? side : null;
  // Above is the usual place: go back there once there is clearly room.
  if (!next || (next !== 'above' && spots.above.room >= 24)) {
    next = ['above', 'below', 'left', 'right'].find((name) => spots[name].room >= 0)
      || Object.keys(spots).sort((a, b) => spots[b].room - spots[a].room)[0];
  }
  const spot = spots[next];
  return {
    side: next,
    cx: between(spot.cx, r + EDGE, Math.max(r + EDGE, width - r - EDGE)),
    cy: between(spot.cy, r + EDGE, Math.max(r + EDGE, height - r - EDGE)),
  };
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
  let side = null;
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
    const times = lensZoom(points > 0 ? frame.width / points : 0);
    if (!times || !video.videoWidth) return hide();
    const nextSize = lensSize(viewport.width, viewport.height);
    const scale = between(window.devicePixelRatio || 1, 1, 3);
    const pixels = Math.round(nextSize * scale);
    if (size !== nextSize || canvas.width !== pixels) {
      size = nextSize;
      root.style.width = root.style.height = size + 'px';
      canvas.width = canvas.height = pixels;
    }
    const spot = placeLens({ x: at.x, y: at.y, size, width: viewport.width, height: viewport.height, side });
    side = spot.side;
    root.style.transform =
      'translate3d(' + (spot.cx - size / 2).toFixed(1) + 'px,' + (spot.cy - size / 2).toFixed(1) + 'px,0)';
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

  /** The pointer moved: show the window, and keep it a little longer. */
  function moved() {
    if (!enabled || !at) return;
    if (!shown) {
      if (!root) build();
      shown = true;
      side = null;
      // Drawn and placed before it is seen.
      draw();
      if (!shown) return;
      root.classList.add('shown');
      watchPicture();
    }
    linger();
  }

  /** The pointer is drawn here now (called for every change). */
  function follow(x, y, pos, held) {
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

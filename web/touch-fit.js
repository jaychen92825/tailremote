// Remote screen fit for touch viewers.
//
// When a phone or tablet drives the host in touchscreen mode, size the host's
// virtual display to the viewer's visible stage so the stream fills the screen
// edge to edge (no letterbox), in both portrait and landscape.
//
// The sizing rules (fit the aspect ratio of the visible area, pick a readable
// logical width rather than the device's own CSS width, macOS 2x thresholds,
// tablet scale) follow the approach of Snug's ScreenFit
// (https://github.com/zephyr4123/snug, MIT License). No Snug code is copied.

import { localStore } from './api.js';

// Logical width (points) for a portrait phone: about 0.74x the size of a
// native iPhone Pro Max UI, which keeps macOS text readable on a phone.
export const PHONE_PORTRAIT_WIDTH = 540;
// macOS only offers a 2x (HiDPI) desktop mode when the long side is at least
// 800 points and the short side at least 525 points.
export const HIDPI_MIN_LONG = 800;
export const HIDPI_MIN_SHORT = 525;
// One Mac point is shown as about 1.24 tablet CSS pixels.
export const TABLET_SCALE = 1.24;
export const WIDTH_STEP = 10;
const PORTRAIT_RATIOS = [1, 2.4];
const LANDSCAPE_RATIOS = [0.3, 1];
const MAC_HIDPI_LIMIT = 4096;

const clamp = (n, [lo, hi]) => Math.max(lo, Math.min(hi, n));
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const stepUp = (n) => Math.ceil(n / WIDTH_STEP) * WIDTH_STEP;

// Visible stage size in CSS pixels. The stage already excludes browser chrome;
// fall back to the window when it has not been laid out yet.
export function touchFitArea(doc = globalThis.document, win = globalThis.window) {
  const rect = doc?.getElementById?.('stage')?.getBoundingClientRect?.();
  if (rect?.width > 0 && rect?.height > 0) {
    return { width: Math.round(rect.width), height: Math.round(rect.height) };
  }
  if (win?.innerWidth > 0 && win?.innerHeight > 0) {
    return { width: Math.round(win.innerWidth), height: Math.round(win.innerHeight) };
  }
  return null;
}

// Pure sizing. area: visible stage in CSS px. kind: 'phone' | 'tablet'.
// Returns the body for POST /api/displays/:id/mode, or null when the
// platform has no adjustable virtual display.
// Text size on the phone: the virtual display is made wider by this factor,
// so everything on it (text included) is drawn smaller. 'large' is the
// plain fit.
export const TEXT_SIZES = { large: 1, medium: 1.2, small: 1.45 };
const FIT_PREFS_KEY = 'tailremote.fitPrefs';

// { lock, text }: lock keeps the virtual display's size while connected
// (no refit on app switches, toolbars or coming back from another app; only
// a rotation or a new text size changes it). On by default.
export function readFitPrefs(storage = localStore()) {
  let saved = {};
  try { saved = JSON.parse(storage?.getItem?.(FIT_PREFS_KEY) || '{}') || {}; } catch {}
  return {
    lock: saved.lock !== false,
    text: Object.hasOwn(TEXT_SIZES, saved.text) ? saved.text : 'large',
  };
}

export function writeFitPrefs(prefs, storage = localStore()) {
  try { storage?.setItem?.(FIT_PREFS_KEY, JSON.stringify({ lock: prefs.lock !== false, text: prefs.text })); } catch {}
}

export function touchFitTarget({ area, kind = 'phone', platform = 'macos', dpr = 1, textScale = 1 } = {}) {
  const w = Number(area?.width), h = Number(area?.height);
  if (!(w > 0 && h > 0)) return null;
  if (platform === 'windows') {
    // The Windows host takes physical pixels and applies its own scaling.
    const scale = Math.max(1, Number(dpr) || 1);
    return { width: even(w * scale), height: even(h * scale), hiDPI: false };
  }
  if (platform !== 'macos') return null;
  const portrait = h >= w;
  const ratio = clamp(h / w, portrait ? PORTRAIT_RATIOS : LANDSCAPE_RATIOS);
  const [minW, minH] = portrait ? [HIDPI_MIN_SHORT, HIDPI_MIN_LONG] : [HIDPI_MIN_LONG, HIDPI_MIN_SHORT];
  // Narrowest width that still unlocks the 2x mode at this aspect ratio.
  const threshold = stepUp(Math.max(minW, (minH - 0.5) / ratio));
  let width;
  if (kind === 'tablet') width = Math.max(threshold, stepUp(w / TABLET_SCALE));
  else if (portrait) width = Math.max(threshold, PHONE_PORTRAIT_WIDTH);
  else width = threshold;
  if (textScale > 1) width = stepUp(width * textScale);
  const maxWidth = Math.floor(Math.min(MAC_HIDPI_LIMIT, MAC_HIDPI_LIMIT / ratio) / 2) * 2;
  width = even(Math.min(width, maxWidth));
  return { width, height: even(width * ratio), hiDPI: true };
}

// A change too small to be worth a new display mode: same width and scale,
// height within 4%. Phone browsers grow and shrink the page by a few percent
// as their toolbars slide in and out; switching modes for that restarts the
// stream and makes every filled window refit, for no visible gain.
export const MINOR_HEIGHT_CHANGE = 0.04;
export function nearlySameFit(display, target, platform = 'macos') {
  if (sameFit(display, target, platform)) return true;
  if (!display || !target || platform !== 'macos') return false;
  const hiDPI = (display.pixelWidth || display.width) > display.width;
  return display.width === target.width && hiDPI === target.hiDPI &&
    Math.abs(display.height - target.height) <= target.height * MINOR_HEIGHT_CHANGE;
}

export function sameFit(display, target, platform = 'macos') {
  if (!display || !target) return false;
  if (platform === 'windows') {
    return (display.pixelWidth || display.width) === target.width &&
      (display.pixelHeight || display.height) === target.height;
  }
  const hiDPI = (display.pixelWidth || display.width) > display.width;
  return display.width === target.width && display.height === target.height && hiDPI === target.hiDPI;
}

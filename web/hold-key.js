// A screen button next to the keyboard button that holds a Mac key down for
// as long as the finger stays on it: for push-to-talk voice input on the Mac
// (hold fn while the phone's microphone goes to the Mac). Turned on, and its
// key chosen, in the app manager's Settings; kept in localStorage.

import { localStore } from './api.js';

export const HOLD_KEY_PREF = 'tailremote.holdKey';

// [code sent to the Mac, label key in i18n]
export const HOLD_KEYS = [
  ['Fn', 'holdKey.fn'],
  ['ControlRight', 'holdKey.controlRight'],
  ['AltRight', 'holdKey.altRight'],
  ['MetaRight', 'holdKey.metaRight'],
  ['ShiftRight', 'holdKey.shiftRight'],
  ['F5', 'F5'],
  ['F13', 'F13'],
  ['F14', 'F14'],
  ['F15', 'F15'],
  ['F16', 'F16'],
  ['F17', 'F17'],
  ['F18', 'F18'],
  ['F19', 'F19'],
];

const CODES = new Set(HOLD_KEYS.map(([code]) => code));

export function readHoldKeyPrefs(storage = localStore()) {
  let saved = null;
  try {
    saved = JSON.parse(storage?.getItem(HOLD_KEY_PREF) || 'null');
  } catch {}
  return {
    enabled: Boolean(saved?.enabled),
    code: CODES.has(saved?.code) ? saved.code : 'Fn',
  };
}

export function writeHoldKeyPrefs(prefs, storage = localStore()) {
  const next = { enabled: Boolean(prefs.enabled), code: CODES.has(prefs.code) ? prefs.code : 'Fn' };
  try {
    storage?.setItem(HOLD_KEY_PREF, JSON.stringify(next));
  } catch {}
  globalThis.dispatchEvent?.(new Event('tailremote:holdkey'));
  return next;
}

/** The label key for a code (an i18n key, or the code itself for F keys). */
export function holdKeyLabel(code) {
  return HOLD_KEYS.find(([c]) => c === code)?.[1] || code;
}

/**
 * Wires the button: the key goes down when a finger lands on it and up when
 * the finger lifts, slides off the screen, or the page is hidden. With
 * `press` (a function that presses the key and returns its release) that is
 * used in place of keyHold.
 */
export function installHoldKey(button, { keyHold, getCode, onPress = () => {}, press = null }) {
  let heldCode = null;
  let releasePress = null;
  let pointerId = null;
  const release = () => {
    if (heldCode == null) return;
    if (press) releasePress?.();
    else keyHold(heldCode, false);
    releasePress = null;
    heldCode = null;
    pointerId = null;
    button.classList.remove('held');
    button.setAttribute('aria-pressed', 'false');
  };
  button.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (heldCode != null) return;
    heldCode = getCode();
    pointerId = e.pointerId;
    try { button.setPointerCapture?.(e.pointerId); } catch {}
    if (press) releasePress = press(heldCode);
    else keyHold(heldCode, true);
    button.classList.add('held');
    button.setAttribute('aria-pressed', 'true');
    onPress();
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, (e) => {
      if (pointerId == null || e.pointerId === pointerId) release();
    });
  }
  // No click, menu or text selection from the long press.
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    // A screen reader or keyboard clicks without a pointer.
    if (press && e.detail === 0 && heldCode == null) press(getCode())();
  });
  button.addEventListener('contextmenu', (e) => e.preventDefault());
  globalThis.document?.addEventListener('visibilitychange', () => {
    if (globalThis.document.visibilityState === 'hidden') release();
  });
  globalThis.addEventListener?.('pagehide', release);
  return { release, get held() { return heldCode != null; } };
}

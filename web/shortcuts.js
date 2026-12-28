// The shortcut buttons: which Mac keys each one presses, what it is called
// and what it shows. The list is set in the app manager's Settings
// (shortcut-settings.js) and kept in localStorage. Phones and tablets show
// them in the bottom bar (mobile-ui.js), computers in More (more-menu.js).

import { localStore } from './api.js';

export const SHORTCUTS_PREF = 'tailremote.shortcuts';
export const MAX_SHORTCUTS = 12;
// The one key of 2.4 to 2.5.6 ("Key mapping"): it becomes the first shortcut.
const OLD_HOLD_PREF = 'tailremote.holdKey';
const OLD_HOLD_ID = 'dockHold';

// In the order the Mac writes them: fn ⌃ ⌥ ⇧ ⌘.
export const SHORTCUT_MODS = [
  ['Fn', 'fn'],
  ['ControlLeft', '⌃'],
  ['AltLeft', '⌥'],
  ['ShiftLeft', '⇧'],
  ['MetaLeft', '⌘'],
];
const MOD_CODES = SHORTCUT_MODS.map(([code]) => code);

const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => ['Key' + c, c]);
const digits = [...'1234567890'].map((c) => ['Digit' + c, c]);
const fKeys = Array.from({ length: 19 }, (_, i) => ['F' + (i + 1), 'F' + (i + 1)]);
// [code sent to the Mac, short label], in the groups of the key menu.
export const SHORTCUT_KEYS = [
  [
    ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
    ['Tab', '⇥'], ['Space', '␣'], ['Enter', '↩'], ['Escape', 'Esc'], ['Backspace', '⌫'], ['Delete', '⌦'],
    ['Home', '↖'], ['End', '↘'], ['PageUp', '⇞'], ['PageDown', '⇟'],
  ],
  letters,
  digits,
  [
    ['Minus', '-'], ['Equal', '='], ['BracketLeft', '['], ['BracketRight', ']'], ['Backslash', '\\'],
    ['Semicolon', ';'], ['Quote', "'"], ['Comma', ','], ['Period', '.'], ['Slash', '/'], ['Backquote', '`'],
  ],
  fKeys,
  // For apps that listen to one side only (push-to-talk).
  [['ControlRight', '⌃'], ['AltRight', '⌥'], ['ShiftRight', '⇧'], ['MetaRight', '⌘']],
];
// Said next to a symbol that not everyone knows.
const KEY_NAMES = {
  Tab: 'Tab', Space: 'Space', Enter: 'Return', Backspace: 'Delete', Delete: 'Forward Delete',
  Home: 'Home', End: 'End', PageUp: 'Page Up', PageDown: 'Page Down',
};
const RIGHT = { ControlRight: 'shortcut.controlRight', AltRight: 'shortcut.altRight', ShiftRight: 'shortcut.shiftRight', MetaRight: 'shortcut.metaRight' };
const LABELS = new Map([...SHORTCUT_MODS, ...SHORTCUT_KEYS.flat()]);

// Shortcuts with a name of their own, offered for one tap.
export const COMMON_SHORTCUTS = [
  { keys: ['ControlLeft', 'ArrowUp'], name: 'shortcut.missionControl', icon: 'missionControl' },
  { keys: ['MetaLeft', 'Tab'], name: 'shortcut.appSwitcher', icon: 'appSwitcher' },
  { keys: ['ControlLeft', 'ArrowLeft'], name: 'shortcut.desktopLeft' },
  { keys: ['ControlLeft', 'ArrowRight'], name: 'shortcut.desktopRight' },
  { keys: ['MetaLeft', 'Space'], name: 'shortcut.spotlight', icon: 'spotlight' },
  { keys: ['Fn'], name: 'shortcut.fn' },
];
const COMPUTER_FIRST = COMMON_SHORTCUTS.map(({ keys }) => keys).filter((keys) => keys[0] !== 'Fn');
const same = (a, b) => a.length === b.length && a.every((code, i) => code === b[i]);
const common = (keys) => COMMON_SHORTCUTS.find((c) => same(c.keys, keys)) || null;

/** Modifiers first, in the Mac's order, then at most one key; null when there is nothing to press. */
export function shortcutKeys(codes) {
  if (!Array.isArray(codes)) return null;
  const mods = MOD_CODES.filter((code) => codes.includes(code));
  const rest = codes.filter((code) => !MOD_CODES.includes(code));
  if (rest.length > 1 || rest.some((code) => !LABELS.has(code))) return null;
  const keys = [...mods, ...rest];
  return keys.length ? keys : null;
}

/** What the button shows: ⌃↑, ⇧⌘4, fn. */
export function shortcutLabel(keys) {
  return keys.map((code) => LABELS.get(code) || code).join('');
}

/** What it is called, for the list and for screen readers. */
export function shortcutName(keys, t) {
  const known = common(keys);
  if (known) return t(known.name);
  const last = keys[keys.length - 1];
  if (RIGHT[last] && keys.length === 1) return t(RIGHT[last]);
  return shortcutLabel(keys);
}

/** A key's line in the key menu. */
export function keyMenuLabel(code, t) {
  if (RIGHT[code]) return t(RIGHT[code]);
  const label = LABELS.get(code) || code;
  return KEY_NAMES[code] ? `${KEY_NAMES[code]}  ${label}` : label;
}

export function shortcutIcon(keys) {
  return common(keys)?.icon || '';
}

/**
 * Whether the key repeats while the button is held, as on a keyboard (moving
 * through text, deleting). Not for modifiers and F keys (held to talk), nor
 * for the Mac's own screens, which would open and close again.
 */
export function shortcutRepeats(keys) {
  const last = keys[keys.length - 1];
  return !common(keys) && !MOD_CODES.includes(last) && !RIGHT[last] && !/^F\d+$/.test(last);
}

/** The app switcher stays open while its button is held; sliding picks an app. */
export function shortcutSlides(keys) {
  return common(keys)?.icon === 'appSwitcher';
}

const parse = (text) => {
  try { return JSON.parse(text || 'null'); } catch { return null; }
};

function clean(list) {
  const out = [];
  const ids = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const keys = shortcutKeys(item?.keys);
    const id = String(item?.id || '');
    if (!keys || !/^[\w-]+$/.test(id) || ids.has(id) || out.length >= MAX_SHORTCUTS) continue;
    ids.add(id);
    out.push({ id, keys });
  }
  return out;
}

/**
 * The saved shortcuts. Before the first change: the old hold key and Mission
 * Control on a phone; on a computer, the keys it would act on itself instead
 * of sending them to the Mac.
 */
export function readShortcuts({ platform = 'macos', touch = true, storage = localStore() } = {}) {
  let saved = null;
  let old = null;
  try {
    saved = parse(storage?.getItem(SHORTCUTS_PREF));
    old = parse(storage?.getItem(OLD_HOLD_PREF));
  } catch {}
  if (Array.isArray(saved)) return clean(saved);
  const first = [];
  if (!touch) {
    if (platform === 'macos') COMPUTER_FIRST.forEach((keys, i) => first.push({ id: 'dockKey-' + (i + 1), keys }));
    return clean(first);
  }
  // Its id is kept, so a button dragged onto the screen stays there.
  if (old?.enabled) first.push({ id: OLD_HOLD_ID, keys: [old.code || 'Fn'] });
  if (platform === 'macos') first.push({ id: 'dockKey-mc', keys: COMMON_SHORTCUTS[0].keys });
  return clean(first);
}

export function writeShortcuts(list, { storage = localStore() } = {}) {
  const next = clean(list);
  try {
    storage?.setItem(SHORTCUTS_PREF, JSON.stringify(next));
  } catch {}
  globalThis.dispatchEvent?.(new Event('tailremote:shortcuts'));
  return next;
}

/** An unused id (also the button's element id). */
export function newShortcutId(list) {
  for (let n = 1; ; n++) if (!list.some((s) => s.id === 'dockKey-' + n)) return 'dockKey-' + n;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMON_SHORTCUTS, MAX_SHORTCUTS, newShortcutId, readShortcuts, SHORTCUT_KEYS, SHORTCUTS_PREF, shortcutKeys,
  shortcutLabel, shortcutName, shortcutRepeats, shortcutSlides, writeShortcuts,
} from '../web/shortcuts.js';

const memory = (data = {}) => ({
  getItem: (k) => data[k] ?? null,
  setItem: (k, v) => { data[k] = String(v); },
  data,
});
const MISSION = ['ControlLeft', 'ArrowUp'];

test('Mission Control is in the bar at first, after the hold key of older versions', () => {
  assert.deepEqual(readShortcuts({ storage: memory() }), [{ id: 'dockKey-mc', keys: MISSION }]);
  const old = memory({ 'tailremote.holdKey': '{"enabled":true,"code":"ControlRight"}' });
  assert.deepEqual(readShortcuts({ storage: old }), [
    { id: 'dockHold', keys: ['ControlRight'] }, { id: 'dockKey-mc', keys: MISSION },
  ]);
  const off = memory({ 'tailremote.holdKey': '{"enabled":false,"code":"Fn"}' });
  assert.equal(readShortcuts({ storage: off }).length, 1);
  assert.deepEqual(readShortcuts({ storage: memory(), platform: 'windows' }), []);
});

test('a computer starts with the keys it would act on itself', () => {
  const list = readShortcuts({ storage: memory({ 'tailremote.holdKey': '{"enabled":true,"code":"Fn"}' }), touch: false });
  assert.deepEqual(list.map((s) => shortcutLabel(s.keys)), ['⌃↑', '⌘⇥', '⌃←', '⌃→', '⌘␣']);
  assert.equal(new Set(list.map((s) => s.id)).size, list.length);
  assert.equal(list.some((s) => s.id === newShortcutId(list)), false);
  assert.deepEqual(readShortcuts({ storage: memory(), touch: false, platform: 'windows' }), []);
  const saved = memory();
  writeShortcuts([{ id: 'dockKey-1', keys: ['F5'] }], { storage: saved });
  assert.deepEqual(readShortcuts({ storage: saved, touch: false }), [{ id: 'dockKey-1', keys: ['F5'] }]);
});

test('an emptied list stays empty', () => {
  const storage = memory({ 'tailremote.holdKey': '{"enabled":true,"code":"Fn"}' });
  writeShortcuts([], { storage });
  assert.deepEqual(readShortcuts({ storage }), []);
});

test('saved shortcuts are cleaned up: keys in order, no doubles of an id, a limit', () => {
  const storage = memory();
  storage.setItem(SHORTCUTS_PREF, JSON.stringify([
    { id: 'a', keys: ['MetaLeft', 'ShiftLeft', 'Digit4'] },
    { id: 'a', keys: ['Fn'] },
    { id: 'b', keys: ['Nope'] },
    { id: '"><img>', keys: ['Fn'] },
    { id: 'c', keys: [] },
    ...Array.from({ length: 30 }, (_, i) => ({ id: 'n' + i, keys: ['F' + (1 + (i % 19))] })),
  ]));
  const list = readShortcuts({ storage });
  assert.deepEqual(list[0], { id: 'a', keys: ['ShiftLeft', 'MetaLeft', 'Digit4'] });
  assert.equal(list.length, MAX_SHORTCUTS);
  assert.equal(list[1].id, 'n0');
  storage.setItem(SHORTCUTS_PREF, '{broken');
  assert.deepEqual(readShortcuts({ storage }), [{ id: 'dockKey-mc', keys: MISSION }]);
});

test('one key at most, any modifiers', () => {
  assert.deepEqual(shortcutKeys(['KeyK', 'MetaLeft', 'ControlLeft']), ['ControlLeft', 'MetaLeft', 'KeyK']);
  assert.deepEqual(shortcutKeys(['AltLeft', 'ControlLeft']), ['ControlLeft', 'AltLeft']);
  assert.equal(shortcutKeys(['KeyA', 'KeyB']), null);
  assert.equal(shortcutKeys([]), null);
  assert.equal(shortcutKeys('KeyA'), null);
});

test('labels and names', () => {
  const t = (key) => key;
  assert.equal(shortcutLabel(['ShiftLeft', 'MetaLeft', 'Digit4']), '⇧⌘4');
  assert.equal(shortcutName(['ShiftLeft', 'MetaLeft', 'Digit4'], t), '⇧⌘4');
  assert.equal(shortcutName(MISSION, t), 'shortcut.missionControl');
  assert.equal(shortcutName(['AltRight'], t), 'shortcut.altRight');
  assert.equal(newShortcutId([{ id: 'dockKey-1' }, { id: 'dockKey-3' }]), 'dockKey-2');
  for (const { keys } of COMMON_SHORTCUTS) assert.deepEqual(shortcutKeys(keys), keys);
  const codes = SHORTCUT_KEYS.flat().map(([code]) => code);
  assert.equal(new Set(codes).size, codes.length);
});

test('held keys repeat as on a keyboard, but not modifiers, F keys or the Mac\'s own screens', () => {
  assert.ok(shortcutRepeats(['ArrowDown']));
  assert.ok(shortcutRepeats(['Space']));
  assert.ok(shortcutRepeats(['AltLeft', 'Backspace']));
  for (const keys of [['Fn'], ['AltRight'], ['F13'], ['ControlLeft', 'AltLeft'], MISSION, ['MetaLeft', 'Tab']]) assert.ok(!shortcutRepeats(keys), keys.join());
  assert.ok(shortcutSlides(['MetaLeft', 'Tab']));
  assert.ok(!shortcutSlides(MISSION));
});

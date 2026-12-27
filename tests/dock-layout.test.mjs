import test from 'node:test';
import assert from 'node:assert/strict';
import { dockOrder, dockRows, dropIndex, dropPlacement, readDockLayout, writeDockLayout } from '../web/dock-layout.js';

const memory = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
};
const viewer = { left: 0, top: 0, width: 400, height: 800 };

test('dock layout defaults to an open bar with every button in it', () => {
  assert.deepEqual(readDockLayout(memory()), { collapsed: false, floating: {}, order: [] });
});

test('dock layout keeps the fold and the buttons kept on screen', () => {
  const storage = memory();
  writeDockLayout({ collapsed: true, floating: { dockApps: { x: 0.9, y: 0.2 } }, order: ['dockApps', 'dockKeyboard'] }, storage);
  assert.deepEqual(readDockLayout(storage), { collapsed: true, floating: { dockApps: { x: 0.9, y: 0.2 } }, order: ['dockApps', 'dockKeyboard'] });
});

test('dock layout ignores broken saved values', () => {
  const storage = memory();
  storage.setItem('tailremote.dockLayout', '{"floating":{"a":{"x":"no"},"b":{"x":2,"y":-1}},"order":["a",3,"a",null,"b"]}');
  assert.deepEqual(readDockLayout(storage), { collapsed: false, floating: { b: { x: 1, y: 0 } }, order: ['a', 'b'] });
});

test('a button dropped on the bar goes back into it', () => {
  assert.equal(dropPlacement({ x: 200, y: 770, viewer, barTop: 760 }), null);
  assert.equal(dropPlacement({ x: 200, y: 752, viewer, barTop: 760 }), null);
});

test('a button dropped elsewhere stays there, fully on screen', () => {
  assert.deepEqual(dropPlacement({ x: 200, y: 400, viewer, barTop: 760 }), { x: 0.5, y: 0.5 });
  assert.deepEqual(dropPlacement({ x: 398, y: 2, viewer, barTop: 760 }), { x: 377 / 400, y: 23 / 800 });
});

test('with the bar folded away a drop near the bottom stays on screen', () => {
  assert.deepEqual(dropPlacement({ x: 200, y: 790, viewer, barTop: NaN }), { x: 0.5, y: 777 / 800 });
});

const FIXED = ['kb', 'apps'];

test('the bar starts with keyboard and Apps, then the shortcuts', () => {
  assert.deepEqual(dockOrder([], FIXED, ['s1', 's2']), ['kb', 'apps', 's1', 's2']);
});

test('buttons keep the places they were dragged to', () => {
  assert.deepEqual(dockOrder(['s1', 'apps', 's2', 'kb'], FIXED, ['s1', 's2']), ['s1', 'apps', 's2', 'kb']);
});

test('a new shortcut follows the last one, before buttons placed after it', () => {
  assert.deepEqual(dockOrder(['kb', 's1', 'apps'], FIXED, ['s1', 's2']), ['kb', 's1', 's2', 'apps']);
  assert.deepEqual(dockOrder(['apps', 'kb'], FIXED, ['s1']), ['apps', 'kb', 's1']);
});

test('a removed shortcut leaves no hole, and Settings can swap shortcuts', () => {
  assert.deepEqual(dockOrder(['s1', 'kb', 's2', 'apps'], FIXED, ['s2']), ['kb', 's2', 'apps']);
  assert.deepEqual(dockOrder(['s1', 'kb', 's2', 'apps'], FIXED, ['s2', 's1']), ['s2', 'kb', 's1', 'apps']);
});

test('only what is between shortcuts scrolls with them', () => {
  const isShortcut = (id) => id.startsWith('s');
  assert.deepEqual(dockRows(['kb', 'apps', 's1', 's2'], isShortcut), { before: ['kb', 'apps'], row: ['s1', 's2'], after: [] });
  assert.deepEqual(dockRows(['s1', 'kb', 's2', 'apps'], isShortcut), { before: [], row: ['s1', 'kb', 's2'], after: ['apps'] });
  assert.deepEqual(dockRows(['apps', 'kb'], isShortcut), { before: ['apps', 'kb'], row: [], after: [] });
});

test('a dropped button goes between the ones around the finger', () => {
  assert.equal(dropIndex(10, [50, 90, 130]), 0);
  assert.equal(dropIndex(100, [50, 90, 130]), 2);
  assert.equal(dropIndex(400, [50, 90, 130]), 3);
  assert.equal(dropIndex(400, []), 0);
});

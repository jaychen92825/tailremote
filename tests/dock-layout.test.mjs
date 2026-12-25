import test from 'node:test';
import assert from 'node:assert/strict';
import { dropPlacement, readDockLayout, writeDockLayout } from '../web/dock-layout.js';

const memory = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
};
const viewer = { left: 0, top: 0, width: 400, height: 800 };

test('dock layout defaults to an open bar with every button in it', () => {
  assert.deepEqual(readDockLayout(memory()), { collapsed: false, floating: {} });
});

test('dock layout keeps the fold and the buttons kept on screen', () => {
  const storage = memory();
  writeDockLayout({ collapsed: true, floating: { dockApps: { x: 0.9, y: 0.2 } } }, storage);
  assert.deepEqual(readDockLayout(storage), { collapsed: true, floating: { dockApps: { x: 0.9, y: 0.2 } } });
});

test('dock layout ignores broken saved values', () => {
  const storage = memory();
  storage.setItem('tailremote.dockLayout', '{"floating":{"a":{"x":"no"},"b":{"x":2,"y":-1}}}');
  assert.deepEqual(readDockLayout(storage), { collapsed: false, floating: { b: { x: 1, y: 0 } } });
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

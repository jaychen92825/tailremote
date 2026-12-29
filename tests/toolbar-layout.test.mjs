import test from 'node:test';
import assert from 'node:assert/strict';
import { moveButton, placeButtons, readToolbarLayout, screenPlace, shortcutOrder, writeToolbarLayout } from '../web/toolbar-layout.js';

const memory = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
};
const inBar = ['stream', 'sound', 'files'];
const inMenu = ['apps', 'mic'];
const place = (saved, shortcuts = ['k1', 'k2', 'k3']) => placeButtons({ bar: [], menu: [], screen: {}, ...saved }, { inBar, inMenu, shortcuts });
const isShortcut = (id) => id.startsWith('k');

test('a toolbar nobody arranged is as it always was', () => {
  assert.deepEqual(readToolbarLayout(memory()), { bar: [], menu: [], screen: {} });
  assert.deepEqual(place({}), { bar: inBar, menu: inMenu, keys: ['k1', 'k2', 'k3'], screen: {} });
});

test('the arrangement is kept, and broken saved values are left out', () => {
  const storage = memory();
  const layout = { bar: ['k1', 'sound'], menu: ['stream'], screen: { k2: { x: 1, y: 0.25 } } };
  writeToolbarLayout(layout, storage);
  assert.deepEqual(readToolbarLayout(storage), layout);
  storage.setItem('tailremote.toolbarLayout', '{"bar":["a",3,"a",null,""],"menu":"x","screen":{"a":{"x":"no"},"b":{"x":2,"y":-1},"c":null}}');
  assert.deepEqual(readToolbarLayout(storage), { bar: ['a'], menu: [], screen: { b: { x: 1, y: 0 } } });
  storage.setItem('tailremote.toolbarLayout', '{');
  assert.deepEqual(readToolbarLayout(storage), { bar: [], menu: [], screen: {} });
});

test('buttons stay where they were put; one that was never moved is where it starts', () => {
  assert.deepEqual(place({ bar: ['apps', 'k2', 'sound'], menu: ['stream'] }),
    { bar: ['apps', 'k2', 'sound', 'files'], menu: ['stream', 'mic'], keys: ['k1', 'k3'], screen: {} });
});

test('shortcuts keep the order of their list, and a removed one leaves no hole', () => {
  const bar = ['k1', 'sound', 'k3', 'stream', 'files'];
  assert.deepEqual(place({ bar }, ['k3', 'k2', 'k1']).bar, ['k3', 'sound', 'k1', 'stream', 'files']);
  assert.deepEqual(place({ bar }, ['k2', 'k3']), { bar: ['sound', 'k3', 'stream', 'files'], menu: inMenu, keys: ['k2'], screen: {} });
});

test('a button moves between the toolbar and its own part of the menu', () => {
  const start = place({});
  const out = moveButton(start, 'k2', 'bar', 1, true);
  assert.deepEqual(out, { bar: ['stream', 'k2', 'sound', 'files'], menu: inMenu, keys: ['k1', 'k3'], screen: {} });
  assert.deepEqual(moveButton(out, 'k2', 'menu', 0, true), { bar: inBar, menu: inMenu, keys: ['k2', 'k1', 'k3'], screen: {} });
  assert.deepEqual(moveButton(start, 'sound', 'menu', 1, false), { bar: ['stream', 'files'], menu: ['apps', 'sound', 'mic'], keys: ['k1', 'k2', 'k3'], screen: {} });
  assert.deepEqual(moveButton(start, 'files', 'bar', 0, false).bar, ['files', 'stream', 'sound']);
});

test('a button kept on the picture is nowhere else, and comes back', () => {
  const at = { x: 1, y: 0.5 };
  const out = moveButton(moveButton(place({}), 'k2', 'screen', at, true), 'sound', 'screen', { x: 0, y: 0 }, false);
  assert.deepEqual(out, { bar: ['stream', 'files'], menu: inMenu, keys: ['k1', 'k3'], screen: { k2: at, sound: { x: 0, y: 0 } } });
  assert.deepEqual(place(out), out);
  // Its shortcut was removed: the place is not used.
  assert.deepEqual(place(out, ['k1', 'k3']).screen, { sound: { x: 0, y: 0 } });
  assert.deepEqual(shortcutOrder(['k1', 'k2', 'k3'], out), ['k1', 'k2', 'k3']);
  assert.deepEqual(moveButton(out, 'k2', 'bar', 1, true), { bar: ['stream', 'k2', 'files'], menu: inMenu, keys: ['k1', 'k3'], screen: { sound: { x: 0, y: 0 } } });
});

test('a place on the picture holds in a window of any size', () => {
  const view = { width: 1064, height: 564 };
  const size = { width: 40, height: 40 };
  assert.deepEqual(screenPlace({ x: 532, y: 282 }, view, size), { x: 0.5, y: 0.5 });
  // Off the window, at an edge or nearly there: at that edge.
  assert.deepEqual(screenPlace({ x: 2000, y: -50 }, view, size), { x: 1, y: 0 });
  assert.deepEqual(screenPlace({ x: 1026, y: 38 }, view, size), { x: 1, y: 0 });
  // Nearly in line with another one: in line with it.
  assert.deepEqual(screenPlace({ x: 1032, y: 288 }, view, size, [{ x: 0.2, y: 0.5 }]), { x: 1, y: 0.5 });
  assert.deepEqual(screenPlace({ x: 20, y: 20 }, { width: 50, height: 50 }, size), { x: 0, y: 0 });
});

test('dragging changes the shortcut list only as far as it has to', () => {
  const list = ['k1', 'k2', 'k3'];
  const order = (moves) => {
    let now = place({});
    for (const [id, to, index] of moves) now = moveButton(now, id, to, index, isShortcut(id));
    const next = shortcutOrder(list, now);
    // What Settings shows and what the toolbar shows are the same thing.
    const again = placeButtons(now, { inBar, inMenu, shortcuts: next });
    assert.deepEqual([again.bar, again.keys], [now.bar, now.keys]);
    return next;
  };
  assert.deepEqual(order([['k3', 'bar', 0]]), ['k1', 'k2', 'k3']);
  assert.deepEqual(order([['k3', 'bar', 0], ['k1', 'bar', 1]]), ['k3', 'k2', 'k1']);
  assert.deepEqual(order([['k3', 'menu', 0]]), ['k3', 'k1', 'k2']);
});

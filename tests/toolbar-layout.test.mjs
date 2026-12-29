import test from 'node:test';
import assert from 'node:assert/strict';
import { moveButton, placeButtons, readToolbarLayout, shortcutOrder, writeToolbarLayout } from '../web/toolbar-layout.js';

const memory = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
};
const inBar = ['stream', 'sound', 'files'];
const inMenu = ['apps', 'mic'];
const place = (saved, shortcuts = ['k1', 'k2', 'k3']) => placeButtons({ bar: [], menu: [], ...saved }, { inBar, inMenu, shortcuts });
const isShortcut = (id) => id.startsWith('k');

test('a toolbar nobody arranged is as it always was', () => {
  assert.deepEqual(readToolbarLayout(memory()), { bar: [], menu: [] });
  assert.deepEqual(place({}), { bar: inBar, menu: inMenu, keys: ['k1', 'k2', 'k3'] });
});

test('the arrangement is kept, and broken saved values are left out', () => {
  const storage = memory();
  writeToolbarLayout({ bar: ['k1', 'sound'], menu: ['stream'] }, storage);
  assert.deepEqual(readToolbarLayout(storage), { bar: ['k1', 'sound'], menu: ['stream'] });
  storage.setItem('tailremote.toolbarLayout', '{"bar":["a",3,"a",null,""],"menu":"x"}');
  assert.deepEqual(readToolbarLayout(storage), { bar: ['a'], menu: [] });
  storage.setItem('tailremote.toolbarLayout', '{');
  assert.deepEqual(readToolbarLayout(storage), { bar: [], menu: [] });
});

test('buttons stay where they were put; one that was never moved is where it starts', () => {
  assert.deepEqual(place({ bar: ['apps', 'k2', 'sound'], menu: ['stream'] }),
    { bar: ['apps', 'k2', 'sound', 'files'], menu: ['stream', 'mic'], keys: ['k1', 'k3'] });
});

test('shortcuts keep the order of their list, and a removed one leaves no hole', () => {
  const bar = ['k1', 'sound', 'k3', 'stream', 'files'];
  assert.deepEqual(place({ bar }, ['k3', 'k2', 'k1']).bar, ['k3', 'sound', 'k1', 'stream', 'files']);
  assert.deepEqual(place({ bar }, ['k2', 'k3']), { bar: ['sound', 'k3', 'stream', 'files'], menu: inMenu, keys: ['k2'] });
});

test('a button moves between the toolbar and its own part of the menu', () => {
  const start = place({});
  const out = moveButton(start, 'k2', 'bar', 1, true);
  assert.deepEqual(out, { bar: ['stream', 'k2', 'sound', 'files'], menu: inMenu, keys: ['k1', 'k3'] });
  assert.deepEqual(moveButton(out, 'k2', 'menu', 0, true), { bar: inBar, menu: inMenu, keys: ['k2', 'k1', 'k3'] });
  assert.deepEqual(moveButton(start, 'sound', 'menu', 1, false), { bar: ['stream', 'files'], menu: ['apps', 'sound', 'mic'], keys: ['k1', 'k2', 'k3'] });
  assert.deepEqual(moveButton(start, 'files', 'bar', 0, false).bar, ['files', 'stream', 'sound']);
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

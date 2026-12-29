// The cards of the Macs this browser was connected to (web/disk-unlock.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { keepCard, otherMacs, readCards } from '../web/disk-unlock.js';

function storage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, String(v)) };
}
const card = (name) => ({ name, user: 'someone', hosts: [name + '.local'], keys: ['ssh-ed25519 A'] });

test('a Mac is another one only on the page of a different Mac', () => {
  const s = storage();
  keepCard('a', card('Studio'), s);
  keepCard('b', card('Laptop'), s);
  assert.deepEqual(otherMacs('a', s).map((m) => [m.id, m.card.name]), [['b', 'Laptop']]);
  assert.deepEqual(otherMacs('c', s).map((m) => m.id), ['a', 'b']);
});

test('a Mac that can\'t be helped any more loses its card', () => {
  const s = storage();
  keepCard('a', card('Studio'), s);
  keepCard('a', null, s);
  assert.deepEqual(readCards(s), {});
  keepCard(null, card('No id'), s);
  assert.deepEqual(readCards(s), {});
});

test('what isn\'t cards counts as none', () => {
  for (const text of ['', 'nonsense', '[]', 'null', '7']) assert.deepEqual(readCards(storage({ 'tailremote.diskCards': text })), {});
  assert.deepEqual(readCards({ getItem() { throw new Error('blocked'); } }), {});
});

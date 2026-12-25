import test from 'node:test';
import assert from 'node:assert/strict';
import { createLinkWatch, createPressGate, packetsReceived } from '../web/link-watch.js';

const pc = {};

test('silence counts as a stall after a second and a half, and ends with the next packet', () => {
  const w = createLinkWatch();
  w.sample(pc, 10, 0);
  assert.equal(w.sample(pc, 12, 500), false);
  assert.equal(w.quiet, false);
  assert.equal(w.sample(pc, 12, 1500), false);
  assert.equal(w.quiet, true);
  assert.equal(w.sample(pc, 12, 2000), true);
  assert.equal(w.stalled, true);
  assert.equal(w.sample(pc, 13, 2300), false);
  assert.equal(w.quiet, false);
});

test('no stall before anything has arrived, for a new connection, or without a count', () => {
  const w = createLinkWatch();
  for (let now = 0; now <= 6000; now += 500) assert.equal(w.sample(pc, 0, now), false);
  w.sample(pc, 5, 6500);
  assert.equal(w.sample(pc, 5, 8000), true);
  assert.equal(w.sample({}, 5, 8500), false);
  const none = createLinkWatch();
  for (let now = 0; now <= 6000; now += 500) assert.equal(none.sample(pc, null, now), false);
});

test('a page that was asleep does not take its own sleep for a stall', () => {
  const w = createLinkWatch();
  w.sample(pc, 1, 0);
  w.sample(pc, 2, 1000);
  assert.equal(w.sample(pc, 2, 60000), false);
  assert.equal(w.sample(pc, 2, 61000), false);
  assert.equal(w.sample(pc, 2, 61500), true);
});

test('packets are read from the transport, bytes where a browser has no packet count', () => {
  const report = (s) => new Map([['a', { type: 'codec' }], ['t', s]]);
  assert.equal(packetsReceived(report({ type: 'transport', packetsReceived: 7, bytesReceived: 900 })), 7);
  assert.equal(packetsReceived(report({ type: 'transport', bytesReceived: 900 })), 900);
  assert.equal(packetsReceived(new Map()), null);
});

test('presses are held back during a stall, whole, and nothing else is', () => {
  let stalled = false;
  let noted = 0;
  const gate = createPressGate({ isStalled: () => stalled, onHeld: () => noted++ });
  const down = { type: 'pointer', action: 'down', button: 0, buttons: 1 };
  const move = { type: 'pointer', action: 'move', buttons: 1 };
  const up = { type: 'pointer', action: 'up', button: 0, buttons: 0 };
  // Pressed before the stall: it must still be let go.
  assert.equal(gate.allow(down), true);
  stalled = true;
  assert.equal(gate.allow(move), true);
  assert.equal(gate.allow(up), true);
  // Pressed during it: neither the press, the drag nor the release goes out,
  // even if the connection is back in between.
  assert.equal(gate.allow(down), false);
  stalled = false;
  assert.equal(gate.allow(move), false);
  assert.equal(gate.allow(up), false);
  assert.equal(noted, 1);
  assert.equal(gate.allow(down), true);
  assert.equal(gate.allow(up), true);
  stalled = true;
  for (const e of [{ type: 'key', action: 'down', code: 'KeyA' }, { type: 'text', text: 'a' }, { type: 'wheel', dy: 3 }, { type: 'pointer', action: 'move', buttons: 0 }]) {
    assert.equal(gate.allow(e), true);
  }
});

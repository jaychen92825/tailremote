import test from 'node:test';
import assert from 'node:assert/strict';
import { installHoldKey } from '../web/hold-key.js';

function fakeButton(options) {
  const handlers = {};
  const classes = new Set();
  const button = {
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    setPointerCapture() {},
    setAttribute() {},
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
  };
  const log = [];
  installHoldKey(button, { press: () => { log.push('down'); return () => log.push('up'); }, ...options(log) });
  const fire = (type, e = {}) => handlers[type].forEach((fn) => fn({
    pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 0, detail: 1, cancelable: true,
    preventDefault() {}, stopPropagation() {}, ...e,
  }));
  return { log, fire, classes };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the key is down exactly while the finger is on the button', () => {
  const { log, fire, classes } = fakeButton(() => ({}));
  fire('pointerdown');
  assert.deepEqual(log, ['down']);
  assert.ok(classes.has('held'));
  fire('pointerdown', { pointerId: 2 });
  fire('pointerup', { pointerId: 2 });
  assert.deepEqual(log, ['down']);
  fire('pointerup');
  fire('lostpointercapture');
  // The click after a touch, which can look like a screen reader's.
  fire('click', { detail: 0 });
  assert.deepEqual(log, ['down', 'up']);
  assert.ok(!classes.has('held'));
});

test("a screen reader's click, with no pointer, presses once", () => {
  const { log, fire } = fakeButton(() => ({}));
  fire('click', { detail: 0 });
  assert.deepEqual(log, ['down', 'up']);
});

test('in a row that scrolls, a tap still presses and a swipe does not', async () => {
  const { log, fire } = fakeButton(() => ({ wait: () => 30 }));
  // A quick tap: pressed and let go when the finger lifts.
  fire('pointerdown');
  assert.deepEqual(log, []);
  fire('pointerup');
  assert.deepEqual(log, ['down', 'up']);
  // A swipe: moved before the wait was over, so nothing is pressed.
  fire('pointerdown');
  fire('pointermove', { clientX: 12 });
  fire('pointercancel');
  await wait(45);
  assert.deepEqual(log, ['down', 'up']);
  // The browser took the finger to scroll without a move being seen.
  fire('pointerdown');
  fire('pointercancel');
  await wait(45);
  assert.deepEqual(log, ['down', 'up']);
  // A long press: down after the wait, up with the finger.
  fire('pointerdown');
  await wait(45);
  assert.deepEqual(log, ['down', 'up', 'down']);
  fire('pointerup');
  assert.deepEqual(log, ['down', 'up', 'down', 'up']);
});

test('while the key is down the row may not scroll, and a slide is reported', () => {
  const { log, fire } = fakeButton((l) => ({ onSlide: (dx) => l.push(dx) }));
  let stopped = 0;
  const move = { cancelable: true, preventDefault: () => { stopped++; } };
  fire('touchmove', move);
  assert.equal(stopped, 0);
  fire('pointerdown', { clientX: 100 });
  fire('touchmove', move);
  assert.equal(stopped, 1);
  fire('pointermove', { clientX: 140 });
  fire('pointerup');
  assert.deepEqual(log, ['down', 40, 'up']);
});

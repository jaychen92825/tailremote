import test from 'node:test';
import assert from 'node:assert/strict';
import { BACK_AGAIN_MS, createBackGuard, needsBackGuard } from '../web/back-guard.js';

function setup(active = true) {
  const log = [];
  let now = 0;
  const history = { state: null, pushState: (s) => log.push(['push', s]), back: () => log.push(['back']) };
  const state = { active };
  const guard = createBackGuard({
    isActive: () => state.active, onFirstBack: () => log.push(['note']), history, location: { href: '/' }, now: () => now,
  });
  return { guard, log, state, advance: (ms) => { now += ms; } };
}

test('the first back while connected only shows the note', () => {
  const { guard, log } = setup();
  guard.arm();
  guard.arm();
  assert.equal(log.length, 1);
  assert.equal(guard.onPopState({ state: null }), true);
  assert.deepEqual(log[1], ['note']);
});

test('right after the note a tap does not add the entry again, later it does', () => {
  const { guard, log, advance } = setup();
  guard.arm();
  guard.onPopState({ state: null });
  guard.arm();
  assert.equal(log.length, 2);
  advance(BACK_AGAIN_MS + 1);
  guard.arm();
  assert.equal(log.length, 3);
  assert.equal(log[2][0], 'push');
});

test('with no session there is no entry, and an old one does not hold anyone back', () => {
  const idle = setup(false);
  idle.guard.arm();
  assert.deepEqual(idle.log, []);
  assert.equal(idle.guard.onPopState({ state: null }), false);
  const { guard, log, state } = setup();
  guard.arm();
  state.active = false;
  assert.equal(guard.onPopState({ state: null }), true);
  assert.deepEqual(log[1], ['back']);
});

test('only touch viewers in a browser need it', () => {
  assert.equal(needsBackGuard(false, {}), false);
  assert.equal(needsBackGuard(true, {}), true);
  assert.equal(needsBackGuard(true, { standalone: true }), false);
});

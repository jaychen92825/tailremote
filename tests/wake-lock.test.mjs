import test from 'node:test';
import assert from 'node:assert/strict';
import { createWakeLock } from '../web/wake-lock.js';

function fakes() {
  const requests = [];
  let released = 0;
  const nav = {
    wakeLock: {
      async request(kind) {
        requests.push(kind);
        return { addEventListener() {}, async release() { released += 1; } };
      },
    },
  };
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  return { nav, doc, requests, released: () => released };
}

test('holds the screen while connected and visible, releases otherwise', async () => {
  const f = fakes();
  let connected = true;
  const lock = createWakeLock(() => connected, { nav: f.nav, doc: f.doc });
  await lock.sync();
  assert.deepEqual(f.requests, ['screen']);
  assert.equal(lock.held, true);
  await lock.sync();
  assert.equal(f.requests.length, 1);
  connected = false;
  await lock.sync();
  assert.equal(lock.held, false);
  assert.equal(f.released(), 1);
});

test('does not ask while the page is hidden', async () => {
  const f = fakes();
  f.doc.visibilityState = 'hidden';
  const lock = createWakeLock(() => true, { nav: f.nav, doc: f.doc });
  await lock.sync();
  assert.equal(f.requests.length, 0);
});

test('does nothing without the API', async () => {
  const lock = createWakeLock(() => true, { nav: {}, doc: { visibilityState: 'visible' } });
  await lock.sync();
  assert.equal(lock.held, false);
});

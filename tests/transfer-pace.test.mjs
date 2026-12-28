// How files share the line with the picture (web/transfer-pieces.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPace } from '../web/transfer-pieces.js';

const KB = 1024;

function paced(options) {
  let time = 0;
  const pace = createPace({ now: () => time, ...options });
  return {
    pace,
    pass: (ms) => { time += ms; },
    /** One window full of pieces that all take `ms`. */
    async round(ms, ok = true) {
      time += 60000; // whatever rest there was is over
      const size = pace.pieceSize();
      const slots = [];
      do slots.push(await pace.enter(size)); while ((slots.length + 1) * size <= pace.window);
      time += ms;
      for (const slot of slots) slot.leave(ok);
    },
  };
}

test('more at once as long as pieces take no longer', async () => {
  const { pace, round } = paced();
  const before = pace.window;
  for (let i = 0; i < 40; i++) await round(20);
  assert.ok(pace.window > before * 20, `${pace.window}`);
  for (let i = 0; i < 200; i++) await round(20);
  assert.equal(pace.window, 4096 * KB);
  assert.equal(pace.pieceSize(), 512 * KB);
});

test('steps back when something waits in front of the line, down to breaks between pieces', async () => {
  const { pace, pass, round } = paced();
  for (let i = 0; i < 40; i++) await round(20);
  const grown = pace.window;
  for (let i = 0; i < 5; i++) await round(120);
  assert.ok(pace.window < grown / 4);
  for (let i = 0; i < 30; i++) await round(120);
  assert.equal(pace.window, 4 * KB);
  assert.equal(pace.pieceSize(), 16 * KB);
  let entered = false;
  const next = pace.enter(16 * KB).then((slot) => { entered = true; return slot; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(entered, false);
  pass(1000);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(entered, true);
  (await next).leave(null);
});

test('a frame in between is no reason to step back, a line that stays full is', async () => {
  const { pace, pass, round } = paced({ of: 3 });
  for (let i = 0; i < 20; i++) await round(20);
  const grown = pace.window;
  for (let i = 0; i < 10; i++) {
    pass(1000);
    const slots = [await pace.enter(16 * KB), await pace.enter(16 * KB), await pace.enter(16 * KB)];
    pass(20);
    slots[0].leave(true);
    slots[1].leave(true);
    pass(40);
    slots[2].leave(true);
  }
  assert.ok(pace.window >= grown);
  for (let i = 0; i < 10; i++) await round(60);
  assert.ok(pace.window < grown);
});

test('what files going the other way make a question wait is not held against this one', async () => {
  const grow = async (other) => {
    const { pace, round } = paced({ other });
    for (let i = 0; i < 10; i++) await round(20);
    const grown = pace.window;
    for (let i = 0; i < 10; i++) await round(70);
    return pace.window / grown;
  };
  assert.ok(await grow({ late: 0 }) < 0.5);
  assert.ok(await grow({ late: 50 }) >= 1);
});

test('says how late its own pieces are, only while there are any', async () => {
  const { pace, pass, round } = paced({ of: 2 });
  assert.equal(pace.late, 0);
  await round(20);
  assert.equal(pace.late, 0);
  await round(50);
  await round(45);
  pass(60000);
  const slot = await pace.enter(16 * KB);
  assert.equal(pace.late, 25);
  slot.leave(null);
  assert.equal(pace.late, 0);
});

test('a lost piece halves it; one that never went changes nothing', async () => {
  const { pace, round } = paced();
  for (let i = 0; i < 20; i++) await round(20);
  const grown = pace.window;
  (await pace.enter(16 * KB)).leave(null);
  assert.equal(pace.window, grown);
  (await pace.enter(16 * KB)).leave(false);
  assert.equal(pace.window, grown / 2);
});

test('waits for room, and stops waiting when cancelled', async () => {
  const { pace } = paced();
  const slot = await pace.enter(16 * KB);
  const stop = new AbortController();
  const waiting = pace.enter(16 * KB, stop.signal);
  stop.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  const next = pace.enter(16 * KB);
  slot.leave(null);
  (await next).leave(null);
});

test('a line that has become longer for good is learned anew', async () => {
  const { pace, round } = paced();
  for (let i = 0; i < 10; i++) await round(20);
  for (let i = 0; i < 80; i++) await round(200);
  const low = pace.window;
  for (let i = 0; i < 40; i++) await round(200);
  assert.ok(pace.window > low * 4, `${low} ${pace.window}`);
});

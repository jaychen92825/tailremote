// Receive jitter buffer target (createJitterBufferController in web/codec.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseJitterBufferTarget, createJitterBufferController } from '../web/codec.js';

test('the browser estimator decides on every non-local path, whatever the RTT', () => {
  // 2.4.26 forced 30 / 50 ms from RTT; 2.4.27 rose to 80 ms on loss. Both
  // became the buffer, because Chrome treats the target as a floor.
  for (const rtt of [8, 20, 41, 69, 95, 625]) assert.equal(chooseJitterBufferTarget(rtt), null, `rtt ${rtt}`);
});

test('same machine or wired LAN keeps a zero target; no RTT yet leaves it alone', () => {
  assert.equal(chooseJitterBufferTarget(1.5), 0);
  assert.equal(chooseJitterBufferTarget(null), undefined);
});

test('the controller sets the receiver once and reports it', async () => {
  const report = new Map([['CP', { type: 'candidate-pair', selected: true, currentRoundTripTime: 0.072 }]]);
  const pc = { connectionState: 'connected', getStats: async () => report };
  const receiver = { jitterBufferTarget: 40 };
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  try {
    const jb = createJitterBufferController(pc, () => true);
    jb.setReceiver(receiver);
    jb.start();
    await timers.shift()();
    assert.equal(receiver.jitterBufferTarget, null);
    assert.equal(jb.state().targetMs, null);
    jb.stop();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

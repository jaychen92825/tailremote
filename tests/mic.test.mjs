import test from 'node:test';
import assert from 'node:assert/strict';
import { micFrame, MIC_FRAME } from '../web/mic.js';

test('mic frames carry the type, a little-endian sequence and the samples', () => {
  const pcm = new Int16Array([1, -2, 300]);
  const frame = micFrame(0x1234, pcm);
  assert.equal(frame[0], MIC_FRAME);
  assert.equal(frame[1], 0x34);
  assert.equal(frame[2], 0x12);
  assert.equal(frame.length, 3 + 6);
  const back = new Int16Array(frame.slice(3).buffer);
  assert.deepEqual(Array.from(back), [1, -2, 300]);
});

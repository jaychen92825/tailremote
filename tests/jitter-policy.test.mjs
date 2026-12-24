// Receive jitter buffer target (web/jitter-policy.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJitterPolicy, JB_MODES } from '../web/jitter-policy.js';

const run = (policy, samples) => samples.map((s) => policy.next(s).targetMs);

test('a steady public path no longer gets a 50 ms floor because RTT is high', () => {
  // 2.4.26 set 50 ms whenever RTT was 80 ms or more.
  const p = createJitterPolicy();
  const out = run(p, Array.from({ length: 12 }, (_, i) => ({ rttMs: 95, jitterMs: 4, now: i * 1000 })));
  assert.ok(out.every((v) => v <= 10), out.join(','));
});

test('a steady Tailscale-like path no longer gets a 30 ms floor', () => {
  const p = createJitterPolicy();
  const out = run(p, Array.from({ length: 12 }, (_, i) => ({ rttMs: 41, jitterMs: 3, now: i * 1000 })));
  assert.equal(out.at(-1), 10);
});

test('the target follows measured jitter, capped at 60 ms', () => {
  const p = createJitterPolicy();
  assert.equal(p.next({ rttMs: 70, jitterMs: 12, now: 0 }).targetMs, 30); // 2 x 12 -> 30
  const q = createJitterPolicy();
  assert.equal(q.next({ rttMs: 70, jitterMs: 80, now: 0 }).targetMs, 60);
});

test('a freeze or loss raises the target 10 ms and holds it 10 s, then it comes down slowly', () => {
  const p = createJitterPolicy();
  for (let t = 0; t < 5000; t += 1000) p.next({ rttMs: 70, jitterMs: 4, now: t });
  assert.equal(p.current, 10);
  assert.equal(p.next({ rttMs: 70, jitterMs: 4, freezes: 1, now: 5000 }).targetMs, 20);
  assert.equal(p.next({ rttMs: 70, jitterMs: 4, lossPct: 3, now: 6000 }).targetMs, 30);
  assert.equal(p.next({ rttMs: 70, jitterMs: 4, now: 15_000 }).targetMs, 30); // still holding
  const later = [];
  for (let t = 17_000; t <= 30_000; t += 1000) later.push(p.next({ rttMs: 70, jitterMs: 4, now: t }).targetMs);
  assert.equal(later[0], 20);
  assert.equal(later.at(-1), 10);
  // never more than 10 ms down in one step
  for (let i = 1; i < later.length; i++) assert.ok(later[i - 1] - later[i] <= 10);
});

test('LAN behaviour is unchanged', () => {
  assert.equal(createJitterPolicy().next({ rttMs: 2, jitterMs: 1 }).targetMs, 0);
  assert.equal(createJitterPolicy().next({ rttMs: 8, jitterMs: 1 }).targetMs, null);
});

test('fixed values and the browser default can be chosen for A/B tests', () => {
  assert.deepEqual(JB_MODES, ['auto', 'browser', '10', '20', '30', '50']);
  assert.equal(createJitterPolicy().next({ mode: '20', rttMs: 90, jitterMs: 40 }).targetMs, 20);
  assert.equal(createJitterPolicy().next({ mode: 'browser', rttMs: 90 }).targetMs, null);
});

test('no RTT yet keeps whatever was set', () => {
  assert.equal(createJitterPolicy().next({ jitterMs: 5 }).targetMs, undefined);
});

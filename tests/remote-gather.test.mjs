// The phone's address gathering for the remote link stops shortly after the
// first public address instead of waiting out a slow STUN server.
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
const { waitGathering } = await import('../web-remote/_tr/remote.js');

function fakePc() {
  const pc = new EventTarget();
  pc.iceGatheringState = 'gathering';
  pc.candidate = (line) => { const e = new Event('icecandidate'); e.candidate = { candidate: line }; pc.dispatchEvent(e); };
  pc.complete = () => { pc.iceGatheringState = 'complete'; pc.dispatchEvent(new Event('icegatheringstatechange')); };
  return pc;
}

test('done shortly after the first public address', async () => {
  const pc = fakePc();
  const t0 = Date.now();
  const waiting = waitGathering(pc, 3000, 100);
  pc.candidate('candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host');
  setTimeout(() => pc.candidate('candidate:2 1 udp 1686052607 203.0.113.9 40000 typ srflx raddr 0.0.0.0 rport 0'), 50);
  const out = await waiting;
  assert.equal(out.reason, 'public address found');
  assert.ok(Date.now() - t0 < 1000);
});

test('done at once when gathering completes; capped otherwise', async () => {
  const a = fakePc();
  const done = waitGathering(a, 3000);
  a.complete();
  assert.equal((await done).reason, 'complete');
  const b = fakePc();
  const t0 = Date.now();
  b.candidate('candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host');
  assert.equal((await waitGathering(b, 120)).reason, 'time limit');
  assert.ok(Date.now() - t0 >= 100);
});

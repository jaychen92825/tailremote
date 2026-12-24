// The detailed stats HUD's numbers (web/perf-stats.js), from fake getStats()
// reports shaped like Chrome's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPerfTracker, describePath, formatPerfLines } from '../web/perf-stats.js';

function report({ ts, local, remote, rtt = 0.07, inbound = {} }) {
  return new Map([
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'CP1' }],
    ['CP1', { id: 'CP1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', currentRoundTripTime: rtt, state: 'succeeded', nominated: true }],
    ['L1', { id: 'L1', type: 'local-candidate', protocol: 'udp', ...local }],
    ['R1', { id: 'R1', type: 'remote-candidate', protocol: 'udp', ...remote }],
    ['IV', { id: 'IV', type: 'inbound-rtp', kind: 'video', timestamp: ts, framesPerSecond: 60, ...inbound }],
  ]);
}
const pub = { local: { candidateType: 'srflx', address: '203.0.113.5' }, remote: { candidateType: 'srflx', address: '198.51.100.7' } };

test('paths are told apart: Tailscale, LAN, direct P2P, relay', () => {
  assert.equal(describePath(report({ ts: 1, local: { candidateType: 'host', address: '100.101.1.2' }, remote: { candidateType: 'host', address: '100.70.3.4' } })).kind, 'Tailscale');
  assert.equal(describePath(report({ ts: 1, local: { candidateType: 'host', address: 'a1b2.local' }, remote: { candidateType: 'host', address: '192.168.1.20' } })).kind, 'LAN');
  assert.equal(describePath(report({ ts: 1, ...pub })).kind, 'Direct P2P');
  assert.equal(describePath(report({ ts: 1, local: { candidateType: 'relay', address: '1.2.3.4' }, remote: pub.remote })).kind, 'Relay');
  assert.equal(describePath(report({ ts: 1, ...pub, rtt: 0.0624 })).rttMs, 62);
});

test('per-second numbers come from the differences between two reports', () => {
  const p = createPerfTracker({ now: () => 1000 });
  p.sample(report({ ts: 1000, ...pub, inbound: { bytesReceived: 0, packetsReceived: 0, packetsLost: 0, framesDecoded: 0, totalDecodeTime: 0, jitterBufferDelay: 0, jitterBufferEmittedCount: 0, totalProcessingDelay: 0 } }));
  const m = p.sample(report({ ts: 2000, ...pub, inbound: {
    bytesReceived: 1_000_000, packetsReceived: 990, packetsLost: 10, framesDecoded: 60, totalDecodeTime: 0.3,
    jitterBufferDelay: 1.8, jitterBufferEmittedCount: 60, totalProcessingDelay: 2.4, framesDropped: 2, nackCount: 5,
  } }), { inputQueueBytes: 120, encodeMs: 4.25 });
  assert.equal(m.mbps, 8);
  assert.equal(m.lossPct, 1);
  assert.equal(m.decodeMs, 5);
  assert.equal(m.jitterBufferMs, 30);
  assert.equal(m.processingMs, 40);
  assert.equal(m.framesDropped, 2);
  assert.equal(m.nacks, 5);
  assert.equal(m.inputQueueBytes, 120);
  // encode 4.3 + RTT/2 35 + receive-to-decoded 40
  assert.equal(m.estimatedDelayMs, 79);
  assert.equal(formatPerfLines(m).length, 4);
  assert.match(formatPerfLines(m)[0], /Direct P2P · RTT 70 ms · loss 1%/);
});

test('path changes are recorded and the summary has min / avg / max', () => {
  let t = 0;
  const p = createPerfTracker({ now: () => (t += 1000) });
  p.sample(report({ ts: 1000, local: { candidateType: 'host', address: '100.101.1.2' }, remote: { candidateType: 'host', address: '100.70.3.4' }, rtt: 0.03 }));
  p.sample(report({ ts: 2000, ...pub, rtt: 0.09 }));
  assert.equal(p.pathChanges.length, 1);
  assert.match(p.pathChanges[0].to, /^Direct P2P srflx\/srflx udp/);
  const text = p.summary();
  assert.match(text, /RTT ms: min 30 avg 60 max 90/);
  assert.match(text, /path change at .*Tailscale host\/host udp -> Direct P2P srflx\/srflx udp/);
});

test('missing numbers stay empty, not zero', () => {
  const p = createPerfTracker();
  const m = p.sample(new Map([['IV', { type: 'inbound-rtp', kind: 'video', timestamp: 1 }]]));
  assert.equal(m.rttMs, null);
  assert.equal(m.estimatedDelayMs, null);
  assert.equal(p.sample(null), null);
});

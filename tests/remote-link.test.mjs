// A silent link: when the remote page counts it as silent, and how the
// viewer's requests move over to a new connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuietWatch, createTunnelSwitch, packetsReceived, PING_MS, QUIET_MS } from '../web-remote/_tr/link.js';
import { DiagLog } from '../web-remote/_tr/diag.js';

globalThis.window ??= globalThis;
const { firstPath, pathInfo } = await import('../web-remote/_tr/remote.js');

test('silence is counted from the last thing that arrived', () => {
  const watch = createQuietWatch();
  let now = 5000;
  const read = (count) => watch.sample(count, now += PING_MS);
  assert.equal(read(10), 0);
  assert.equal(read(12), 0);
  assert.equal(read(12), PING_MS);
  assert.equal(read(12), 2 * PING_MS);
  assert.ok(2 * PING_MS >= QUIET_MS);
  assert.equal(read(13), 0);
});

test('time the page wasn\'t running is no silence', () => {
  const watch = createQuietWatch();
  watch.sample(10, 1000);
  assert.equal(watch.sample(10, 61_000), 0);
  assert.equal(watch.sample(10, 61_000 + PING_MS), PING_MS);
});

test('what has arrived, where the browser tells it', async () => {
  const pc = (...stats) => ({ getStats: async () => new Map(stats.map((s, i) => [i, s])) });
  assert.equal(await packetsReceived(pc({ type: 'transport', packetsReceived: 7, bytesReceived: 900 }, { type: 'candidate-pair', packetsReceived: 99 })), 7);
  assert.equal(await packetsReceived(pc({ type: 'transport', bytesReceived: 900 })), 900);
  assert.equal(await packetsReceived(pc({ type: 'candidate-pair' })), null);
  assert.equal(await packetsReceived({ getStats: async () => { throw new Error('closed'); } }), null);
});

function fakeTunnel(name) {
  const waiting = [];
  return {
    asked: [],
    request(req) { this.asked.push(req.path); return new Promise((ok, bad) => waiting.push({ ok: () => ok(name), bad })); },
    answer() { waiting.splice(0).forEach((w) => w.ok()); },
    close(error) { waiting.splice(0).forEach((w) => w.bad(error)); },
  };
}

test('requests go on over the new connection; what may have reached the Mac isn\'t sent twice', async () => {
  const old = fakeTunnel('old');
  const fresh = fakeTunnel('new');
  const link = createTunnelSwitch(old);
  const read = link.request({ path: '/api/status' });
  const press = link.request({ method: 'POST', path: '/api/press' });
  link.use(fresh);
  await assert.rejects(press, /replaced/);
  await new Promise((ok) => setTimeout(ok));
  fresh.answer();
  assert.equal(await read, 'new');
  assert.deepEqual(fresh.asked, ['/api/status']);
});

test('a request that fails on the connection in use fails', async () => {
  const tunnel = fakeTunnel('only');
  const link = createTunnelSwitch(tunnel);
  const read = link.request({ method: 'GET', path: '/x' });
  tunnel.close(new Error('timed out'));
  await assert.rejects(read, /timed out/);
  assert.deepEqual(tunnel.asked, ['/x']);
});

test('asked for at once, the relay still leaves a direct path that is there the first place', async () => {
  const after = (ms, value) => new Promise((ok) => setTimeout(ok, ms, value));
  let asked = 0;
  assert.equal(await firstPath(after(20, 'direct'), () => { asked += 1; return after(80, 'relay'); }, 0), 'direct');
  assert.equal(asked, 1);
  assert.equal(await firstPath(new Promise(() => {}), () => after(5, 'relay'), 0), 'relay');
});

test('the path says how this device reaches the relay', async () => {
  const stats = (local) => ({ getStats: async () => new Map(Object.entries({
    t: { type: 'transport', selectedCandidatePairId: 'p' }, p: { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.038 },
    l: local, r: { candidateType: 'prflx', address: '203.0.113.9' } })) });
  assert.deepEqual((({ kind, over, rttMs }) => ({ kind, over, rttMs }))(await pathInfo(stats({ candidateType: 'relay', relayProtocol: 'tls', address: '198.51.100.4' }))), { kind: 'Relay', over: 'tls', rttMs: 38 });
  assert.equal((await pathInfo(stats({ candidateType: 'srflx', address: '198.51.100.4' }))).over, '');
});

test('the same network, also where the browser hides this device\'s address', async () => {
  const kind = async (local, remote) => (await pathInfo({ getStats: async () => new Map([
    ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
    ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', { candidateType: 'host', address: local }], ['r', { candidateType: 'host', address: remote }],
  ]) })).kind;
  for (const hidden of ['192.168.1.9', undefined, '', '5f0c2a3e.local']) assert.equal(await kind(hidden, '192.168.1.5'), 'LAN');
  assert.equal(await kind(undefined, '203.0.113.9'), 'Direct P2P');
  assert.equal(await kind('198.51.100.4', '192.168.1.5'), 'Direct P2P');
  assert.equal(await kind(undefined, '100.64.1.2'), 'Tailscale');
});

test('the details name no failure that a new connection has overcome, and don\'t grow forever', () => {
  const diag = new DiagLog();
  diag.log('dc-open', 'failed', {});
  assert.equal(diag.failure().step, 'dc-open');
  diag.log('link-renew', 'ok', {});
  assert.equal(diag.failure(), null);
  diag.log('viewer-resource', 'failed', {});
  assert.equal(diag.failure().step, 'viewer-resource');
  for (let i = 0; i < 1000; i += 1) diag.log('link-quiet', 'info', {});
  assert.ok(diag.entries.length <= 400);
});

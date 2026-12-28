// The order in which the remote page tries the ways to the Mac: the local
// network and the direct path at once, the Mac's Tailscale address only when
// those don't work, then the relay, and its Tailscale page when signaling is
// gone.
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
const { firstPath, heldBack, openPath, pathChecks, relayServers, tailscalePage, askTailscalePage } = await import('../web-remote/_tr/remote.js');

const ANSWER = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=mid:0',
  'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
  'a=x-tr-tailscale:2 1 udp 2122260222 100.64.1.2 50000 typ host',
  'a=end-of-candidates', ''];

function fakeLink() {
  const pc = new EventTarget();
  const dc = { readyState: 'connecting', onopen: null };
  pc.iceConnectionState = 'checking';
  pc.added = [];
  pc.addIceCandidate = async (candidate) => { pc.added.push(candidate); };
  pc.fail = () => { pc.iceConnectionState = 'failed'; pc.dispatchEvent(new Event('iceconnectionstatechange')); };
  return { pc, dc };
}
const later = [{ candidate: 'candidate:2 1 udp 1 100.64.1.2 50000 typ host', sdpMLineIndex: 0 }];
const after = (ms) => new Promise((ok) => setTimeout(ok, ms));

test('the Tailscale addresses are taken out of the answer and kept for later', () => {
  const out = heldBack(ANSWER.join('\r\n'));
  assert.deepEqual(out.later, [{ candidate: 'candidate:2 1 udp 2122260222 100.64.1.2 50000 typ host', sdpMLineIndex: 0 }]);
  assert.equal(out.sdp, ANSWER.filter((l) => !/x-tr-tailscale|end-of-candidates/.test(l)).join('\r\n'));
});

test('an answer without them stays as it is', () => {
  const plain = ANSWER.filter((l) => !l.includes('x-tr-tailscale')).join('\r\n');
  assert.deepEqual(heldBack(plain), { sdp: plain, later: [] });
});

test('a direct path that opens in time leaves Tailscale alone', async () => {
  const { pc, dc } = fakeLink();
  const opened = openPath(pc, dc, later, { directMs: 60 });
  dc.onopen();
  await opened;
  await after(100);
  assert.deepEqual(pc.added, []);
});

test('Tailscale is added once, after the wait', async () => {
  const { pc, dc } = fakeLink();
  let told = 0;
  const opened = openPath(pc, dc, later, { directMs: 60, laterMs: 1000, onLater: () => { told += 1; } });
  await after(20);
  assert.deepEqual(pc.added, []);
  await after(80);
  assert.deepEqual(pc.added, later);
  dc.onopen();
  await opened;
  assert.equal(told, 1);
});

test('it is added at once when the browser gives up on the direct path', async () => {
  const { pc, dc } = fakeLink();
  const opened = openPath(pc, dc, later, { directMs: 5000 });
  pc.fail();
  assert.deepEqual(pc.added, later);
  dc.onopen();
  await opened;
});

test('nothing works: the call fails, and says what to do', async () => {
  const a = fakeLink();
  await assert.rejects(openPath(a.pc, a.dc, later, { directMs: 20, laterMs: 40 }), /Tailscale/);
  const b = fakeLink();
  await assert.rejects(openPath(b.pc, b.dc, [], { limitMs: 40 }), (e) => !/Tailscale/.test(e.message));
  const c = fakeLink();
  const failed = openPath(c.pc, c.dc, []);
  c.pc.fail();
  await assert.rejects(failed);
});

test('Cancel ends the wait, and Tailscale is not tried any more', async () => {
  const { pc, dc } = fakeLink();
  const stop = new AbortController();
  const opened = openPath(pc, dc, later, { directMs: 50, signal: stop.signal });
  stop.abort(new Error('cancelled'));
  await assert.rejects(opened, /cancelled/);
  await after(80);
  assert.deepEqual(pc.added, []);
});

test('only an https address of a tailnet counts as the Tailscale page', () => {
  assert.equal(tailscalePage('https://studio.tail1234.ts.net:7443/?x=1'), 'https://studio.tail1234.ts.net:7443/');
  for (const bad of ['http://studio.tail1234.ts.net:7443', 'https://ts.net.example.com', 'https://192.168.1.5:7444', 'javascript:alert(1)', '', undefined]) {
    assert.equal(tailscalePage(bad), '');
  }
});

test('asking the Mac: its page, none, or no answer', async () => {
  const mac = (status, body) => ({ request: async () => ({ status, body: new TextEncoder().encode(JSON.stringify(body)) }) });
  assert.equal(await askTailscalePage(mac(200, { url: 'https://studio.tail1234.ts.net:7443' })), 'https://studio.tail1234.ts.net:7443/');
  assert.equal(await askTailscalePage(mac(200, { url: null })), '');
  assert.equal(await askTailscalePage(mac(500, {})), null);
  assert.equal(await askTailscalePage({ request: async () => { throw new Error('closed'); } }), null);
});

const never = () => new Promise(() => {});
const failing = (message, more = {}) => async () => { throw Object.assign(new Error(message), more); };

test('a direct path in time: the relay is never asked for', async () => {
  let asked = 0;
  const way = await firstPath(after(10).then(() => 'direct'), async () => { asked += 1; return 'relay'; }, 60);
  assert.equal(way, 'direct');
  await after(100);
  assert.equal(asked, 0);
});

test('the relay starts after the wait, and whichever opens first is used', async () => {
  assert.equal(await firstPath(never(), async () => 'relay', 30), 'relay');
  assert.equal(await firstPath(after(60).then(() => 'direct'), never, 10), 'direct');
});

test('the relay starts at once when nothing direct is left', async () => {
  const t0 = Date.now();
  assert.equal(await firstPath(failing('no path')(), async () => 'relay', 5000), 'relay');
  assert.ok(Date.now() - t0 < 1000);
});

test('no relay to be had: the direct path still gets its time, and its message', async () => {
  assert.equal(await firstPath(after(60).then(() => 'direct'), failing('no relay'), 10), 'direct');
  await assert.rejects(firstPath(after(40).then(failing('no path')), failing('no relay'), 10), /no path/);
});

test('the relay was tried and failed too: that is what the message says', async () => {
  await assert.rejects(firstPath(after(40).then(failing('no path')), failing('relay blocked', { tried: true }), 10), /relay blocked/);
  await assert.rejects(firstPath(failing('no path')(), failing('relay blocked', { tried: true }), 10), /relay blocked/);
});

test('Cancel does not start the relay', async () => {
  const stop = new AbortController();
  let asked = 0;
  const direct = new Promise((_, bad) => stop.signal.addEventListener('abort', () => bad(stop.signal.reason)));
  const way = firstPath(direct, async () => { asked += 1; }, 40, stop.signal);
  stop.abort(new Error('cancelled'));
  await assert.rejects(way, /cancelled/);
  await after(80);
  assert.equal(asked, 0);
});

test('only TURN servers with their access count as a relay', () => {
  const good = { urls: ['turn:t.example:3478?transport=udp', 'turns:t.example:443?transport=tcp'], username: 'u', credential: 'c' };
  assert.deepEqual(relayServers({ k: 'relay', servers: [good] }), [good]);
  assert.deepEqual(relayServers({ k: 'relay', servers: [{ ...good, urls: 'turn:t.example:3478' }] }), [{ ...good, urls: ['turn:t.example:3478'] }]);
  for (const reply of [{ k: 'error', code: 'no-relay' }, { k: 'relay' }, { k: 'relay', servers: [null, { urls: ['stun:x:1'], username: 'u', credential: 'c' }, { urls: good.urls }] }, undefined]) {
    assert.deepEqual(relayServers(reply), []);
  }
});

test('the details say how each way did, without any address', async () => {
  const pair = (remoteCandidateId, requestsSent, responsesReceived) => ({ type: 'candidate-pair', remoteCandidateId, requestsSent, responsesReceived });
  const stats = new Map(Object.entries({
    a: { type: 'remote-candidate', address: '192.168.1.5' }, b: { type: 'remote-candidate', address: '203.0.113.9' },
    c: { type: 'remote-candidate', address: '2001:db8::5' }, d: { type: 'remote-candidate', address: '100.64.1.2' },
    1: pair('a', 4, 0), 2: pair('b', 6, 1), 3: pair('b', 5, 0), 4: pair('c', 3, 0), 5: pair('d', 2, 0),
  }));
  const text = await pathChecks({ getStats: async () => stats });
  assert.deepEqual(text.split(', ').sort(), ['tailscale 2/0', 'v4 local 4/0', 'v4 public 11/1', 'v6 3/0']);
  assert.equal(await pathChecks({ getStats: async () => { throw new Error('closed'); } }), '');
});

// The order in which the remote page tries the ways to the Mac: the local
// network and the direct path at once, the Mac's Tailscale address only when
// those don't work, and its Tailscale page when signaling is gone.
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
const { heldBack, openPath, tailscalePage, askTailscalePage } = await import('../web-remote/_tr/remote.js');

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

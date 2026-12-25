// The Cloudflare adapter: a server-side WebSocket attached to the hub speaks
// the same protocol as the Node server, and the page gets the same headers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignalingHub, b64urlEncode, deviceId } from '../core.mjs';
import { attachSocket, withPageHeaders, uaFamily } from '../cloudflare/worker.mjs';

class FakeSocket extends EventTarget {
  constructor() { super(); this.sent = []; this.closedWith = null; }
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code, reason) { this.closedWith = { code, reason }; }
  receive(obj) { const e = new Event('message'); e.data = typeof obj === 'string' ? obj : JSON.stringify(obj); this.dispatchEvent(e); }
  peerClose(code, reason) { const e = new Event('close'); e.code = code; e.reason = reason; this.dispatchEvent(e); }
}

async function makeKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    pub: b64urlEncode(raw),
    id: await deviceId(raw),
    sign: async (msg) => b64urlEncode(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(msg)))),
  };
}

const tick = () => new Promise((ok) => setTimeout(ok, 30));

test('a Mac and a phone meet through attached sockets, and a message is relayed', async () => {
  const hub = new SignalingHub();
  const macKey = await makeKey();
  const phoneKey = await makeKey();
  const mac = new FakeSocket();
  attachSocket(hub, mac);
  mac.receive({ t: 'hello', role: 'mac', v: 1 });
  await tick();
  assert.equal(mac.sent[0].t, 'challenge');
  mac.receive({ t: 'auth', pub: macKey.pub, sig: await macKey.sign('tr-sig-v1|mac-auth|' + mac.sent[0].nonce) });
  await tick();
  assert.deepEqual(mac.sent[1], { t: 'ready', macId: macKey.id });

  const phone = new FakeSocket();
  attachSocket(hub, phone);
  phone.receive({ t: 'hello', role: 'phone', v: 1 });
  await tick();
  const nonce = phone.sent[0].nonce;
  phone.receive({ t: 'connect', macId: macKey.id, pub: phoneKey.pub, sig: await phoneKey.sign('tr-sig-v1|phone-auth|' + nonce + '|' + macKey.id) });
  await tick();
  assert.equal(phone.sent[1].t, 'ready');
  assert.equal(mac.sent[2].t, 'peer-joined');

  phone.receive({ t: 'msg', body: { k: 'offer' } });
  await tick();
  assert.equal(mac.sent[3].t, 'msg');
  assert.deepEqual(mac.sent[3].body, { k: 'offer' });

  // The phone goes away: the Mac hears it.
  phone.peerClose(1001, 'gone');
  await tick();
  assert.equal(mac.sent[4].t, 'peer-left');
});

test('a bad hello closes the socket with the hub code; binary frames are refused', async () => {
  const hub = new SignalingHub();
  const s = new FakeSocket();
  attachSocket(hub, s);
  s.receive({ t: 'nope' });
  await tick();
  assert.equal(s.closedWith.code, 4000);
  const b = new FakeSocket();
  attachSocket(hub, b);
  const e = new Event('message'); e.data = new ArrayBuffer(4); b.dispatchEvent(e);
  assert.equal(b.closedWith.code, 1003);
});

test('page headers match the Node server', async () => {
  const res = withPageHeaders(new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }));
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('content-type'), 'text/html');
  assert.equal(await res.text(), '<p>hi</p>');
  assert.equal(uaFamily('Mozilla/5.0 (Linux; Android 14) Chrome/159.0 Mobile'), 'Chrome 159 Android');
});

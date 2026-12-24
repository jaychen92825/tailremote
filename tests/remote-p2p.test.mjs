// Native P2P remote access: tunnel framing and the signed pairing / offer
// exchange over the real signaling server. The fake Mac here follows
// RemoteControlSession.swift and RemoteConnect.swift; keep them in step.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TunnelClient, T, frame, parseFrame } from '../web-remote/_tr/tunnel.js';
import { b64url, b64urlDecode, createPhoneKey, hmac, nonce, sha256B64, sign, verify } from '../web-remote/_tr/crypto.js';
import { msg } from '../web-remote/_tr/protocol.js';
import { startServer } from '../signaling/server.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Mac side of the tunnel, as in RemoteControlSession.swift. */
function fakeMacTunnel(toPhone, handler) {
  const incoming = new Map();
  return (data) => {
    const f = parseFrame(data);
    if (f.type === T.REQ_HEAD) incoming.set(f.id, { head: JSON.parse(dec.decode(f.payload)), body: [] });
    else if (f.type === T.REQ_BODY) incoming.get(f.id).body.push(f.payload.slice());
    else if (f.type === T.PING) toPhone(frame(T.PONG, 0));
    else if (f.type === T.REQ_END) {
      const req = incoming.get(f.id);
      incoming.delete(f.id);
      const body = Buffer.concat(req.body.map((b) => Buffer.from(b)));
      Promise.resolve(handler(req.head, body)).then((res) => {
        toPhone(frame(T.RES_HEAD, f.id, enc.encode(JSON.stringify({ s: res.status, h: res.headers }))));
        for (let off = 0; off < res.body.length; off += 60 * 1024) toPhone(frame(T.RES_BODY, f.id, res.body.subarray(off, off + 60 * 1024)));
        toPhone(frame(T.RES_END, f.id));
      });
    }
  };
}

test('tunnel carries requests and large bodies both ways, concurrently', async () => {
  let client;
  const mac = fakeMacTunnel((bytes) => queueMicrotask(() => client.handle(bytes)), async (head, body) => {
    if (head.p === '/api/echo') return { status: 200, headers: { 'content-type': head.h['content-type'] }, body: new Uint8Array(body) };
    if (head.p.startsWith('/big')) return { status: 200, headers: {}, body: new Uint8Array(300_000).fill(7) };
    await new Promise((r) => setTimeout(r, 5));
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: enc.encode('nope ' + head.m + ' ' + head.p) };
  });
  client = new TunnelClient((bytes) => queueMicrotask(() => mac(bytes)));
  const upload = new Uint8Array(200_000).map((_, i) => i & 0xff);
  const [echo, big, missing] = await Promise.all([
    client.request({ method: 'POST', path: '/api/echo', headers: { 'content-type': 'application/json' }, body: upload }),
    client.request({ path: '/big?x=1' }),
    client.request({ method: 'DELETE', path: '/api/displays/3' }),
  ]);
  assert.equal(echo.status, 200);
  assert.equal(echo.headers['content-type'], 'application/json');
  assert.deepEqual(echo.body, upload);
  assert.equal(big.body.length, 300_000);
  assert.equal(missing.status, 404);
  assert.equal(dec.decode(missing.body), 'nope DELETE /api/displays/3');
});

test('closing the tunnel fails pending requests', async () => {
  const client = new TunnelClient(() => {});
  const pending = client.request({ path: '/api/status' });
  client.close(new Error('gone'));
  await assert.rejects(pending, /gone/);
  await assert.rejects(client.request({ path: '/x' }), /gone/);
});

// ---- Signed exchange over the signaling server ----

async function macKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const id = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))).slice(0, 22);
  return { privateKey: pair.privateKey, pub: b64url(raw), id };
}

function socket(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = waiters.shift(); if (w) w(m); else inbox.push(m); };
  return {
    ws,
    open: new Promise((ok) => { ws.onopen = ok; }),
    send: (o) => ws.send(JSON.stringify(o)),
    next: () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((ok) => waiters.push(ok)),
  };
}

/** Mac logic from RemoteConnect.swift (pairing proof, paired list, signatures). */
async function startFakeMac(port, key, secret, allow = true) {
  const s = socket(port);
  await s.open;
  s.send({ t: 'hello', role: 'mac', v: 1 });
  const ch = await s.next();
  s.send({ t: 'auth', pub: key.pub, sig: await sign(key.privateKey, 'tr-sig-v1|mac-auth|' + ch.nonce) });
  assert.equal((await s.next()).t, 'ready');
  const paired = new Map();
  const peers = new Map();
  (async () => {
    for (;;) {
      const m = await s.next();
      if (m.t === 'peer-joined') peers.set(m.peer, { phoneId: m.phoneId, pub: m.pub });
      if (m.t !== 'msg') continue;
      const peer = peers.get(m.from);
      const b = m.body;
      if (b.k === 'pair-req') {
        const message = msg.pair(key.id, peer.pub, b.nonce, b.ts);
        const okSig = await verify(peer.pub, b.sig, message);
        const okProof = b.proof === await hmac(secret, message);
        if (!okSig || !okProof || !allow) { s.send({ t: 'msg', to: m.from, body: { k: 'pair-denied', nonce: b.nonce } }); continue; }
        s.send({ t: 'msg', to: m.from, body: { k: 'pair-ack', nonce: b.nonce } });
        paired.set(peer.phoneId, peer.pub);
        s.send({ t: 'msg', to: m.from, body: { k: 'pair-ok', nonce: b.nonce, sig: await sign(key.privateKey, msg.pairOk(key.id, peer.phoneId, b.nonce)) } });
      } else if (b.k === 'offer') {
        const ok = paired.get(peer.phoneId) === peer.pub &&
          await verify(peer.pub, b.sig, msg.offer(key.id, peer.phoneId, b.nonce, b.ts, await sha256B64(b.sdp)));
        if (!ok) { s.send({ t: 'msg', to: m.from, body: { k: 'error', nonce: b.nonce, code: 'not-paired' } }); continue; }
        const answer = 'v=0\r\nanswer-for ' + b.nonce + '\r\n';
        s.send({ t: 'msg', to: m.from, body: { k: 'answer', nonce: b.nonce, sdp: answer, sig: await sign(key.privateKey, msg.answer(key.id, peer.phoneId, b.nonce, await sha256B64(answer))) } });
      }
    }
  })();
  return s;
}

async function phoneJoin(port, phone, macId) {
  const s = socket(port);
  await s.open;
  s.send({ t: 'hello', role: 'phone', v: 1 });
  const ch = await s.next();
  s.send({ t: 'connect', macId, pub: phone.pub, sig: await sign(phone.privateKey, msg.phoneAuth(ch.nonce, macId)) });
  assert.equal((await s.next()).t, 'ready');
  return s;
}

test('pairing with the QR secret, then a signed offer gets an answer signed by the pinned Mac key', async () => {
  const srv = await startServer({ port: 0, log: () => {} });
  try {
    const mac = await macKey();
    const secret = crypto.getRandomValues(new Uint8Array(16));
    const macSock = await startFakeMac(srv.port, mac, secret);
    const phone = await createPhoneKey();
    const s = await phoneJoin(srv.port, phone, mac.id);

    // Pair (as remote.js pair()).
    let n = nonce();
    let ts = Date.now();
    const message = msg.pair(mac.id, phone.pub, n, ts);
    s.send({ t: 'msg', body: { k: 'pair-req', nonce: n, ts, name: 'test', proof: await hmac(secret, message), sig: await sign(phone.privateKey, message) } });
    assert.equal((await s.next()).body.k, 'pair-ack');
    const pairReply = (await s.next()).body;
    assert.equal(pairReply.k, 'pair-ok');
    assert.ok(await verify(mac.pub, pairReply.sig, msg.pairOk(mac.id, phone.id, n)));

    // Offer / answer (as remote.js connect()).
    n = nonce();
    ts = Date.now();
    const offer = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
    s.send({ t: 'msg', body: { k: 'offer', nonce: n, ts, sdp: offer, sig: await sign(phone.privateKey, msg.offer(mac.id, phone.id, n, ts, await sha256B64(offer))) } });
    const answer = (await s.next()).body;
    assert.equal(answer.k, 'answer');
    assert.ok(await verify(mac.pub, answer.sig, msg.answer(mac.id, phone.id, n, await sha256B64(answer.sdp))));
    // A tampered answer (e.g. another DTLS fingerprint) fails the check.
    assert.equal(await verify(mac.pub, answer.sig, msg.answer(mac.id, phone.id, n, await sha256B64(answer.sdp + 'x'))), false);
    s.ws.close(); macSock.ws.close();
  } finally { await srv.close(); }
});

test('a wrong pairing secret is refused and an unpaired phone gets no answer', async () => {
  const srv = await startServer({ port: 0, log: () => {} });
  try {
    const mac = await macKey();
    const macSock = await startFakeMac(srv.port, mac, crypto.getRandomValues(new Uint8Array(16)));
    const phone = await createPhoneKey();
    const s = await phoneJoin(srv.port, phone, mac.id);
    const n = nonce();
    const ts = Date.now();
    const message = msg.pair(mac.id, phone.pub, n, ts);
    s.send({ t: 'msg', body: { k: 'pair-req', nonce: n, ts, name: 'x', proof: await hmac(new Uint8Array(16), message), sig: await sign(phone.privateKey, message) } });
    assert.equal((await s.next()).body.k, 'pair-denied');
    const offer = 'v=0\r\n';
    const n2 = nonce();
    s.send({ t: 'msg', body: { k: 'offer', nonce: n2, ts, sdp: offer, sig: await sign(phone.privateKey, msg.offer(mac.id, phone.id, n2, ts, await sha256B64(offer))) } });
    assert.equal((await s.next()).body.code, 'not-paired');
    s.ws.close(); macSock.ws.close();
  } finally { await srv.close(); }
});

test('base64url helpers round-trip', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(65));
  assert.deepEqual(b64urlDecode(b64url(bytes)), bytes);
});

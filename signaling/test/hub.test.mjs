import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../server.mjs';
import { b64urlEncode, deviceId } from '../core.mjs';

async function makeKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    pub: b64urlEncode(raw),
    id: await deviceId(raw),
    sign: async (msg) => b64urlEncode(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(msg)))),
  };
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`);
  const queue = [];
  const waiters = [];
  let closeInfo = null;
  const closed = new Promise((ok) => ws.addEventListener('close', (e) => { closeInfo = { code: e.code, reason: e.reason }; ok(closeInfo); }));
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    const w = waiters.shift();
    if (w) w(m); else queue.push(m);
  });
  const opened = new Promise((ok, bad) => { ws.addEventListener('open', ok); ws.addEventListener('error', bad); });
  return {
    ws, opened, closed,
    send: (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o)),
    next: (ms = 2000) => queue.length ? Promise.resolve(queue.shift()) : new Promise((ok, bad) => {
      const timer = setTimeout(() => bad(new Error('timeout waiting for message')), ms);
      waiters.push((m) => { clearTimeout(timer); ok(m); });
    }),
    get closeInfo() { return closeInfo; },
  };
}

async function macOnline(port, key) {
  const c = client(port);
  await c.opened;
  c.send({ t: 'hello', role: 'mac', v: 1 });
  const ch = await c.next();
  assert.equal(ch.t, 'challenge');
  c.send({ t: 'auth', pub: key.pub, sig: await key.sign('tr-sig-v1|mac-auth|' + ch.nonce) });
  const ready = await c.next();
  assert.deepEqual(ready, { t: 'ready', macId: key.id });
  return c;
}

async function phoneConnect(port, key, macId) {
  const c = client(port);
  await c.opened;
  c.send({ t: 'hello', role: 'phone', v: 1 });
  const ch = await c.next();
  c.send({ t: 'connect', macId, pub: key.pub, sig: await key.sign('tr-sig-v1|phone-auth|' + ch.nonce + '|' + macId) });
  return c;
}

const quiet = () => {};

test('mac registers, phone reaches it, messages relay both ways', async () => {
  const srv = await startServer({ port: 0, log: quiet });
  try {
    const macKey = await makeKey();
    const phoneKey = await makeKey();
    const mac = await macOnline(srv.port, macKey);
    const phone = await phoneConnect(srv.port, phoneKey, macKey.id);
    const ready = await phone.next();
    assert.equal(ready.t, 'ready');
    assert.equal(ready.peer, macKey.id);
    assert.match(ready.conn, /^c[0-9a-z]+$/);
    const joined = await mac.next();
    assert.equal(joined.t, 'peer-joined');
    assert.equal(joined.phoneId, phoneKey.id);
    assert.equal(joined.pub, phoneKey.pub);
    phone.send({ t: 'msg', body: { kind: 'offer', sdp: 'v=0' } });
    const got = await mac.next();
    assert.deepEqual(got, { t: 'msg', from: joined.peer, body: { kind: 'offer', sdp: 'v=0' } });
    mac.send({ t: 'msg', to: joined.peer, body: { kind: 'answer' } });
    assert.deepEqual(await phone.next(), { t: 'msg', from: macKey.id, body: { kind: 'answer' } });
    mac.send({ t: 'msg', to: 'nobody:c1', body: {} });
    assert.equal((await mac.next()).code, 'no-peer');
    phone.ws.close();
    assert.equal((await mac.next()).t, 'peer-left');
    mac.ws.close();
  } finally { await srv.close(); }
});

test('phone gets offline when the mac is not connected', async () => {
  const srv = await startServer({ port: 0, log: quiet });
  try {
    const macKey = await makeKey();
    const phone = await phoneConnect(srv.port, await makeKey(), macKey.id);
    assert.deepEqual(await phone.next(), { t: 'error', code: 'offline' });
    assert.equal((await phone.closed).code, 4004);
  } finally { await srv.close(); }
});

test('a signature by another key is refused, so a mac id cannot be taken over', async () => {
  const srv = await startServer({ port: 0, log: quiet });
  try {
    const real = await makeKey();
    const attacker = await makeKey();
    const c = client(srv.port);
    await c.opened;
    c.send({ t: 'hello', role: 'mac', v: 1 });
    const ch = await c.next();
    c.send({ t: 'auth', pub: real.pub, sig: await attacker.sign('tr-sig-v1|mac-auth|' + ch.nonce) });
    assert.equal((await c.closed).code, 4001);
    // Replaying a valid signature for another nonce fails too.
    const d = client(srv.port);
    await d.opened;
    d.send({ t: 'hello', role: 'mac', v: 1 });
    await d.next();
    d.send({ t: 'auth', pub: real.pub, sig: await real.sign('tr-sig-v1|mac-auth|' + ch.nonce) });
    assert.equal((await d.closed).code, 4001);
  } finally { await srv.close(); }
});

test('a phone can only talk to the mac it connected to', async () => {
  const srv = await startServer({ port: 0, log: quiet });
  try {
    const macA = await makeKey();
    const macB = await makeKey();
    const a = await macOnline(srv.port, macA);
    const b = await macOnline(srv.port, macB);
    const phone = await phoneConnect(srv.port, await makeKey(), macA.id);
    await phone.next();
    await a.next(); // peer-joined
    phone.send({ t: 'msg', to: macB.id, body: 'hi' });
    const got = await a.next();
    assert.equal(got.body, 'hi');
    await assert.rejects(b.next(300));
    a.ws.close(); b.ws.close(); phone.ws.close();
  } finally { await srv.close(); }
});

test('the newest mac connection replaces the old one', async () => {
  const srv = await startServer({ port: 0, log: quiet });
  try {
    const key = await makeKey();
    const first = await macOnline(srv.port, key);
    const second = await macOnline(srv.port, key);
    assert.equal((await first.closed).code, 4009);
    second.ws.close();
  } finally { await srv.close(); }
});

test('flooding and oversized frames close the socket', async () => {
  const srv = await startServer({ port: 0, log: quiet });
  try {
    const mac = await macOnline(srv.port, await makeKey());
    for (let i = 0; i < 40; i++) mac.send({ t: 'ping' });
    assert.equal((await mac.closed).code, 4029);
    const big = await macOnline(srv.port, await makeKey());
    big.send({ t: 'msg', to: 'x', body: 'a'.repeat(20000) });
    assert.ok([1009, 1006].includes((await big.closed).code));
    const bad = client(srv.port);
    await bad.opened;
    bad.send({ t: 'hello', role: 'mac', v: 99 });
    assert.equal((await bad.closed).code, 4000);
  } finally { await srv.close(); }
});

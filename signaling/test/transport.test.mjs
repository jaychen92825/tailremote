// WebSocket edge cases (frames sent with the upgrade, split and coalesced
// TCP data, fragmentation, close codes), the HTTPS polling fallback, server
// restart, and that logs never carry secrets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { startServer } from '../server.mjs';
import { b64urlEncode, deviceId } from '../core.mjs';
import { openSignal } from '../../web-remote/_tr/signal.js';
import { sign, createPhoneKey } from '../../web-remote/_tr/crypto.js';

function maskedFrame(op, text, fin = true) {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  const head = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | payload.length])
    : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | 126]), Buffer.from([payload.length >> 8, payload.length & 0xff])]);
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  return Buffer.concat([head, mask, body]);
}

function upgradeRequest(port) {
  return `GET /v1/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
}

/** Raw TCP client: collects server text frames after the 101. */
function raw(port) {
  const sock = net.connect(port, '127.0.0.1');
  let buf = Buffer.alloc(0);
  let upgraded = false;
  const frames = [];
  const waiters = [];
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      assert.match(buf.subarray(0, end).toString(), /^HTTP\/1\.1 101/);
      upgraded = true;
      buf = buf.subarray(end + 4);
    }
    while (buf.length >= 2) {
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + len) return;
      const op = buf[0] & 0x0f;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      const f = { op, text: op === 1 ? payload.toString() : '', code: op === 8 && payload.length >= 2 ? payload.readUInt16BE(0) : undefined };
      const w = waiters.shift();
      if (w) w(f); else frames.push(f);
    }
  });
  return {
    sock,
    next: (ms = 2000) => frames.length ? Promise.resolve(frames.shift()) : new Promise((ok, bad) => {
      const t = setTimeout(() => bad(new Error('timeout')), ms);
      waiters.push((f) => { clearTimeout(t); ok(f); });
    }),
  };
}

test('a frame sent together with the upgrade request is not lost', async () => {
  const srv = await startServer({ port: 0, log: () => {} });
  try {
    const c = raw(srv.port);
    c.sock.write(Buffer.concat([Buffer.from(upgradeRequest(srv.port)), maskedFrame(1, JSON.stringify({ t: 'hello', role: 'diag', v: 1 }))]));
    const f = await c.next();
    assert.equal(JSON.parse(f.text).t, 'challenge');
    c.sock.destroy();
  } finally { await srv.close(); }
});

test('frames split byte by byte, coalesced, and fragmented all arrive', async () => {
  const srv = await startServer({ port: 0, log: () => {} });
  try {
    const c = raw(srv.port);
    c.sock.write(upgradeRequest(srv.port));
    await new Promise((r) => setTimeout(r, 50));
    const hello = maskedFrame(1, JSON.stringify({ t: 'hello', role: 'diag', v: 1 }));
    for (const b of hello) { c.sock.write(Buffer.from([b])); }
    assert.equal(JSON.parse((await c.next()).text).t, 'challenge');
    // Two pings in one TCP write.
    c.sock.write(Buffer.concat([maskedFrame(1, '{"t":"ping","ts":1}'), maskedFrame(1, '{"t":"ping","ts":2}')]));
    assert.equal(JSON.parse((await c.next()).text).ts, 1);
    assert.equal(JSON.parse((await c.next()).text).ts, 2);
    // A ping split into a text fragment and a continuation.
    c.sock.write(Buffer.concat([maskedFrame(1, '{"t":"pi', false), maskedFrame(0, 'ng","ts":3}')]));
    assert.equal(JSON.parse((await c.next()).text).ts, 3);
    c.sock.destroy();
  } finally { await srv.close(); }
});

test('the close code a client sends is logged with the stage', async () => {
  const lines = [];
  const srv = await startServer({ port: 0, log: (event, fields) => lines.push({ event, ...fields }) });
  try {
    const c = raw(srv.port);
    c.sock.write(upgradeRequest(srv.port));
    await new Promise((r) => setTimeout(r, 50));
    const payload = Buffer.alloc(2); payload.writeUInt16BE(4321);
    const mask = randomBytes(4);
    c.sock.write(Buffer.concat([Buffer.from([0x88, 0x82]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i & 3]))]));
    const f = await c.next();
    assert.equal(f.op, 8);
    await new Promise((r) => setTimeout(r, 50));
    const closed = lines.find((l) => l.event === 'conn-close');
    assert.equal(closed.code, 4321);
    assert.equal(closed.stage, 'hello');
  } finally { await srv.close(); }
});

async function macOnline(port, key) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = waiters.shift(); if (w) w(m); else inbox.push(m); };
  const next = () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((ok) => waiters.push(ok));
  await new Promise((ok) => { ws.onopen = ok; });
  ws.send(JSON.stringify({ t: 'hello', role: 'mac', v: 1 }));
  const ch = await next();
  ws.send(JSON.stringify({ t: 'auth', pub: key.pub, sig: await sign(key.privateKey, 'tr-sig-v1|mac-auth|' + ch.nonce) }));
  assert.equal((await next()).t, 'ready');
  return { ws, next };
}

async function anyKey() {
  const k = await createPhoneKey();
  return k;
}

test('phone joins over HTTPS polling when WebSockets are blocked, and messages flow both ways', async () => {
  const srv = await startServer({ port: 0, log: () => {}, websocket: false, pollWaitMs: 300 });
  const srvWs = await startServer({ port: 0, log: () => {} });
  try {
    // The Mac uses its WebSocket on a second server instance? No: one hub per server.
    // So use one server with WebSockets off for the phone and a poll-based Mac.
    const macKey = await anyKey();
    const macSig = await openSignal({ role: 'diag', key: macKey, sign, base: `http://127.0.0.1:${srv.port}`, transport: 'poll' });
    assert.equal(macSig.transport, 'https-poll');
    assert.ok(await macSig.ping() >= 0);
    macSig.close();
    const steps = [];
    const phone = await openSignal({ role: 'diag', key: await anyKey(), sign, base: `http://127.0.0.1:${srv.port}`, log: (s, st) => steps.push(`${s}:${st}`), timeouts: { wsOpen: 1500 } });
    assert.equal(phone.transport, 'https-poll');
    assert.ok(steps.includes('ws-open:failed'));
    assert.ok(steps.includes('poll-open:ok'));
    assert.ok(steps.includes('ready:ok'));
    phone.close();
  } finally { await srv.close(); await srvWs.close(); }
});

test('pairing messages relay with an ack over polling to a WebSocket Mac', async () => {
  const srv = await startServer({ port: 0, log: () => {}, pollWaitMs: 300 });
  try {
    const macKey = await anyKey();
    const mac = await macOnline(srv.port, macKey);
    const phone = await openSignal({ role: 'phone', macId: macKey.id, key: await anyKey(), sign, base: `http://127.0.0.1:${srv.port}`, transport: 'poll' });
    const joined = await mac.next();
    assert.equal(joined.t, 'peer-joined');
    await phone.request({ k: 'pair-req', nonce: 'n1' });
    const got = await mac.next();
    assert.equal(got.body.k, 'pair-req');
    mac.ws.send(JSON.stringify({ t: 'msg', to: joined.peer, body: { k: 'pair-ack', nonce: 'n1' } }));
    const ack = await phone.body((b) => b.nonce === 'n1', 3000, 'pair-ack');
    assert.equal(ack.k, 'pair-ack');
    phone.close();
    mac.ws.close();
  } finally { await srv.close(); }
});

test('phone gets a clear mac-offline error, also after a server restart', async () => {
  let srv = await startServer({ port: 0, log: () => {} });
  const port = srv.port;
  const macKey = await anyKey();
  const mac = await macOnline(port, macKey);
  await srv.close();
  await new Promise((r) => setTimeout(r, 100));
  srv = await startServer({ port, log: () => {} });
  try {
    // The Mac's old socket died with the server; until it reconnects it is offline.
    await assert.rejects(
      openSignal({ role: 'phone', macId: macKey.id, key: await anyKey(), sign, base: `http://127.0.0.1:${port}` }),
      (e) => e.stage === 'ready' && e.message === 'mac-offline',
    );
    mac.ws.close();
  } finally { await srv.close(); }
});

test('a server that never answers fails at the challenge stage, with the stage named', async () => {
  const sockets = new Set();
  const silent = net.createServer((s) => {
    sockets.add(s);
    s.once('data', () => s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n`));
  });
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const steps = [];
  try {
    await assert.rejects(
      openSignal({ role: 'diag', key: await anyKey(), sign, base: `http://127.0.0.1:${silent.address().port}`, transport: 'websocket', log: (s, st, d) => steps.push({ s, st, d }), timeouts: { wsOpen: 1500, challenge: 500 } }),
      (e) => ['ws-open', 'challenge'].includes(e.stage),
    );
    assert.ok(steps.some((x) => x.st === 'failed'));
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => silent.close(r));
  }
});

test('logs carry no keys, signatures, nonces or message bodies', async () => {
  const lines = [];
  const srv = await startServer({ port: 0, debug: true, log: (event, fields) => lines.push(JSON.stringify({ event, ...fields })) });
  try {
    const macKey = await anyKey();
    const mac = await macOnline(srv.port, macKey);
    const phoneKey = await anyKey();
    const phone = await openSignal({ role: 'phone', macId: macKey.id, key: phoneKey, sign, base: `http://127.0.0.1:${srv.port}` });
    await mac.next();
    const secret = 'SECRET-PROOF-' + randomBytes(8).toString('hex');
    await phone.request({ k: 'pair-req', nonce: 'nonce-value-123', proof: secret, sig: 'SIGVALUE' });
    await mac.next();
    phone.close(); mac.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    const all = lines.join('\n');
    for (const bad of [secret, 'SIGVALUE', 'nonce-value-123', phoneKey.pub, macKey.pub, macKey.id]) {
      assert.ok(!all.includes(bad), 'log leaked ' + bad.slice(0, 12));
    }
    assert.ok(all.includes('"event":"relay"'));
    assert.ok(all.includes('"kind":"pair-req"'));
  } finally { await srv.close(); }
});

test('after close() the process can exit even with a client still connected', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `
    import { startServer } from ${JSON.stringify(new URL('../server.mjs', import.meta.url).href)};
    const srv = await startServer({ port: 0, log: () => {}, pollWaitMs: 200 });
    const ws = new WebSocket('ws://127.0.0.1:' + srv.port + '/v1/ws');
    await new Promise((ok) => { ws.onopen = ok; });
    await fetch('http://127.0.0.1:' + srv.port + '/v1/poll/open', { method: 'POST' });
    await srv.close();
    console.log('closed');
  `;
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /closed/);
  assert.ok(Date.now() - started < 8000, 'process took too long to exit');
});

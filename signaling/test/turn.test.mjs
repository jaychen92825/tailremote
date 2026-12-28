// Relay access: only for the Macs on the list, only when they ask, and only
// when the server has a TURN key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignalingHub, b64urlEncode, deviceId } from '../core.mjs';
import { TURN_TTL_S, cloudflareTurn } from '../turn.mjs';

const MAC = 'A'.repeat(22);
const ENV = { TURN_KEY_ID: 'key1', TURN_KEY_API_TOKEN: 'secret', TR_RELAY_MACS: `${MAC}, ${'B'.repeat(22)}` };
const URLS = ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp',
  'turns:turn.cloudflare.com:5349?transport=tcp', 'turn:turn.cloudflare.com:80?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp'];
const answer = (body, status = 201) => async () => new Response(JSON.stringify(body), { status });

test('no relay unless the key and the list of Macs are both set', () => {
  assert.ok(cloudflareTurn(ENV));
  for (const missing of Object.keys(ENV)) assert.equal(cloudflareTurn({ ...ENV, [missing]: '' }), null, missing);
  assert.equal(cloudflareTurn({ ...ENV, TR_RELAY_MACS: '*' }), null);
  assert.equal(cloudflareTurn(), null);
});

test('it asks Cloudflare with the key and passes on two addresses, never the key', async () => {
  const calls = [];
  const turn = cloudflareTurn(ENV, { fetch: async (url, init) => {
    calls.push({ url, init });
    return answer({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: URLS, username: 'u', credential: 'c' }] })();
  } });
  const servers = await turn.servers();
  assert.deepEqual(servers, [{ urls: [URLS[0], URLS[4]], username: 'u', credential: 'c' }]);
  assert.equal(calls[0].url, 'https://rtc.live.cloudflare.com/v1/turn/keys/key1/credentials/generate-ice-servers');
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: TURN_TTL_S });
  assert.doesNotMatch(JSON.stringify(servers), /secret|key1/);
});

test('an error or an answer without a TURN server is a failure', async () => {
  await assert.rejects(cloudflareTurn(ENV, { fetch: answer({}, 401) }).servers(), /HTTP 401/);
  await assert.rejects(cloudflareTurn(ENV, { fetch: answer({ iceServers: [{ urls: ['stun:x:1'] }] }) }).servers(), /no TURN server/);
});

// ---- Through the hub ----

async function macOn(hub) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const mac = { id: await deviceId(raw), sent: [], closed: null };
  const conn = { send: (text) => mac.sent.push(JSON.parse(text)), close: (code) => { mac.closed = code; } };
  hub.open(conn);
  mac.say = (m) => hub.message(conn, JSON.stringify(m));
  mac.login = async () => {
    await mac.say({ t: 'hello', role: 'mac', v: 1 });
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode('tr-sig-v1|mac-auth|' + mac.sent[0].nonce));
    await mac.say({ t: 'auth', pub: b64urlEncode(raw), sig: b64urlEncode(new Uint8Array(sig)) });
  };
  return mac;
}

test('a Mac on the list is told there is a relay and gets access when it asks', async () => {
  const logs = [];
  const servers = [{ urls: [URLS[0]], username: 'user-name', credential: 'pass-word' }];
  const allowed = new Set();
  const hub = new SignalingHub({ log: (event, fields) => logs.push({ event, ...fields }), turn: { allows: (id) => allowed.has(id), servers: async () => servers } });
  const mac = await macOn(hub);
  allowed.add(mac.id);
  await mac.login();
  assert.deepEqual(mac.sent[1], { t: 'ready', macId: mac.id, turn: true });
  await mac.say({ t: 'turn', id: 'r1' });
  assert.deepEqual(mac.sent[2], { t: 'turn', id: 'r1', servers });
  assert.equal(logs.filter((l) => l.event === 'turn-access' && l.ok).length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /user-name|pass-word/);
});

test('any other Mac gets nothing, and Cloudflare is not asked', async () => {
  let asked = 0;
  const hub = new SignalingHub({ turn: { allows: () => false, servers: async () => { asked += 1; return []; } } });
  const mac = await macOn(hub);
  await mac.login();
  assert.deepEqual(mac.sent[1], { t: 'ready', macId: mac.id });
  await mac.say({ t: 'turn', id: 'r1' });
  assert.deepEqual(mac.sent[2], { t: 'turn', id: 'r1', servers: null });
  assert.equal(asked, 0);
});

test('Cloudflare not answering leaves the Mac connected', async () => {
  const hub = new SignalingHub({ turn: { allows: () => true, servers: async () => { throw new Error('HTTP 500'); } } });
  const mac = await macOn(hub);
  await mac.login();
  await mac.say({ t: 'turn', id: 'r1' });
  assert.deepEqual(mac.sent[2], { t: 'turn', id: 'r1', servers: null });
  assert.equal(mac.closed, null);
});

test('a phone cannot ask the server itself', async () => {
  const hub = new SignalingHub({ turn: { allows: () => true, servers: async () => [] } });
  const phone = { sent: [], closed: null };
  const conn = { send: (text) => phone.sent.push(JSON.parse(text)), close: (code) => { phone.closed = code; } };
  hub.open(conn);
  conn.__tr.role = 'phone';
  conn.__tr.stage = 'ready';
  await hub.message(conn, JSON.stringify({ t: 'turn', id: 'r1' }));
  assert.equal(phone.closed, 4000);
  assert.deepEqual(phone.sent, []);
});

test('a key is tried with Cloudflare before it is stored', async () => {
  const { problem } = await import('../cloudflare/set-turn-key.mjs');
  const id = 'a'.repeat(32);
  const answers = (status, body = {}) => ({ fetch: async () => ({ ok: status < 300, status, json: async () => body }) });
  const good = { iceServers: [{ urls: ['turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }] };
  assert.equal(await problem(id, 's', answers(201, good)), '');
  assert.match(await problem(id.slice(12), 's', answers(201, good)), /has 20/);
  assert.match(await problem(id, '', answers(201, good)), /empty/);
  assert.match(await problem(id, 's', answers(404)), /not Serverless SFU/);
  assert.match(await problem(id, 's', answers(401)), /does not belong/);
  assert.match(await problem(id, 's', answers(500)), /HTTP 500/);
});

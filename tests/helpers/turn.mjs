// A TURN server for tests (RFC 8656 over UDP, IPv4), just enough of it for a
// browser: one user, no limits. Counts what goes through it.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import dgram from 'node:dgram';
import os from 'node:os';

const COOKIE = 0x2112a442;
const REALM = 'tests';
const A = { user: 0x06, integrity: 0x08, error: 0x09, channel: 0x0c, lifetime: 0x0d, peer: 0x12, data: 0x13, realm: 0x14, nonce: 0x15, relayed: 0x16, transport: 0x19, mapped: 0x20 };
const ALLOCATE = 0x003, REFRESH = 0x004, SEND = 0x006, DATA = 0x007, PERMISSION = 0x008, CHANNEL = 0x009;

const lanAddress = () => Object.values(os.networkInterfaces()).flat()
  .find((a) => a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))?.address || '127.0.0.1';

function parse(buf) {
  const attrs = [];
  for (let at = 20; at + 4 <= buf.length;) {
    const type = buf.readUInt16BE(at);
    const size = buf.readUInt16BE(at + 2);
    attrs.push({ type, value: buf.subarray(at + 4, at + 4 + size), at });
    at += 4 + size + ((4 - (size % 4)) % 4);
  }
  const type = buf.readUInt16BE(0);
  return { method: type & 0x3eef, kind: type & 0x0110, id: buf.subarray(8, 20), get: (t) => attrs.find((a) => a.type === t), all: (t) => attrs.filter((a) => a.type === t) };
}

function build(type, id, attrs, key) {
  const parts = attrs.flatMap(([t, v]) => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(t, 0);
    head.writeUInt16BE(v.length, 2);
    return [head, v, Buffer.alloc((4 - (v.length % 4)) % 4)];
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(body.length + (key ? 24 : 0), 2);
  head.writeUInt32BE(COOKIE, 4);
  id.copy(head, 8);
  if (!key) return Buffer.concat([head, body]);
  const mac = createHmac('sha1', key).update(head).update(body).digest();
  return Buffer.concat([head, body, Buffer.from([0, A.integrity, 0, 20]), mac]);
}

function address({ address: ip, port }) {
  const out = Buffer.alloc(8);
  out[1] = 1;
  out.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  out.writeUInt32BE((ip.split('.').reduce((n, b) => n * 256 + Number(b), 0) ^ COOKIE) >>> 0, 4);
  return out;
}

function readAddress(value) {
  const ip = (value.readUInt32BE(4) ^ COOKIE) >>> 0;
  return { port: value.readUInt16BE(2) ^ (COOKIE >>> 16), address: [24, 16, 8, 0].map((s) => (ip >>> s) & 255).join('.') };
}

const seconds = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

/**
 * Resolves with { host, servers, stats, silence, close }; `servers` is what a
 * browser takes. `alias`: an address that means this computer to the relay and
 * leads nowhere without it, so that a test can be sure of the path.
 */
export async function startTurn({ username = 'phone', credential = randomBytes(12).toString('hex'), alias = '' } = {}) {
  const host = lanAddress();
  const key = createHash('md5').update(`${username}:${REALM}:${credential}`).digest();
  const nonce = Buffer.from(randomBytes(8).toString('hex'));
  const stats = { allocations: 0, refused: 0, toPeer: 0, fromPeer: 0 };
  const clients = new Map(); // "ip:port" -> { relay, allowed, channels, peers }
  const server = dgram.createSocket('udp4');

  const authorized = (buf, m) => {
    const sent = m.get(A.integrity);
    if (!sent || m.get(A.user)?.value.toString() !== username) return false;
    const covered = Buffer.from(buf.subarray(0, sent.at));
    covered.writeUInt16BE(sent.at - 20 + 24, 2);
    return timingSafeEqual(createHmac('sha1', key).update(covered).digest(), sent.value);
  };

  const allocate = async (from, name) => {
    const relay = dgram.createSocket('udp4');
    const client = { relay, allowed: new Set(), channels: new Map(), peers: new Map() };
    clients.set(name, client);
    relay.on('message', (data, { address: ip, port }) => {
      const peer = { address: alias && ip === host ? alias : ip, port };
      if (client.silent || !client.allowed.has(peer.address)) return;
      stats.fromPeer += 1;
      const channel = client.peers.get(`${peer.address}:${peer.port}`);
      if (channel) {
        const head = Buffer.alloc(4);
        head.writeUInt16BE(channel, 0);
        head.writeUInt16BE(data.length, 2);
        server.send(Buffer.concat([head, data]), from.port, from.address);
      } else {
        server.send(build(DATA | 0x0010, randomBytes(12), [[A.peer, address(peer)], [A.data, data]]), from.port, from.address);
      }
    });
    await new Promise((ok) => relay.bind(0, '0.0.0.0', ok));
    stats.allocations += 1;
    return client;
  };

  server.on('message', async (buf, from) => {
    const name = `${from.address}:${from.port}`;
    let client = clients.get(name);
    if (client?.silent) return;
    const toPeer = (data, peer) => { stats.toPeer += 1; client.relay.send(data, peer.port, peer.address === alias ? host : peer.address); };
    if (buf[0] >= 0x40 && buf[0] < 0x80) {
      const peer = client?.channels.get(buf.readUInt16BE(0));
      if (peer) toPeer(buf.subarray(4, 4 + buf.readUInt16BE(2)), peer);
      return;
    }
    if (buf.length < 20 || buf.readUInt32BE(4) !== COOKIE) return;
    const m = parse(buf);
    const reply = (kind, attrs, signed) => server.send(build(m.method | kind, m.id, attrs, signed ? key : null), from.port, from.address);
    if (m.kind === 0x0010) {
      const peer = m.method === SEND && client && readAddress(m.get(A.peer).value);
      if (peer && client.allowed.has(peer.address)) toPeer(m.get(A.data).value, peer);
      return;
    }
    if (m.kind !== 0) return;
    if (m.method === 0x001) { reply(0x0100, [[A.mapped, address(from)]]); return; }
    if (!authorized(buf, m)) {
      if (m.get(A.integrity)) stats.refused += 1;
      reply(0x0110, [[A.error, Buffer.concat([Buffer.from([0, 0, 4, 1]), Buffer.from('Unauthorized')])], [A.realm, Buffer.from(REALM)], [A.nonce, nonce]]);
      return;
    }
    if (m.method === ALLOCATE) {
      client ??= await allocate(from, name);
      reply(0x0100, [[A.relayed, address({ address: host, port: client.relay.address().port })], [A.lifetime, seconds(600)], [A.mapped, address(from)]], true);
    } else if (m.method === REFRESH) {
      const left = m.get(A.lifetime)?.value.readUInt32BE(0) ?? 600;
      if (left === 0 && client) { client.relay.close(); clients.delete(name); }
      reply(0x0100, [[A.lifetime, seconds(left && 600)]], true);
    } else if (m.method === PERMISSION && client) {
      for (const p of m.all(A.peer)) client.allowed.add(readAddress(p.value).address);
      reply(0x0100, [], true);
    } else if (m.method === CHANNEL && client) {
      const peer = readAddress(m.get(A.peer).value);
      const number = m.get(A.channel).value.readUInt16BE(0);
      client.allowed.add(peer.address);
      client.channels.set(number, peer);
      client.peers.set(`${peer.address}:${peer.port}`, number);
      reply(0x0100, [], true);
    }
  });
  await new Promise((ok) => server.bind(0, '0.0.0.0', ok));
  return {
    host,
    servers: [{ urls: [`turn:${host}:${server.address().port}?transport=udp`], username, credential }],
    stats,
    /** From now on nothing passes on the connections there are, and nobody is told; new ones work. */
    silence: () => { for (const c of clients.values()) c.silent = true; },
    /** They work again. */
    resume: () => { for (const c of clients.values()) c.silent = false; },
    close: () => { for (const c of clients.values()) c.relay.close(); clients.clear(); server.close(); },
  };
}

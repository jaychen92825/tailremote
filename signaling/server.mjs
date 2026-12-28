#!/usr/bin/env node
// TailRemote signaling service, self-hosted / local reference implementation.
//
//   node signaling/server.mjs            # http://127.0.0.1:8787
//   PORT=8787 HOST=0.0.0.0 STATIC_DIR=web-remote TR_SIGNAL_DEBUG=1 node signaling/server.mjs
//
// Serves the remote bootstrap page (STATIC_DIR, default ../web-remote), the
// WebSocket at /v1/ws, and the same protocol over HTTPS long polling at
// /v1/poll/* for networks or proxies where WebSockets don't get through.
// Put it behind HTTPS for phones: the bootstrap needs a secure context.
//
// Logs: one JSON object per line on stdout. Connection ids match the "conn"
// the phone page shows in its diagnostics. Message bodies, keys, signatures,
// nonces and pairing data are never logged. TR_SIGNAL_DEBUG=1 adds the
// per-message events (hello, auth, relay). A TURN relay is optional: turn.mjs.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignalingHub } from './core.mjs';
import { cloudflareTurn } from './turn.mjs';
import { acceptWebSocket } from './ws.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml' };
const DEBUG_EVENTS = new Set(['hello', 'relay', 'conn-open', 'auth']);

export function makeLogger({ debug = false, write = (line) => process.stdout.write(line + '\n') } = {}) {
  return (event, fields = {}) => {
    if (!debug && DEBUG_EVENTS.has(event) && !(event === 'auth' && fields.ok === false)) return;
    const clean = {};
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) clean[k] = v;
    write(JSON.stringify({ ts: new Date().toISOString(), event, ...clean }));
  };
}

/** Short user-agent family for logs (no versions beyond the major). */
function uaFamily(ua = '') {
  const m = ua.match(/(Chrome|CriOS|Firefox|Safari|Edg)\/(\d+)/);
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  if (m) return `${m[1]} ${m[2]}${os ? ' ' + os : ''}`;
  if (/CFNetwork|Darwin/.test(ua)) return 'URLSession';
  if (/node|undici/i.test(ua)) return 'node';
  return ua ? 'other' : 'none';
}

/** Long-polling stand-in for a WebSocket: the hub sees the same connection API. */
class PollConnection {
  constructor() {
    this.queue = [];
    this.waiter = null;
    this.closedInfo = null;
    this.lastPoll = Date.now();
    this.onclose = () => {};
  }
  send(text) {
    if (this.closedInfo) return;
    this.queue.push(text);
    this._wake();
  }
  close(code = 1000, reason = '') {
    if (this.closedInfo) return;
    this.closedInfo = { code, reason: String(reason) };
    this._wake();
    this.onclose(code, reason, false);
  }
  _wake() {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }
  /** Waits up to ms for messages; returns what is queued (and close info once closed). */
  async take(ms) {
    this.lastPoll = Date.now();
    if (!this.queue.length && !this.closedInfo) {
      await new Promise((ok) => {
        const timer = setTimeout(() => { this.waiter = null; ok(); }, ms);
        this.waiter = () => { clearTimeout(timer); ok(); };
      });
    }
    this.lastPoll = Date.now();
    const msgs = this.queue.splice(0);
    return { msgs, closed: this.queue.length === 0 ? this.closedInfo : null };
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function startServer({ port = 8787, host = '127.0.0.1', staticDir = resolve(here, '../web-remote'), log, debug = false, pollWaitMs = 25_000, websocket = true, turn = null } = {}) {
  const emit = typeof log === 'function' ? log : makeLogger({ debug });
  const hub = new SignalingHub({ log: emit, turn });
  const polls = new Map(); // sid -> PollConnection
  const upgraded = new Set(); // WebSocket sockets: server.close() doesn't track them
  const root = resolve(staticDir);

  const json = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  async function handlePoll(req, res, url) {
    const action = url.pathname.slice('/v1/poll/'.length);
    if (action === 'open' && req.method === 'POST') {
      if (polls.size >= 500) return json(res, 503, { error: 'busy' });
      const sid = randomBytes(16).toString('base64url');
      const conn = new PollConnection();
      polls.set(sid, conn);
      conn.onclose = (code, reason) => { hub.close(conn, code, reason); setTimeout(() => polls.delete(sid), 30_000).unref(); };
      hub.open(conn, { transport: 'poll', log: { ua: uaFamily(req.headers['user-agent']), http: req.httpVersion } });
      return json(res, 200, { sid });
    }
    const conn = polls.get(url.searchParams.get('sid') || '');
    if (!conn) return json(res, 404, { error: 'no-session' });
    if (action === 'send' && req.method === 'POST') {
      let frames;
      try { frames = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return json(res, e.status || 400, { error: 'bad-body' }); }
      if (!Array.isArray(frames) || frames.length > 20) return json(res, 400, { error: 'bad-body' });
      for (const text of frames) await hub.message(conn, String(text));
      return json(res, 200, { ok: true });
    }
    if (action === 'recv' && req.method === 'GET') {
      const out = await conn.take(Math.min(pollWaitMs, 25_000));
      if (out.closed) polls.delete(url.searchParams.get('sid'));
      return json(res, 200, out);
    }
    if (action === 'close' && req.method === 'POST') {
      conn.close(1000, 'client-close');
      polls.delete(url.searchParams.get('sid'));
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'unknown' });
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); return res.end('ok'); }
      if (url.pathname.startsWith('/v1/poll/')) return await handlePoll(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const file = normalize(join(root, rel));
      if (!file.startsWith(root + sep)) { res.writeHead(404); return res.end(); }
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      if (!res.headersSent) { res.writeHead(e.code === 'ENOENT' || e.code === 'EISDIR' ? 404 : 500, { 'content-type': 'text/plain' }); }
      res.end(e.code === 'ENOENT' || e.code === 'EISDIR' ? 'not found' : 'error');
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url, 'http://x').pathname;
    const info = { ua: uaFamily(req.headers['user-agent']), http: req.httpVersion, head: head?.length || 0,
      ext: req.headers['sec-websocket-extensions'] ? 'yes' : 'no' };
    if (path !== '/v1/ws' || !websocket) { emit('upgrade-rejected', { ...info, path: path.slice(0, 32) }); socket.destroy(); return; }
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    const ws = acceptWebSocket(req, socket, head, { maxPayload: 16 * 1024 });
    if (!ws) { emit('upgrade-rejected', { ...info, reason: 'not-websocket' }); return; }
    emit('upgrade', info);
    hub.open(ws, { transport: 'ws', log: info });
    ws.onmessage = (text) => { hub.message(ws, text).catch((e) => emit('hub-error', { error: e.message })); };
    ws.onclose = (code, reason, byPeer) => hub.close(ws, code, (byPeer ? 'peer: ' : '') + (reason || ''));
  });
  server.on('clientError', (err, socket) => { emit('client-error', { error: err.code || err.message }); socket.destroy(); });

  const sweeper = setInterval(() => {
    hub.sweep();
    const now = Date.now();
    for (const [sid, conn] of polls) {
      if (!conn.closedInfo && now - conn.lastPoll > 60_000) conn.close(4008, 'poll-idle');
      if (conn.closedInfo && now - conn.lastPoll > 60_000) polls.delete(sid);
    }
  }, 15_000);
  sweeper.unref();
  return new Promise((ok) => server.listen(port, host, () => {
    emit('listening', { host, port: server.address().port, static: root, debug });
    // close(): stops everything so a process (or a test run) can exit.
    const close = () => new Promise((done) => {
      clearInterval(sweeper);
      for (const c of polls.values()) c.close(1001, 'server-stop');
      polls.clear();
      for (const sock of upgraded) sock.destroy();
      upgraded.clear();
      server.close(() => done());
      server.closeAllConnections?.();
    });
    ok({ server, hub, port: server.address().port, close });
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const debug = process.env.TR_SIGNAL_DEBUG === '1';
  startServer({
    port: Number(process.env.PORT || 8787),
    host: process.env.HOST || '127.0.0.1',
    staticDir: process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : undefined,
    debug,
    log: makeLogger({ debug }),
    turn: cloudflareTurn(process.env),
  });
}

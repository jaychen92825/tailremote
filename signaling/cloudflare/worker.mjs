// TailRemote signaling on Cloudflare Workers + one Durable Object.
//
// The same protocol and routing as the Node server (../core.mjs), so phones
// and the Mac can reach it from any network, with or without Tailscale:
//   /v1/ws    WebSocket (into the SignalHub Durable Object)
//   /healthz  "ok"
//   anything else: the remote bootstrap page (../../web-remote, as static
//   assets), with the same headers the Node server sends.
// HTTPS long polling (/v1/poll/*) isn't offered here: the phone tries the
// WebSocket first and only needs polling where a proxy breaks WebSockets.
//
// Security model unchanged: the hub only checks that each socket holds the
// key for the id it claims; pairing, offers and answers are signed end to end
// by the devices, and the phone checks the Mac's answer against the key it
// pinned at pairing. The Mac only connects out; nothing on it is exposed.
// Logs (wrangler tail): one JSON line per event, never message bodies, keys,
// signatures, nonces or pairing data.
//
// Deploy with your own Cloudflare account: see README.md in this folder.
import { SignalingHub } from '../core.mjs';
import { cloudflareTurn } from '../turn.mjs';

const DEBUG_EVENTS = new Set(['hello', 'relay', 'conn-open', 'auth']);

export function makeLog({ debug = false, write = (line) => console.log(line) } = {}) {
  return (event, fields = {}) => {
    if (!debug && DEBUG_EVENTS.has(event) && !(event === 'auth' && fields.ok === false)) return;
    const clean = {};
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) clean[k] = v;
    write(JSON.stringify({ ts: new Date().toISOString(), event, ...clean }));
  };
}

/** Short user-agent family for logs (no versions beyond the major). */
export function uaFamily(ua = '') {
  const m = ua.match(/(Chrome|CriOS|Firefox|Safari|Edg)\/(\d+)/);
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  if (m) return `${m[1]} ${m[2]}${os ? ' ' + os : ''}`;
  if (/CFNetwork|Darwin/.test(ua)) return 'URLSession';
  return ua ? 'other' : 'none';
}

/**
 * Connects one accepted server-side WebSocket to the hub: the hub sees the
 * same send/close connection the Node server gives it.
 */
export function attachSocket(hub, socket, info = {}) {
  let closed = false;
  const conn = {
    send: (text) => { if (!closed) socket.send(text); },
    close: (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      // Close reasons are limited to 123 bytes.
      try { socket.close(code, String(reason).slice(0, 100)); } catch {}
    },
  };
  hub.open(conn, { transport: 'ws', log: info });
  socket.addEventListener('message', (e) => {
    if (typeof e.data !== 'string') { conn.close(1003, 'binary'); hub.close(conn, 1003, 'binary'); return; }
    hub.message(conn, e.data).catch(() => {});
  });
  socket.addEventListener('close', (e) => {
    const already = closed;
    closed = true;
    hub.close(conn, e.code, 'peer: ' + (e.reason || ''));
    if (!already) { try { socket.close(1000, 'bye'); } catch {} }
  });
  socket.addEventListener('error', () => {
    closed = true;
    hub.close(conn, 1006, 'error');
  });
  return conn;
}

/** The page headers the Node server sends with the bootstrap files. */
export function withPageHeaders(res) {
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-cache');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('cross-origin-opener-policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** One hub for everything (a personal setup: one Mac, a few phones). */
export class SignalHub {
  constructor(state, env) {
    this.state = state;
    this.hub = new SignalingHub({ log: makeLog({ debug: env?.TR_SIGNAL_DEBUG === '1' }), turn: cloudflareTurn(env) });
    this.sweeper = null;
  }

  async fetch(request) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('expected a WebSocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    attachSocket(this.hub, server, { ua: uaFamily(request.headers.get('user-agent') || '') });
    // Drops idle and half-open sockets, as the Node server does every 15 s.
    if (!this.sweeper) this.sweeper = setInterval(() => this.hub.sweep(), 15_000);
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') {
      return new Response('ok', { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/v1/ws') {
      return env.SIGNAL_HUB.get(env.SIGNAL_HUB.idFromName('hub')).fetch(request);
    }
    if (url.pathname.startsWith('/v1/')) {
      return new Response(JSON.stringify({ error: 'not-offered' }), {
        status: 404, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    return withPageHeaders(await env.ASSETS.fetch(request));
  },
};

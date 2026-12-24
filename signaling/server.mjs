#!/usr/bin/env node
// TailRemote signaling service, self-hosted / local reference implementation.
//
//   node signaling/server.mjs            # http://127.0.0.1:8787
//   PORT=8787 HOST=0.0.0.0 STATIC_DIR=web-remote node signaling/server.mjs
//
// Serves the remote bootstrap page (STATIC_DIR, default ../web-remote) and the
// WebSocket at /v1/ws. Put it behind HTTPS (a reverse proxy or a tunnel) for
// phones: the bootstrap needs a secure context. No database, no dependencies.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignalingHub } from './core.mjs';
import { acceptWebSocket } from './ws.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml' };

export function startServer({ port = 8787, host = '127.0.0.1', staticDir = resolve(here, '../web-remote'), log = console.log } = {}) {
  const hub = new SignalingHub({ log: (...a) => log('[hub]', ...a) });
  const root = resolve(staticDir);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(root, rel));
    if (!file.startsWith(root + sep)) { res.writeHead(404); return res.end(); }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/ws') { socket.destroy(); return; }
    const ws = acceptWebSocket(req, socket, { maxPayload: 16 * 1024 });
    if (!ws) return;
    hub.open(ws);
    ws.onmessage = (text) => { hub.message(ws, text).catch((e) => log('[hub] error', e.message)); };
    ws.onclose = () => hub.close(ws);
  });
  const sweeper = setInterval(() => hub.sweep(), 15_000);
  sweeper.unref();
  return new Promise((ok) => server.listen(port, host, () => {
    log(`TailRemote signaling on http://${host}:${server.address().port}  (WebSocket /v1/ws, static ${root})`);
    ok({ server, hub, port: server.address().port, close: () => { clearInterval(sweeper); server.close(); server.closeAllConnections?.(); } });
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer({
    port: Number(process.env.PORT || 8787),
    host: process.env.HOST || '127.0.0.1',
    staticDir: process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : undefined,
  });
}

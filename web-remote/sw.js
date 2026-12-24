// Service worker for the remote bootstrap page (design D3 in
// docs/NATIVE_P2P_IMPLEMENTATION.md). While a remote connection is up, every
// request from the viewer frame (the TailRemote app, "/", "*.js", "/api/...")
// is answered by the Mac through the page's DataChannel tunnel, so the viewer
// code and data come from the Mac itself, not from this server.
const OWN = ['/_tr/', '/v1/', '/sw.js', '/healthz'];
let bridgeClientId = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  if (event.data?.type === 'tr-bridge') bridgeClientId = event.source?.id || null;
  if (event.data?.type === 'tr-bridge-off' && event.source?.id === bridgeClientId) bridgeClientId = null;
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (OWN.some((p) => url.pathname === p || url.pathname.startsWith(p))) return;
  // A top-level page load of "/" belongs to the bootstrap server; only the
  // viewer frame and its subresources go to the Mac.
  if (event.request.mode === 'navigate' && event.request.destination !== 'iframe') return;
  event.respondWith(forward(event));
});

async function bridgeClient() {
  const known = bridgeClientId && await self.clients.get(bridgeClientId);
  if (known) return known;
  // The worker may have been restarted and forgotten the id: the bootstrap
  // page is the window under /_tr/.
  const all = await self.clients.matchAll({ type: 'window' });
  const found = all.find((c) => new URL(c.url).pathname.startsWith('/_tr/'));
  bridgeClientId = found?.id || null;
  return found || null;
}

async function forward(event) {
  const bridge = await bridgeClient();
  if (!bridge) return new Response('Not connected to a Mac', { status: 503, headers: { 'content-type': 'text/plain' } });
  const req = event.request;
  const url = new URL(req.url);
  const headers = {};
  for (const name of ['content-type', 'accept', 'range']) {
    const v = req.headers.get(name);
    if (v) headers[name] = v;
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
  const reply = await new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve({ status: 504, headers: {}, body: new Uint8Array(0) }), 65_000);
    channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    bridge.postMessage({ type: 'tr-request', method: req.method, path: url.pathname + url.search, headers, body }, [channel.port2]);
  });
  const out = new Headers();
  for (const [k, v] of Object.entries(reply.headers || {})) {
    if (!/^(content-length|transfer-encoding|connection|set-cookie)$/i.test(k)) out.set(k, v);
  }
  const status = reply.status >= 200 && reply.status <= 599 ? reply.status : 502;
  const noBody = req.method === 'HEAD' || status === 204 || status === 304;
  return new Response(noBody ? null : reply.body, { status, headers: out });
}

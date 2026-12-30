// Service worker for the remote bootstrap page (design D3 in
// docs/NATIVE_P2P_IMPLEMENTATION.md). While a remote connection is up, every
// request from the viewer frame (the TailRemote app, "/", "*.js", "/api/...")
// is answered by the Mac through the page's DataChannel tunnel, so the viewer
// code and data come from the Mac itself, not from this server.
//
// One worker serves every tab of this address, and each may show another Mac.
// So the viewer frame's address names the page it belongs to (`/?tr=<client
// id>`, see startBridge), and its requests go to that page and no other.
const SW_VERSION = 'sw-4'; // bump when the worker changes
const OWN = ['/_tr/', '/v1/', '/sw.js', '/healthz'];
const PAGE = 'tr';
// The page that asked last, for a frame that doesn't name its own.
let bridgeClientId = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  if (event.data?.type === 'tr-bridge') {
    bridgeClientId = event.source?.id || null;
    // Tells the page which worker version answered, so it can tell an old
    // cached worker from a missing one.
    event.source?.postMessage({ type: 'tr-bridge-ok', version: SW_VERSION, page: event.source.id });
  }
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

async function bridgeClient(event) {
  const { request } = event;
  // The frame's page load names the page itself; for what the frame asks for
  // after that, the address it was loaded from does.
  const frame = request.mode === 'navigate' ? request : event.clientId && await self.clients.get(event.clientId);
  const page = frame && new URL(frame.url).searchParams.get(PAGE);
  // Closed meanwhile: then nobody answers, least of all another tab's Mac.
  if (page) return await self.clients.get(page) || null;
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
  const bridge = await bridgeClient(event);
  if (!bridge) return new Response('Not connected to a Mac', { status: 503, headers: { 'content-type': 'text/plain' } });
  const req = event.request;
  const url = new URL(req.url);
  if (req.mode === 'navigate') for (const name of [PAGE, 'mac', 'more']) url.searchParams.delete(name);
  const headers = {};
  for (const name of ['content-type', 'accept', 'range']) {
    const v = req.headers.get(name);
    if (v) headers[name] = v;
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
  const reply = await new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); resolve({ status: 504, headers: {}, body: new Uint8Array(0) }); }, 65_000);
    channel.port1.onmessage = (e) => { clearTimeout(timer); channel.port1.close(); resolve(e.data); };
    bridge.postMessage({ type: 'tr-request', method: req.method, path: url.pathname + url.search, headers, body, nav: req.mode === 'navigate' }, [channel.port2]);
  });
  const out = frameableHeaders(reply.headers);
  const status = reply.status >= 200 && reply.status <= 599 ? reply.status : 502;
  const noBody = req.method === 'HEAD' || status === 204 || status === 304;
  return new Response(noBody ? null : reply.body, { status, headers: out });
}

/**
 * Response headers from the Mac, made usable inside the viewer frame.
 *
 * The Mac sends "X-Frame-Options: DENY" on every page so nothing can frame
 * TailRemote on its own address. Here the viewer has to run in a frame of the
 * bootstrap page, on this same origin, and Chrome refuses a DENY page in any
 * frame (it shows a broken-frame icon). So DENY becomes SAMEORIGIN and a CSP
 * frame-ancestors becomes 'self': still no other site can frame it.
 */
function frameableHeaders(headers) {
  const out = new Headers();
  for (const [k, v] of Object.entries(headers || {})) {
    const name = k.toLowerCase();
    if (/^(content-length|transfer-encoding|connection|set-cookie)$/.test(name)) continue;
    if (name === 'x-frame-options') { out.set(name, 'SAMEORIGIN'); continue; }
    if (name === 'content-security-policy') {
      const csp = String(v).split(';').map((d) => d.trim()).filter(Boolean)
        .map((d) => (/^frame-ancestors(\s|$)/i.test(d) ? "frame-ancestors 'self'" : d)).join('; ');
      out.set(name, csp);
      continue;
    }
    out.set(name, v);
  }
  return out;
}

// The remote bootstrap's service worker (web-remote/sw.js), run in a VM with
// a fake worker scope: which requests go to the Mac, and what the viewer
// frame gets back. 2.4.25 failed on real phones because the worker passed the
// Mac's "X-Frame-Options: DENY" through, and Chrome won't show such a page in
// a frame (broken-frame icon).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const ORIGIN = 'https://sig.example';
const SW = new URL('../web-remote/sw.js', import.meta.url);

/** Loads a service worker script; reply(msg) is what the bootstrap page answers. */
function loadWorker(source, reply) {
  const handlers = {};
  const sent = [];
  const bridge = {
    id: 'bridge', url: ORIGIN + '/_tr/',
    postMessage(msg, ports) {
      sent.push(msg);
      if (msg.type === 'tr-request') { ports[0].postMessage(reply(msg)); ports[0].close(); }
    },
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: async () => {}, get: async (id) => (id === bridge.id ? bridge : null), matchAll: async () => [bridge] },
  };
  vm.runInNewContext(source, { self, URL, Headers, Response, MessageChannel, setTimeout, clearTimeout, Uint8Array });
  // The bootstrap page registers itself as the bridge.
  handlers.message({ data: { type: 'tr-bridge' }, source: bridge });
  return {
    sent,
    fetch(url, { mode = 'no-cors', destination = '', method = 'GET' } = {}) {
      let responded = null;
      handlers.fetch({ request: { url: ORIGIN + url, mode, destination, method, headers: new Headers() }, respondWith: (p) => { responded = p; } });
      return responded;
    },
  };
}

const macPage = () => ({
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'content-length': '18', 'set-cookie': 'a=b' },
  body: new TextEncoder().encode('<video id=screen>'),
});

test('the viewer page from the Mac is allowed in a same-origin frame', async () => {
  const sw = loadWorker(fs.readFileSync(SW, 'utf8'), macPage);
  const res = await sw.fetch('/', { mode: 'navigate', destination: 'iframe' });
  assert.ok(res, 'frame navigation must go to the Mac');
  const r = await res;
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(r.headers.get('content-security-policy'), "default-src 'self'; frame-ancestors 'self'");
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(await r.text(), '<video id=screen>');
  assert.equal(sw.sent.find((m) => m.type === 'tr-request').nav, true);
});

test('the worker answers the bridge with its version', () => {
  const sw = loadWorker(fs.readFileSync(SW, 'utf8'), macPage);
  assert.match(sw.sent.find((m) => m.type === 'tr-bridge-ok')?.version || '', /^sw-/);
});

test('top-level pages and the bootstrap\'s own paths are not sent to the Mac', () => {
  const sw = loadWorker(fs.readFileSync(SW, 'utf8'), macPage);
  assert.equal(sw.fetch('/', { mode: 'navigate', destination: 'document' }), null);
  assert.equal(sw.fetch('/_tr/app.js'), null);
  assert.equal(sw.fetch('/v1/poll/open', { method: 'POST' }), null);
  assert.equal(sw.fetch('/sw.js'), null);
  assert.ok(sw.fetch('/app.js'));
  assert.ok(sw.fetch('/api/status'));
});

test('regression: the 2.4.25 worker passed X-Frame-Options: DENY to the frame', async (t) => {
  let old;
  try {
    old = execFileSync('git', ['show', 'bd9ff84:web-remote/sw.js'], { cwd: new URL('..', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { t.skip('2.4.25 not in this checkout'); return; }
  const r = await loadWorker(old, macPage).fetch('/', { mode: 'navigate', destination: 'iframe' });
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
});

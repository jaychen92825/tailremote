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
  const page = (id, log, answer) => ({
    id, url: ORIGIN + '/_tr/',
    postMessage(msg, ports) {
      log.push(msg);
      if (msg.type === 'tr-request') { ports[0].postMessage(answer(msg)); ports[0].close(); }
    },
  });
  const bridge = page('bridge', sent, reply);
  const clients = new Map([['bridge', bridge]]);
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: async () => {}, get: async (id) => clients.get(id) || null, matchAll: async () => [...clients.values()] },
  };
  vm.runInNewContext(source, { self, URL, Headers, Response, MessageChannel, setTimeout, clearTimeout, Uint8Array });
  // The bootstrap page registers itself as the bridge.
  handlers.message({ data: { type: 'tr-bridge' }, source: bridge });
  return {
    sent,
    /** Another tab with another Mac; what it was asked. */
    open(id, answer) {
      const log = [];
      clients.set(id, page(id, log, answer));
      handlers.message({ data: { type: 'tr-bridge' }, source: clients.get(id) });
      return log;
    },
    close: (id) => clients.delete(id),
    /** The viewer frame of a page, once it is loaded from `url`. */
    frame: (id, url) => clients.set(id, { id, url: ORIGIN + url }),
    fetch(url, { mode = 'no-cors', destination = '', method = 'GET', from = '' } = {}) {
      let responded = null;
      handlers.fetch({ clientId: from, request: { url: ORIGIN + url, mode, destination, method, headers: new Headers() }, respondWith: (p) => { responded = p; } });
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

test('each tab gets its answers from its own Mac', async () => {
  const says = (name) => () => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode(name) });
  const sw = loadWorker(fs.readFileSync(SW, 'utf8'), says('first'));
  const second = sw.open('second', says('second'));
  assert.equal(sw.sent.find((m) => m.type === 'tr-bridge-ok').page, 'bridge');
  assert.equal(second.find((m) => m.type === 'tr-bridge-ok').page, 'second');
  const text = async (url, options) => (await sw.fetch(url, options)).text();
  const load = { mode: 'navigate', destination: 'iframe' };
  assert.equal(await text('/?tr=bridge&mac=a&more=1', load), 'first');
  assert.equal(await text('/?tr=second&mac=b', load), 'second');
  // What names the page is this server's, not the Mac's.
  assert.equal(sw.sent.at(-1).path, '/');
  sw.frame('frame-1', '/?tr=bridge&mac=a');
  sw.frame('frame-2', '/display/7?tr=second&mac=b');
  assert.equal(await text('/api/status?x=1', { from: 'frame-1' }), 'first');
  assert.equal(await text('/app.js', { from: 'frame-2' }), 'second');
  assert.equal(sw.sent.at(-1).path, '/api/status?x=1');
  // A closed tab is not answered for by another one.
  sw.close('second');
  assert.equal((await sw.fetch('/api/status', { from: 'frame-2' })).status, 503);
  // A page from before this doesn't say whose frame it is: the last one to ask.
  sw.frame('old', '/');
  assert.equal(await text('/api/status', { from: 'old' }), 'first');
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

// What the remote page keeps on the phone, and unpacking of the Mac's answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { StaticCache, cacheable } from '../web-remote/_tr/static-cache.js';
import { T, TunnelClient, canInflate, frame } from '../web-remote/_tr/tunnel.js';

function fakeStorage() {
  const all = new Map();
  return {
    all,
    async open(name) {
      if (!all.has(name)) all.set(name, new Map());
      const files = all.get(name);
      return { match: async (p) => files.get(p)?.clone(), put: async (p, r) => { files.set(p, r); } };
    },
    keys: async () => [...all.keys()],
    delete: async (name) => all.delete(name),
  };
}
const file = (text) => ({ status: 200, headers: { 'content-type': 'text/javascript' }, body: new TextEncoder().encode(text) });

test('only web files are kept, never the page or the API', () => {
  for (const path of ['/app.js', '/style.css', '/i18n/zh-Hans.json', '/icon.png?v=2']) assert.equal(cacheable('GET', path), true, path);
  for (const path of ['/', '/index.html', '/api/status', '/api/apps/icon?bundle=a.png', '/../x.js']) assert.equal(cacheable('GET', path), false, path);
  assert.equal(cacheable('POST', '/app.js'), false);
});

test('files are kept per Mac and version, and a new version drops the old one', async () => {
  const storage = fakeStorage();
  const cache = new StaticCache('mac-a', storage);
  await cache.put('/app.js', file('before a version is known'));
  assert.equal(await cache.get('/app.js'), null);
  await cache.use('version-1');
  await cache.put('/app.js', file('one'));
  await cache.put('/missing.js', { ...file('no'), status: 404 });
  assert.equal(new TextDecoder().decode((await cache.get('/app.js')).body), 'one');
  assert.equal(await cache.get('/missing.js'), null);
  const other = new StaticCache('mac-b', storage);
  await other.use('version-1');
  assert.equal(await other.get('/app.js'), null);
  await cache.use('version-2');
  assert.equal(await cache.get('/app.js'), null);
  assert.deepEqual([...storage.all.keys()].sort(), ['tr-web:mac-a:version-2', 'tr-web:mac-b:version-1']);
  await StaticCache.forget('mac-a', storage);
  assert.deepEqual([...storage.all.keys()], ['tr-web:mac-b:version-1']);
});

test('a Mac that names no version gets no caching', async () => {
  const cache = new StaticCache('mac-a', fakeStorage());
  await cache.use(undefined);
  await cache.put('/app.js', file('x'));
  assert.equal(await cache.get('/app.js'), null);
});

test('a packed answer arrives unpacked, without the packing header', { skip: !canInflate }, async () => {
  const text = 'export const a = 1;\n'.repeat(200);
  const tunnel = new TunnelClient(async () => {});
  const answer = tunnel.request({ path: '/app.js' });
  await new Promise((r) => setTimeout(r, 0));
  const head = { s: 200, h: { 'x-tr-encoding': 'deflate-raw', 'content-type': 'text/javascript' } };
  tunnel.handle(frame(T.RES_HEAD, 1, new TextEncoder().encode(JSON.stringify(head))));
  tunnel.handle(frame(T.RES_BODY, 1, new Uint8Array(deflateRawSync(text))));
  tunnel.handle(frame(T.RES_END, 1));
  const res = await answer;
  assert.equal(new TextDecoder().decode(res.body), text);
  assert.deepEqual(res.headers, { 'content-type': 'text/javascript' });
});

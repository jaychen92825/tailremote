import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
const { api } = await import('../web/api.js');

test('a request that never answers gives up and is aborted', async (t) => {
  let aborted = false;
  t.mock.method(globalThis, 'fetch', (url, { signal } = {}) => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => { aborted = true; reject(signal.reason); });
  }));
  await assert.rejects(api('/api/windows', 'GET', undefined, { timeoutMs: 30 }), (e) => e.timeout === true);
  assert.equal(aborted, true);
});

test('the caller can still abort, and that is not reported as a timeout', async (t) => {
  t.mock.method(globalThis, 'fetch', (url, { signal } = {}) => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  }));
  const controller = new AbortController();
  const request = api('/api/offer', 'POST', {}, { signal: controller.signal, timeoutMs: 5000 });
  controller.abort(new Error('stop'));
  await assert.rejects(request, (e) => !e.timeout);
});

test('an answer in time passes through', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }));
  assert.deepEqual(await api('/api/windows'), { ok: true });
});

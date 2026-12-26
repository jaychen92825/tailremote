import test from 'node:test';
import assert from 'node:assert/strict';
import { b64url, installUnlock, unb64url, unlockSupported } from '../web/unlock.js';

test('base64url round trip without padding', () => {
  const bytes = new Uint8Array([251, 255, 0, 1, 2, 62, 63]);
  const text = b64url(bytes);
  assert.equal(/[+/=]/.test(text), false);
  assert.deepEqual(Array.from(unb64url(text)), Array.from(bytes));
});

test('passkeys only on https with a domain name', () => {
  const win = { PublicKeyCredential: function () {}, isSecureContext: true };
  assert.equal(unlockSupported({ protocol: 'https:', hostname: 'mac.tail1234.ts.net' }, win), true);
  assert.equal(unlockSupported({ protocol: 'https:', hostname: '100.101.102.103' }, win), false);
  assert.equal(unlockSupported({ protocol: 'http:', hostname: 'mac.tail1234.ts.net' }, win), false);
  assert.equal(unlockSupported({ protocol: 'https:', hostname: 'mac.tail1234.ts.net' }, { isSecureContext: true }), false);
});

// The Mac's answers and the phone's passkeys, faked: `answers` maps
// "METHOD path" to a body, or to [status, body].
async function unlockPage(answers, { create, get, stored = '' } = {}) {
  const calls = [];
  const toasts = [];
  const store = new Map(stored ? [['tailremote.unlockCredential:mac.example.com', stored]] : []);
  const defs = {
    window: globalThis,
    isSecureContext: true,
    PublicKeyCredential: function PublicKeyCredential() {},
    location: { protocol: 'https:', hostname: 'mac.example.com', host: 'mac.example.com' },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    document: { visibilityState: 'visible', addEventListener() {} },
    navigator: { userAgent: 'Android', credentials: { create, get } },
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (path, { method }) => {
      calls.push(method + ' ' + path);
      const answer = answers[method + ' ' + path];
      const [status, body] = Array.isArray(answer) ? answer : [answer ? 200 : 404, answer || { error: 'none' }];
      return { ok: status < 400, status, text: async () => JSON.stringify(body) };
    },
  };
  const old = Object.fromEntries(Object.keys(defs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, value] of Object.entries(defs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  const button = {}, overlay = {};
  installUnlock({ button, overlay, getHost: () => ({ platform: 'macos' }), showToast: (text) => toasts.push(text) });
  const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise((done) => setImmediate(done)); };
  await settle();
  return {
    calls, toasts, button, overlay, store,
    tap: async (control) => { control.onclick(); await settle(); },
    end: () => { for (const [k, d] of Object.entries(old)) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; },
  };
}
const challenge = b64url(new Uint8Array([1, 2, 3]));
const creation = { challenge, rp: { id: 'mac.example.com' }, user: { id: challenge, name: 'x' } };
const refused = Object.assign(new Error('no'), { name: 'NotAllowedError' });
const bytes = new Uint8Array([9, 9]).buffer;
const newKey = { rawId: bytes, response: { getPublicKey: () => bytes, clientDataJSON: bytes } };

test('a tap shows why the Mac refused, not "tap again"', async () => {
  const page = await unlockPage({
    'GET /api/unlock': { enabled: true, locked: false, devices: [] },
    'POST /api/unlock/register/options': [400, { error: 'This address cannot be used.' }],
  });
  try {
    await page.tap(page.button);
    assert.deepEqual(page.toasts, ['This address cannot be used.']);
  } finally { page.end(); }
});

test('an address without passkeys has no unlock buttons', async () => {
  const page = await unlockPage({ 'GET /api/unlock': { enabled: true, locked: true, devices: [], available: false } });
  try {
    assert.equal(page.button.hidden, true);
    assert.equal(page.overlay.hidden, true);
    assert.deepEqual(page.calls, ['GET /api/unlock']);
  } finally { page.end(); }
});

test('a request fetched only at the tap still sets the device up', async () => {
  const answers = {
    'GET /api/unlock': { enabled: true, locked: false, devices: [] },
    'POST /api/unlock/register/options': [503, { error: 'busy' }],
    // From here on the Mac lists the device, still waiting to be allowed.
    get 'POST /api/unlock/register'() {
      answers['GET /api/unlock'] = { ...answers['GET /api/unlock'], devices: [{ id: b64url(bytes), pending: true }] };
      return { ok: true };
    },
  };
  let made = 0;
  const page = await unlockPage(answers, { create: async () => { made += 1; return newKey; } });
  try {
    answers['POST /api/unlock/register/options'] = creation;
    await page.tap(page.button);
    assert.equal(made, 1);
    assert.ok(page.calls.includes('POST /api/unlock/register'));
    assert.equal(page.store.size, 1);
  } finally { page.end(); }
});

test('a browser that wants a fresh tap gets one, and that one works', async () => {
  const answers = {
    'GET /api/unlock': { enabled: true, locked: false, devices: [] },
    'POST /api/unlock/register/options': [503, { error: 'busy' }],
    // From here on the Mac lists the device, still waiting to be allowed.
    get 'POST /api/unlock/register'() {
      answers['GET /api/unlock'] = { ...answers['GET /api/unlock'], devices: [{ id: b64url(bytes), pending: true }] };
      return { ok: true };
    },
  };
  let made = 0;
  const page = await unlockPage(answers, { create: async () => { made += 1; if (made === 1) throw refused; return newKey; } });
  try {
    answers['POST /api/unlock/register/options'] = creation;
    await page.tap(page.button);
    assert.match(page.toasts[0], /Tap once more/);
    await page.tap(page.button);
    assert.equal(made, 2);
    assert.equal(page.store.size, 1);
  } finally { page.end(); }
});

test('the remote page never asks for the Mac password', async () => {
  const page = await unlockPage({ 'GET /api/unlock': { enabled: false, locked: true, devices: [], passwordHere: false } });
  try {
    assert.equal(page.overlay.hidden, false);
    await page.tap(page.overlay);
    assert.match(page.toasts[0], /hasn't saved its password/);
    assert.deepEqual(page.calls.filter((c) => c.startsWith('POST')), []);
  } finally { page.end(); }
});

test('a paired phone sets itself up at the Lock Screen, to be allowed later', async () => {
  const answers = {
    'GET /api/unlock': { enabled: true, locked: true, devices: [], passwordHere: false },
    'POST /api/unlock/register/options': creation,
    get 'POST /api/unlock/register'() {
      answers['GET /api/unlock'] = { ...answers['GET /api/unlock'], devices: [{ id: b64url(bytes), pending: true }] };
      return { ok: true };
    },
  };
  let made = 0;
  const page = await unlockPage(answers, { create: async () => { made += 1; return newKey; } });
  try {
    await page.tap(page.overlay);
    assert.equal(made, 1);
    assert.match(page.toasts[0], /then click Allow/);
    // Still waiting: the next tap says what is left to do, and signs nothing.
    await page.tap(page.overlay);
    assert.match(page.toasts[1], /still has to be allowed/);
    assert.equal(page.calls.includes('POST /api/unlock'), false);
  } finally { page.end(); }
});

test('a tap uses what the Mac says now, not seconds ago', async () => {
  const answers = {
    'GET /api/unlock': { enabled: false, locked: true, devices: [], passwordHere: false },
    'POST /api/unlock/register/options': creation,
    'POST /api/unlock/register': { ok: true },
  };
  let made = 0;
  const page = await unlockPage(answers, { create: async () => { made += 1; return newKey; } });
  try {
    // Meanwhile, at the Mac: password saved, screen unlocked.
    answers['GET /api/unlock'] = { enabled: true, locked: false, devices: [], passwordHere: false };
    await page.tap(page.button);
    assert.equal(made, 1);
    assert.match(page.toasts[0], /Click Allow on the Mac/);
  } finally { page.end(); }
});

test('a device waiting to be allowed says so', async () => {
  const page = await unlockPage({ 'GET /api/unlock': { enabled: true, locked: true, devices: [{ id: 'abc', pending: true }] } }, { stored: 'abc' });
  try {
    await page.tap(page.overlay);
    assert.equal(page.toasts.length, 1);
    assert.deepEqual(page.calls.filter((c) => c.startsWith('POST')), []);
  } finally { page.end(); }
});

// Device key storage and checks (web-remote/_tr/store.js, keys.js).
// 2.4.24 failed on real phones with "parameter 2 is not of type 'CryptoKey'"
// because store.getKey() returned the IDBRequest when no key was saved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIDB } from './helpers/fake-idb.mjs';
import { createStore, KEY_SCHEMA } from '../web-remote/_tr/store.js';
import { checkDeviceKey, loadDeviceKey } from '../web-remote/_tr/keys.js';
import { createPhoneKey, sign, verify } from '../web-remote/_tr/crypto.js';

const freshStore = (opts) => createStore('test', createFakeIDB(opts));

test('reading a key that was never saved returns undefined, not the request object', async () => {
  const store = freshStore();
  assert.equal(await store.getKey(), undefined);
  assert.deepEqual(await store.listMacs(), []);
});

test('first load creates a usable non-extractable key, stores it, and a reload reads the same key', async () => {
  const idb = createFakeIDB();
  const first = await loadDeviceKey(createStore('db', idb));
  assert.equal(first.status, 'created');
  assert.ok(first.key.privateKey instanceof CryptoKey);
  assert.equal(first.key.privateKey.extractable, false);
  assert.equal(first.key.v, KEY_SCHEMA);
  // "Reload": a new store object over the same database.
  const steps = [];
  const again = await loadDeviceKey(createStore('db', idb), (s, st, d) => steps.push({ s, st, d }));
  assert.equal(again.status, 'loaded');
  assert.equal(again.key.id, first.key.id);
  const sig = await sign(again.key.privateKey, 'hello');
  assert.ok(await verify(first.key.pub, sig, 'hello'));
  const info = steps.find((x) => x.s === 'device-key').d;
  assert.equal(info.value, 'loaded');
  assert.equal(info.extractable, false);
  assert.equal(info.usages, 'sign');
  assert.match(info.keyType, /private ECDSA P-256/);
  assert.equal(info.signs, true);
  // The log has no key material.
  assert.ok(!JSON.stringify(steps).includes(first.key.pub));
});

test('a schema 1 key (no version) is kept and migrated, pairings stay valid', async () => {
  const store = freshStore();
  const k = await createPhoneKey();
  await store.setKey({ privateKey: k.privateKey, pub: k.pub, id: k.id });
  await store.putMac({ macId: 'm'.repeat(22), pub: 'x', name: 'Mac' });
  const r = await loadDeviceKey(store);
  assert.equal(r.status, 'migrated');
  assert.equal(r.key.id, k.id);
  assert.equal((await store.getKey()).v, KEY_SCHEMA);
  assert.equal((await store.listMacs())[0].needsRepair, undefined);
});

test('a wrong device id next to a good key is repaired without a new identity', async () => {
  const store = freshStore();
  const k = await createPhoneKey();
  await store.setKey({ v: 2, privateKey: k.privateKey, pub: k.pub, id: 'wrong' });
  const r = await loadDeviceKey(store);
  assert.equal(r.status, 'repaired');
  assert.equal(r.key.id, k.id);
});

test('an unusable key is replaced, and paired Macs are kept but marked for re-pairing', async () => {
  for (const broken of [
    { pub: 'AAAA', id: 'x' },                                   // private key missing
    { privateKey: { type: 'private' }, pub: 'AAAA', id: 'x' },  // plain object (JSON-damaged)
    'not an object',
  ]) {
    const store = freshStore();
    await store.setKey(broken);
    await store.putMac({ macId: 'm'.repeat(22), pub: 'x', name: 'Mac' });
    const steps = [];
    const r = await loadDeviceKey(store, (s, st, d) => steps.push({ s, st, d }));
    assert.equal(r.status, 'regenerated');
    assert.equal(r.pairedMacs, 1);
    assert.ok(r.key.privateKey instanceof CryptoKey);
    assert.equal((await store.listMacs())[0].needsRepair, true);
    assert.ok(steps.some((x) => x.st === 'failed'));
  }
});

test('a public key that belongs to another private key is detected', async () => {
  const a = await createPhoneKey();
  const b = await createPhoneKey();
  const check = await checkDeviceKey({ v: 2, privateKey: a.privateKey, pub: b.pub, id: b.id });
  assert.equal(check.ok, false);
  assert.ok(check.problems.includes('public key does not belong to the private key'));
});

test('a key that cannot sign is refused', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const check = await checkDeviceKey({ v: 2, privateKey: pair.publicKey, pub: 'x', id: 'y' });
  assert.equal(check.ok, false);
  assert.ok(check.problems.includes('key is not a private key'));
});

test('IndexedDB failures surface as errors instead of a fake key', async () => {
  await assert.rejects(loadDeviceKey(freshStore({ failOpen: true })));
  await assert.rejects(loadDeviceKey(freshStore({ failTx: true })));
});

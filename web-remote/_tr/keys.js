// The phone's device key: load, check, migrate, and (only when it can't be
// used) replace it. The private key stays a non-extractable CryptoKey; it is
// never exported. Diagnostics report only its kind and state.
import { b64urlDecode, createPhoneKey, deviceId, sign, verify } from './crypto.js';
import { KEY_SCHEMA } from './store.js';

/**
 * Checks a stored record. Returns { ok, problems: [...], fixable: bool,
 * info: {...non-secret...} }. ok means it can sign and its public key and id
 * belong to it.
 */
export async function checkDeviceKey(record) {
  const problems = [];
  const info = { schema: record && typeof record === 'object' ? (record.v || 1) : 'none' };
  if (!record || typeof record !== 'object') return { ok: false, fixable: false, problems: ['no key record'], info };
  const pk = record.privateKey;
  const isKey = typeof CryptoKey !== 'undefined' && pk instanceof CryptoKey;
  info.keyType = isKey ? `${pk.type} ${pk.algorithm?.name || '?'} ${pk.algorithm?.namedCurve || ''}`.trim() : (pk === undefined ? 'missing' : typeof pk);
  if (isKey) {
    info.extractable = pk.extractable;
    info.usages = (pk.usages || []).join('+');
  }
  if (!isKey) problems.push('private key is not a CryptoKey');
  else {
    if (pk.type !== 'private') problems.push('key is not a private key');
    if (pk.algorithm?.name !== 'ECDSA' || pk.algorithm?.namedCurve !== 'P-256') problems.push('key is not ECDSA P-256');
    if (!pk.usages?.includes('sign')) problems.push('key cannot sign');
  }
  let pubOK = false;
  try {
    const raw = b64urlDecode(record.pub);
    pubOK = raw.length === 65 && raw[0] === 4;
  } catch {}
  if (!pubOK) problems.push('public key missing or malformed');
  let idFix = null;
  if (pubOK) {
    const expected = await deviceId(b64urlDecode(record.pub));
    if (record.id !== expected) { problems.push('device id does not match the public key'); idFix = expected; }
    info.id = expected.slice(0, 6);
  }
  // Real test: sign, and check with the stored public key.
  if (isKey && problems.every((p) => p.startsWith('device id'))) {
    try {
      const probe = 'tr-key-check|' + Math.random().toString(36).slice(2);
      const sig = await sign(pk, probe);
      if (pubOK && !await verify(record.pub, sig, probe)) problems.push('public key does not belong to the private key');
      else info.signs = true;
    } catch (e) {
      problems.push('signing failed: ' + (e.name || 'Error'));
    }
  }
  const onlyId = problems.length > 0 && problems.every((p) => p.startsWith('device id'));
  return { ok: problems.length === 0, fixable: onlyId, idFix, problems, info };
}

/**
 * Loads the device key from the store and makes sure it works.
 * status: created | loaded | migrated | repaired | regenerated.
 * regenerated: the old key couldn't be used; paired Macs are kept but
 * marked needsRepair, and the caller must tell the user to pair again.
 */
export async function loadDeviceKey(store, log = () => {}) {
  let record;
  try {
    record = await store.getKey();
  } catch (e) {
    log('device-key', 'failed', { error: 'reading the key: ' + (e.name || '') + ' ' + e.message });
    throw e;
  }
  if (record == null) {
    const key = await createAndSave(store);
    log('device-key', 'ok', { value: 'created', ...(await checkDeviceKey(key)).info });
    return { key, status: 'created' };
  }
  const check = await checkDeviceKey(record);
  if (check.ok) {
    if ((record.v || 1) < KEY_SCHEMA) {
      record = { ...record, v: KEY_SCHEMA, created: record.created || Date.now() };
      await store.setKey(record);
      log('device-key', 'ok', { value: 'migrated', ...check.info, schema: KEY_SCHEMA });
      return { key: record, status: 'migrated' };
    }
    log('device-key', 'ok', { value: 'loaded', ...check.info });
    return { key: record, status: 'loaded' };
  }
  if (check.fixable && check.idFix) {
    record = { ...record, id: check.idFix, v: KEY_SCHEMA, created: record.created || Date.now() };
    await store.setKey(record);
    log('device-key', 'ok', { value: 'repaired', ...check.info, schema: KEY_SCHEMA });
    return { key: record, status: 'repaired' };
  }
  // Can't be used and can't be recovered (a non-extractable key can't be
  // re-derived). Make a new identity, keep the Mac list but mark it.
  log('device-key', 'failed', { error: check.problems.join('; '), ...check.info });
  const macs = await store.listMacs().catch(() => []);
  const key = await createAndSave(store);
  for (const mac of macs) await store.putMac({ ...mac, needsRepair: true });
  log('device-key', 'ok', { value: 'regenerated', count: macs.length, ...(await checkDeviceKey(key)).info });
  return { key, status: 'regenerated', pairedMacs: macs.length };
}

async function createAndSave(store) {
  const fresh = await createPhoneKey();
  const record = { v: KEY_SCHEMA, privateKey: fresh.privateKey, pub: fresh.pub, id: fresh.id, created: Date.now() };
  await store.setKey(record);
  // Read it back: proves the browser really stored a usable CryptoKey.
  const back = await store.getKey();
  const check = await checkDeviceKey(back);
  if (!check.ok) throw new Error('the new device key did not survive storage: ' + check.problems.join('; '));
  return back;
}

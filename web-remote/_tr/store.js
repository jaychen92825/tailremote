// IndexedDB storage for the phone's device key (a non-extractable CryptoKey)
// and the Macs this phone is paired with.
//
// Device key record, schema 2:
//   { v: 2, privateKey: CryptoKey (ECDSA P-256, non-extractable, ['sign']),
//     pub: base64url raw public key, id: device id, created: ms }
// Schema 1 (2.4.22-2.4.24) had the same fields without v.
//
// 2.4.24 bug, fixed here: tx() resolved `request.result ?? request`, so
// reading a key that was never saved returned the IDBRequest object itself.
// It looked like a stored key, so no key was ever created, and signing failed
// with "parameter 2 is not of type 'CryptoKey'".
export const KEY_SCHEMA = 2;

export function createStore(dbName = 'tailremote-remote', idb = globalThis.indexedDB) {
  function open() {
    return new Promise((resolve, reject) => {
      if (!idb) { reject(new Error('IndexedDB is not available')); return; }
      let req;
      try { req = idb.open(dbName, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('macs')) db.createObjectStore('macs', { keyPath: 'macId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
  }

  /** Runs one request in a transaction; resolves with exactly request.result (undefined when absent). */
  async function tx(storeName, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let t;
      let req;
      try {
        t = db.transaction(storeName, mode);
        req = fn(t.objectStore(storeName));
      } catch (e) {
        db.close();
        reject(e);
        return;
      }
      t.oncomplete = () => { db.close(); resolve(req ? req.result : undefined); };
      t.onerror = () => { db.close(); reject(t.error || req?.error || new Error('IndexedDB transaction failed')); };
      t.onabort = () => { db.close(); reject(t.error || new Error('IndexedDB transaction aborted')); };
    });
  }

  return {
    getKey: () => tx('kv', 'readonly', (s) => s.get('phoneKey')),
    setKey: (record) => tx('kv', 'readwrite', (s) => s.put(record, 'phoneKey')).then(() => undefined),
    listMacs: async () => (await tx('macs', 'readonly', (s) => s.getAll())) || [],
    putMac: (mac) => tx('macs', 'readwrite', (s) => s.put(mac)).then(() => undefined),
    removeMac: (macId) => tx('macs', 'readwrite', (s) => s.delete(macId)).then(() => undefined),
  };
}

export const store = createStore();

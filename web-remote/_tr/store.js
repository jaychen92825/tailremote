// IndexedDB storage for the phone key (a non-extractable CryptoKey) and the
// Macs this phone is paired with.
const DB = 'tailremote-remote';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('kv');
      req.result.createObjectStore('macs', { keyPath: 'macId' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => { db.close(); resolve(result?.result ?? result); };
    t.onerror = () => { db.close(); reject(t.error); };
  });
}

export const store = {
  getKey: () => tx('kv', 'readonly', (s) => s.get('phoneKey')),
  setKey: (key) => tx('kv', 'readwrite', (s) => s.put(key, 'phoneKey')),
  listMacs: () => tx('macs', 'readonly', (s) => s.getAll()),
  putMac: (mac) => tx('macs', 'readwrite', (s) => s.put(mac)),
  removeMac: (macId) => tx('macs', 'readwrite', (s) => s.delete(macId)),
};

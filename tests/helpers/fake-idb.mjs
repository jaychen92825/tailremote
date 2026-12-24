// Minimal in-memory IndexedDB for tests: open/upgrade, transactions with
// get/put/getAll/delete requests, async success events, structured clone of
// stored values (Node clones CryptoKey like browsers do). Options inject
// failures: { failOpen, failTx }.
export function createFakeIDB({ failOpen = false, failTx = false } = {}) {
  const dbs = new Map();
  const later = (fn) => setTimeout(fn, 0);
  function makeRequest() { return { result: undefined, error: null, onsuccess: null, onerror: null }; }
  return {
    dbs,
    open(name, version) {
      const req = { ...makeRequest(), onupgradeneeded: null, onblocked: null };
      later(() => {
        if (failOpen) { req.error = new DOMException('blocked by test', 'UnknownError'); req.onerror?.(); return; }
        let db = dbs.get(name);
        const fresh = !db;
        if (!db) { db = { version: 0, stores: new Map() }; dbs.set(name, db); }
        const handle = {
          objectStoreNames: { contains: (n) => db.stores.has(n) },
          createObjectStore: (n, opts = {}) => { db.stores.set(n, { keyPath: opts.keyPath, data: new Map() }); },
          close() {},
          transaction(storeName) {
            if (!db.stores.has(storeName)) throw new DOMException('no store ' + storeName, 'NotFoundError');
            const t = { oncomplete: null, onerror: null, onabort: null, error: null };
            let pending = 0;
            const done = () => { if (--pending === 0) later(() => (failTx ? (t.error = new DOMException('tx failed by test', 'AbortError'), t.onabort?.()) : t.oncomplete?.())); };
            const op = (fn) => { const r = makeRequest(); pending++; later(() => { try { r.result = fn(); r.onsuccess?.(); } catch (e) { r.error = e; r.onerror?.(); } done(); }); return r; };
            t.objectStore = () => {
              const st = db.stores.get(storeName);
              return {
                get: (k) => op(() => (st.data.has(k) ? structuredClone(st.data.get(k)) : undefined)),
                put: (v, k) => op(() => { const key = st.keyPath ? v[st.keyPath] : k; st.data.set(key, structuredClone(v)); return key; }),
                getAll: () => op(() => [...st.data.values()].map((v) => structuredClone(v))),
                delete: (k) => op(() => { st.data.delete(k); return undefined; }),
              };
            };
            return t;
          },
        };
        req.result = handle;
        if (fresh || db.version < version) { db.version = version; req.onupgradeneeded?.(); }
        req.onsuccess?.();
      });
      return req;
    },
  };
}

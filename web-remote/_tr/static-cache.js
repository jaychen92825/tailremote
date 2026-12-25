// Keeps the Mac's web files (scripts, styles, icons, language packs) on this
// phone, so a reconnect only has to fetch the page itself.
//
// The Mac names its current set of files in the X-TR-Web header of the viewer
// page. Files are kept under the Mac's id and that name: another Mac's files,
// or files of an older build, are never served. The page always comes from the
// Mac first, so a new build is noticed before any file is asked for. A Mac
// that doesn't send the header gets no caching.
const PREFIX = 'tr-web:';
const CACHEABLE = /^\/(?:i18n\/)?[\w.-]+\.(?:js|css|svg|png|webp|webmanifest|json)(?:\?[\w.=&%-]*)?$/;

export const cacheable = (method, path) => method === 'GET' && CACHEABLE.test(path);

export class StaticCache {
  constructor(macId, storage = globalThis.caches) {
    this.macId = macId;
    this.storage = storage;
    this.cache = null;
  }

  /** The version from the page just loaded; opens its files and drops older ones. */
  async use(version) {
    this.cache = null;
    if (!this.storage || !this.macId || !/^[\w-]{8,64}$/.test(version || '')) return;
    const name = `${PREFIX}${this.macId}:${version}`;
    try {
      this.cache = await this.storage.open(name);
      const old = (await this.storage.keys()).filter((k) => k.startsWith(`${PREFIX}${this.macId}:`) && k !== name);
      await Promise.all(old.map((k) => this.storage.delete(k)));
    } catch { this.cache = null; }
  }

  /** A kept file as a tunnel response, or null. */
  async get(path) {
    try {
      const hit = await this.cache?.match(path);
      if (!hit) return null;
      return { status: 200, headers: Object.fromEntries(hit.headers), body: new Uint8Array(await hit.arrayBuffer()) };
    } catch { return null; }
  }

  async put(path, { status, headers, body }) {
    if (!this.cache || status !== 200) return;
    try {
      await this.cache.put(path, new Response(body, { status, headers }));
    } catch { /* storage full or refused: the file is just fetched again next time */ }
  }

  /** Forgets every file kept for a Mac (it was removed from this phone). */
  static async forget(macId, storage = globalThis.caches) {
    try {
      const names = (await storage.keys()).filter((k) => k.startsWith(`${PREFIX}${macId}:`));
      await Promise.all(names.map((k) => storage.delete(k)));
    } catch { /* no storage here */ }
  }
}

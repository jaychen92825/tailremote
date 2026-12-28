// Files over the direct connection without Tailscale. Everything there goes
// through one tunnel (web-remote/), in answers and questions held in memory,
// and the link can drop at any time. So files go in small pieces, a few at
// once: what arrived stays, and the rest goes on after a reconnect.
import { localizeError, t } from './i18n.js';
import { remoteIceServers } from './session.js';

const KB = 1024;
const MIN_PIECE = 16 * KB;
// The Mac takes no more than 1 MB in one piece.
const MAX_PIECE = 512 * KB;
const MAX_WINDOW = 4096 * KB;
const MIN_WINDOW = 4 * KB;
// One piece: several at once would wait for each other, and that would pass
// for how long the line takes.
const START_WINDOW = MIN_PIECE;
const PIECE_TIMEOUT_MS = 20000;
const AT_ONCE = 8;
/** Without any progress for this long (while the page is running) it is over. */
export const GIVE_UP_MS = 120000;
const RETRY_MS = [300, 700, 1500, 3000];
// Tells what this page began from what an earlier one left behind.
const PAGE = {};

/**
 * How much may be under way at once. The picture and the input use the same
 * line and go first: a piece may take only a little longer than on an empty
 * line. When it takes more, something is waiting in front of the line, and
 * files step back until that is gone. So they get what the picture leaves.
 *
 * `least`: how much longer in ms, at the least. `of`: judged by the quickest
 * of the last so many pieces, because every frame of the picture holds the
 * line for a moment, also when there is room for more. What goes to the Mac
 * has its line almost for itself, but the Mac's answers come between those
 * frames: that says nothing about the way there. `other`: the pace of
 * files going the other way. What it makes a question wait isn't this one's.
 */
export function createPace({ least = 10, of = 1, other = null, now = () => performance.now() } = {}) {
  let size = START_WINDOW;
  let underWay = 0;
  let quickest = Infinity;
  let atFloor = [];
  let last = [];
  let restUntil = 0;
  let waiting = [];
  const wake = () => { const all = waiting; waiting = []; for (const go of all) go(); };
  // More on a long line: there, less than this would leave much of it empty.
  const slack = () => Math.min(60, Math.max(least, quickest * 0.15));
  const learn = (took, bytes, load) => {
    quickest = Math.min(quickest, took);
    last = [...last, took].slice(-of);
    const aim = (quickest + slack() + (other?.late ?? 0)) / Math.min(...last);
    // Growing makes sense only where the window was what held it back.
    if (aim < 1 || load > size / 2) {
      size += (Math.min(2, Math.max(0.5, aim)) - 1) * Math.min(bytes, size);
      size = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, size));
    }
    // Less than one piece at a time: with breaks in between.
    if (size < MIN_PIECE) restUntil = now() + took * (MIN_PIECE / size - 1);
    // Hardly anything of ours under way and still slow for long: the line
    // itself has become longer (another network).
    atFloor = size <= MIN_WINDOW ? [...atFloor, took] : [];
    if (atFloor.length >= 40) { quickest = Math.min(...atFloor); atFloor = []; }
  };
  return {
    get window() { return size; },
    /** How much longer than the quickest its pieces take now. */
    get late() { return underWay && last.length ? Math.min(...last) - quickest : 0; },
    /** A few of them fill the window. */
    pieceSize: () => Math.min(MAX_PIECE, Math.max(MIN_PIECE, Math.round(size / AT_ONCE / KB) * KB)),
    /** Resolves when there is room for `bytes`. */
    async enter(bytes, signal) {
      for (;;) {
        signal?.throwIfAborted();
        const rest = restUntil - now();
        if (underWay === 0 && rest <= 0) break;
        if (underWay > 0 && underWay + bytes <= size) break;
        await new Promise((resolve) => {
          const go = () => { signal?.removeEventListener('abort', go); clearTimeout(timer); resolve(); };
          const timer = underWay === 0 ? setTimeout(wake, rest) : 0;
          waiting.push(go);
          signal?.addEventListener('abort', go);
        });
      }
      underWay += bytes;
      const load = underWay;
      let started = now();
      return {
        start() { started = now(); },
        /** ok: true when it arrived, false when not, null when unused. */
        leave(ok) {
          underWay -= bytes;
          if (ok) learn(Math.max(1, now() - started), bytes, load);
          else if (ok === false) size = Math.max(MIN_WINDOW, size / 2);
          wake();
        },
      };
    },
  };
}

const up = createPace({ least: 30, of: 6 });
const paces = { up, down: createPace({ of: 3, other: up }) };

const cancelled = () => Object.assign(new Error(t('transfer.cancelled')), { aborted: true });
const failure = (message, more = {}) => Object.assign(new Error(message), more);

/** Waits, but stops at once when the transfer is cancelled. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/** One question to the Mac. `lost`: the link, not the file, is the trouble. */
async function ask(path, { method = 'POST', about, bytes, signal, binary = false } = {}) {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), PIECE_TIMEOUT_MS);
  const stop = () => limit.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    const res = await fetch(path, {
      method,
      cache: 'no-store',
      body: about ? JSON.stringify(about) : bytes,
      headers: about ? { 'Content-Type': 'application/json' } : bytes ? { 'Content-Type': 'application/octet-stream' } : {},
      signal: limit.signal,
    });
    if (res.ok) return binary ? await res.arrayBuffer() : await res.json();
    if ([502, 503, 504].includes(res.status)) throw failure('', { lost: true });
    let said = null;
    try { said = await res.json(); } catch {}
    throw failure(localizeError(said?.error, said?.code, res.status), { status: res.status });
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error.lost || error.status) throw error;
    throw failure('', { lost: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Keeps trying over a broken link, until nothing has moved for too long. */
function createPatience(signal) {
  let tries = 0;
  let waited = 0;
  return {
    moved() { tries = 0; waited = 0; },
    async next() {
      const ms = RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)];
      // Counted in waits, not by the clock: a phone in the background stands
      // still, and that is no reason to give up.
      waited += ms;
      if (waited > GIVE_UP_MS) throw failure(t('transfer.linkLost'));
      await pause(ms, signal).catch(() => { throw cancelled(); });
    },
  };
}

/**
 * Moves everything in `todo` ([from, to] pairs), several pieces at once:
 * `read` gets a piece ready, `move` sends or fetches it. After trouble, what
 * is still missing is in `todo` again.
 */
async function moveAll(todo, pace, signal, { read, move }) {
  let trouble = null;
  const work = async () => {
    while (todo.length && !trouble) {
      const room = pace.pieceSize();
      const slot = await pace.enter(room, signal);
      if (!todo.length || trouble) { slot.leave(null); return; }
      const [from, end] = todo[0];
      const to = Math.min(end, from + room);
      if (to === end) todo.shift(); else todo[0] = [to, end];
      try {
        const bytes = await read?.(from, to);
        slot.start();
        await move(from, to, bytes);
        // The short end of a file says nothing about how long a whole one takes.
        slot.leave(to - from === room ? true : null);
      } catch (error) {
        slot.leave(error.lost ? false : null);
        todo.unshift([from, to]);
        trouble ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  if (trouble) throw trouble;
}

/**
 * Sends one file (or makes one empty folder). `id` names it for good: asked
 * again with the same one, the Mac goes on where it stopped.
 */
export async function sendInPieces({ id, file, isDir = false, name, relPath, destination, destPath, transferId, signal, onProgress }) {
  const size = isDir ? 0 : file.size;
  const about = {
    name: isDir ? name || 'folder' : file.name || name || 'file',
    size, destination, transferId,
    ...(isDir && { directory: true }),
    ...(relPath && { relativePath: relPath }),
    ...(destPath && { destinationPath: destPath }),
  };
  const at = (step, more = '') => `/api/files/${step}?id=${encodeURIComponent(id)}${more}`;
  const patience = createPatience(signal);
  let begunAnew = 0;
  try {
    for (;;) {
      try {
        const known = await ask(at('begin'), { about, signal });
        if (known.done) { onProgress?.(size); return known; }
        let sent = known.received;
        onProgress?.(sent);
        await moveAll(sent < size ? [[sent, size]] : [], paces.up, signal, {
          read: async (from, to) => {
            // A buffer, not a slice of the file: a service worker in Safari
            // gets nothing from those.
            try { return await file.slice(from, to).arrayBuffer(); }
            catch { throw failure(t('transfer.cantRead'), { status: 0 }); }
          },
          move: async (from, to, bytes) => {
            await ask(at('part', `&offset=${from}`), { bytes, signal });
            patience.moved();
            onProgress?.(sent += to - from);
          },
        });
        return await ask(at('finish'), { signal });
      } catch (error) {
        if (signal?.aborted) throw cancelled();
        // TailRemote was started anew on the Mac: from the beginning.
        if (error.status === 404 && begunAnew++ < 2) continue;
        if (!error.lost) throw error;
        await patience.next();
      }
    }
  } catch (error) {
    if (!error.lost) void ask(at('cancel')).catch(() => {});
    throw error;
  }
}

/**
 * Fetches one file. What has arrived is kept in `kept` ([{ from, blob }]), so
 * a later call with the same list only asks for the rest.
 */
export async function fetchInPieces({ token, size, kept, signal, onProgress, makeBlob = (parts) => new Blob(parts) }) {
  const patience = createPatience(signal);
  let have = kept.reduce((sum, piece) => sum + piece.blob.size, 0);
  onProgress?.(have);
  while (have < size) {
    const todo = [];
    let next = 0;
    kept.sort((a, b) => a.from - b.from);
    for (const { from, blob } of kept) {
      if (from > next) todo.push([next, from]);
      next = from + blob.size;
    }
    if (next < size) todo.push([next, size]);
    try {
      await moveAll(todo, paces.down, signal, {
        move: async (from, to) => {
          const bytes = await ask(`/api/files/part?token=${encodeURIComponent(token)}&offset=${from}&length=${to - from}`,
            { method: 'GET', signal, binary: true });
          if (bytes.byteLength !== to - from) throw failure('', { lost: true });
          kept.push({ from, blob: makeBlob([bytes]) });
          patience.moved();
          onProgress?.(have += to - from);
        },
      });
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (!error.lost) throw error;
      await patience.next();
    }
  }
  kept.sort((a, b) => a.from - b.from);
  return makeBlob(kept.map((piece) => piece.blob));
}

/** Whether this page reaches the Mac through the tunnel. */
export const overTunnel = () => remoteIceServers().length > 0;

/**
 * Transfers that should outlive this page. After a lost connection the page
 * around the viewer loads it anew, so what is needed to go on is kept over
 * there, made of that page's own kind of File and Blob: this page's would
 * stop working with it.
 */
export function keptTransfers() {
  const outer = overTunnel() ? window.parent : window;
  const all = outer.__trFiles ??= { host: null, uploads: new Map(), incoming: new Map(), settled: new Map() };
  return {
    uploads: all.uploads,
    incoming: all.incoming,
    /** Offers saved or turned down here that the Mac may not know of. */
    settled: all.settled,
    keepFile: (file) => new outer.File([file], file.name, { type: file.type, lastModified: file.lastModified }),
    makeBlob: (parts) => new outer.Blob(parts),
    /** Another Mac's transfers can't go on with this one. */
    belongTo(host) {
      if (all.host && all.host !== host) {
        for (const list of [all.uploads, all.incoming]) {
          for (const [key, entry] of list) if (entry.page !== PAGE) list.delete(key);
        }
      }
      all.host = host;
    },
    page: PAGE,
  };
}

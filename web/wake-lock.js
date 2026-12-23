// Keeps a phone or tablet screen on while it shows a connected session, so
// the phone doesn't lock (and drop the connection) while you only watch.
// Uses the Screen Wake Lock API (Chrome on Android, Safari 16.4 and later);
// does nothing where it is missing. Browsers release the lock when the page
// is hidden, so it is asked for again when the page comes back.

export function createWakeLock(shouldHold, { nav = globalThis.navigator, doc = globalThis.document, every = 3000 } = {}) {
  let sentinel = null;
  let pending = false;
  let timer = 0;

  async function sync() {
    const want = Boolean(shouldHold()) && doc?.visibilityState === 'visible';
    if (want && !sentinel && !pending && nav?.wakeLock?.request) {
      pending = true;
      try {
        sentinel = await nav.wakeLock.request('screen');
        sentinel.addEventListener?.('release', () => { sentinel = null; });
      } catch {
        // Refused (battery saver, no permission, not visible): try again later.
        sentinel = null;
      } finally {
        pending = false;
      }
      if (!shouldHold() && sentinel) release();
    } else if (!want && sentinel) {
      release();
    }
  }

  function release() {
    const s = sentinel;
    sentinel = null;
    s?.release?.().catch?.(() => {});
  }

  function start() {
    if (!nav?.wakeLock?.request || timer) return;
    doc?.addEventListener?.('visibilitychange', sync);
    // Some browsers only grant the lock after a tap.
    doc?.addEventListener?.('touchend', sync, { passive: true });
    timer = setInterval(sync, every);
    sync();
  }

  function stop() {
    clearInterval(timer);
    timer = 0;
    doc?.removeEventListener?.('visibilitychange', sync);
    doc?.removeEventListener?.('touchend', sync);
    release();
  }

  return { start, stop, sync, get held() { return Boolean(sentinel); } };
}

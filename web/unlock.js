// Passkey unlock of the remote Mac (see PlatformUnlock on the
// host). This device registers a passkey once; to unlock, it signs a one-time
// challenge after Face ID or a fingerprint, and the Mac types the password it
// keeps in its own Keychain. The password never reaches this device; only the
// passkey's ID is remembered here.

import { api } from './api.js';
import { t } from './i18n.js';

const STORE = 'tailremote.unlockCredential';

export function b64url(bytes) {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let s = '';
  for (const b of view) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64url(text) {
  const s = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$|:/;

// Passkeys need https and a domain name (the Tailscale name), not an IP.
export function unlockSupported(loc = globalThis.location, win = globalThis) {
  return Boolean(win.PublicKeyCredential && win.isSecureContext && loc?.protocol === 'https:' &&
    loc.hostname && !IP_RE.test(loc.hostname) && loc.hostname.includes('.'));
}

function storedId() {
  try { return localStorage.getItem(STORE + ':' + location.host) || ''; } catch { return ''; }
}
function storeId(id) {
  try {
    if (id) localStorage.setItem(STORE + ':' + location.host, id);
    else localStorage.removeItem(STORE + ':' + location.host);
  } catch {}
}

function deviceName() {
  const ua = navigator.userAgent || '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad|Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  return 'Browser';
}

// Safari only shows the Face ID sheet when the call comes straight from the
// tap, with nothing awaited before it, so the challenge is fetched ahead of
// time and kept fresh while the button is shown.
function creationOptions(options) {
  return {
    publicKey: {
      challenge: unb64url(options.challenge),
      rp: options.rp,
      user: { ...options.user, id: unb64url(options.user.id) },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      excludeCredentials: (options.excludeCredentials || []).map((id) => ({ type: 'public-key', id: unb64url(id) })),
      attestation: 'none',
      timeout: 60000,
    },
  };
}

function requestOptions(options, mine) {
  const ids = mine ? [mine] : options.allowCredentials || [];
  return {
    publicKey: {
      challenge: unb64url(options.challenge),
      rpId: options.rpId,
      allowCredentials: ids.map((id) => ({ type: 'public-key', id: unb64url(id) })),
      userVerification: 'required',
      timeout: 60000,
    },
  };
}

async function finishSetup(credential, password) {
  const publicKey = credential.response.getPublicKey?.();
  if (!publicKey) throw new Error(t('unlock.unsupported'));
  const id = b64url(credential.rawId);
  const body = {
    id,
    clientDataJSON: b64url(credential.response.clientDataJSON),
    publicKey: b64url(publicKey),
    name: deviceName(),
  };
  // Sent once over the HTTPS connection; the Mac checks it against the
  // account and keeps it in its Keychain. Not stored on this device.
  if (password) body.password = password;
  await api('/api/unlock/register', 'POST', body);
  storeId(id);
}

// A small sheet that asks for the Mac password, for setting up from the
// phone. onSubmit(password) runs inside the Set up tap, so it can start the
// Face ID sheet right away; resolves with its result, or null on cancel.
function askPassword(onSubmit) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'unlockSheetBack';
    const sheet = document.createElement('form');
    sheet.className = 'unlockSheet';
    const title = document.createElement('div');
    title.className = 'unlockSheetTitle';
    title.textContent = t('unlock.sheetTitle');
    const text = document.createElement('div');
    text.className = 'unlockSheetText';
    text.textContent = t('unlock.sheetText');
    const field = document.createElement('input');
    field.type = 'password';
    field.autocomplete = 'current-password';
    field.placeholder = t('unlock.passwordPlaceholder');
    const row = document.createElement('div');
    row.className = 'unlockSheetRow';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = t('unlock.cancel');
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.className = 'primary';
    ok.textContent = t('unlock.setupAction');
    row.append(cancel, ok);
    sheet.append(title, text, field, row);
    back.append(sheet);
    document.body.append(back);
    setTimeout(() => field.focus(), 50);
    const done = (value) => {
      back.remove();
      resolve(value);
    };
    cancel.onclick = () => done(null);
    back.onclick = (e) => { if (e.target === back) done(null); };
    sheet.onsubmit = (e) => {
      e.preventDefault();
      if (!field.value) return;
      const value = field.value;
      back.remove();
      resolve(onSubmit(value));
    };
  });
}

async function finishUnlock(assertion) {
  return api('/api/unlock', 'POST', {
    id: b64url(assertion.rawId),
    clientDataJSON: b64url(assertion.response.clientDataJSON),
    authenticatorData: b64url(assertion.response.authenticatorData),
    signature: b64url(assertion.response.signature),
  });
}

// Two controls. While the Mac shows its Lock Screen or one of macOS's own
// password dialogs (installing software, System Settings, Keychain), an unlock
// button sits
// over the remote picture: on a device that is set up, one tap brings up Face
// ID or the fingerprint and the Mac types the saved password; otherwise the
// tap sets the device up (asking for the Mac password if the Mac needs it).
// The toolbar button sets the device up while the Mac is unlocked, and hides
// once it is set up. Removing devices is on the Mac (menu bar, Passkey Unlock).
export function installUnlock({ button, overlay, getHost, isConnected = () => true, showToast, every = 3000 }) {
  if (!button && !overlay) return { refresh() {} };
  let busy = false;
  let status = null;
  let mine = '';
  let create = null; // { options, at }
  let get = null;    // { options, at }
  let timer = 0;
  let polling = false;
  let fastUntil = 0;
  let hideUntil = 0;
  const FRESH = 60000;
  const IDLE_AFTER = 30000;

  function render() {
    const supported = getHost()?.platform === 'macos' && unlockSupported();
    if (button) button.hidden = !supported || Boolean(mine);
    // Right after an unlock the Mac still reports locked for a moment while
    // it types and opens the desktop; keep the button hidden meanwhile.
    // Shown at the Lock Screen and over macOS's own password dialogs.
    const wanted = status?.locked || status?.prompt;
    if (overlay) overlay.hidden = !(supported && wanted && isConnected() && Date.now() >= hideUntil);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      status = await api('/api/unlock');
      mine = storedId();
      if (mine && !(status.devices || []).some((d) => d.id === mine)) {
        storeId('');
        mine = '';
      }
      const now = Date.now();
      if (!mine && (!create || now - create.at > FRESH)) {
        create = { options: await api('/api/unlock/register/options', 'POST', { name: deviceName() }), at: Date.now() };
      }
      // Also when this device has no stored ID but the Mac knows devices: a
      // Home Screen web app keeps its own storage apart from Safari, while
      // the passkey itself is shared, so it can still be used.
      if (status.enabled && (mine || (status.devices || []).length) && (!get || now - get.at > FRESH)) {
        get = { options: await api('/api/unlock/options', 'POST', {}), at: Date.now() };
      }
    } catch {
      // Keep the last state; try again on the next look.
    } finally {
      polling = false;
      render();
    }
  }

  function refresh() {
    const supported = getHost()?.platform === 'macos' && unlockSupported();
    if (supported && !timer) {
      poll();
      // Every few seconds; every second for a while after an unlock, so the
      // button comes back quickly if the password didn't take.
      // Rarely while nobody touches the screen: only watching needs no button.
      let tick = 0;
      let touchedAt = Date.now();
      globalThis.document?.addEventListener?.('pointerdown', () => {
        // Back after a pause: look at once.
        if (Date.now() - touchedAt > IDLE_AFTER) tick = -1;
        touchedAt = Date.now();
      }, { capture: true, passive: true });
      timer = setInterval(() => {
        tick += 1;
        const now = Date.now();
        const fast = now < fastUntil;
        const gap = now - touchedAt > IDLE_AFTER && !status?.locked && !status?.prompt ? every * 4 : every;
        if (!fast && tick % Math.max(1, Math.round(gap / 1000)) !== 0) return;
        if (document.visibilityState === 'visible' && !busy) poll();
      }, 1000);
    } else if (!supported && timer) {
      clearInterval(timer);
      timer = 0;
    }
    render();
  }

  async function guarded(fn) {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    if (overlay) overlay.disabled = true;
    try {
      await fn();
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') showToast(t('unlock.cancelled'), 4000);
      else showToast(err?.message || String(err), 6000);
    } finally {
      busy = false;
      if (button) button.disabled = false;
      if (overlay) overlay.disabled = false;
      poll();
    }
  }

  function take(slot) {
    const ready = slot && Date.now() - slot.at < FRESH * 1.6 ? slot : null;
    return ready;
  }

  // Safari only shows the Face ID sheet when the call comes straight from a
  // tap, so the options were fetched ahead of time and nothing is awaited
  // between the tap and the call.
  async function setUp() {
    const ready = take(create);
    create = null;
    if (!ready) return showToast(t('unlock.tapAgain'), 4000);
    const register = async (password) => {
      // Called straight from a tap: start the Face ID sheet first.
      const pending = navigator.credentials.create(creationOptions(ready.options));
      const credential = await pending;
      await finishSetup(credential, password);
      mine = storedId();
      // A new device can't unlock until someone at the Mac allows it.
      showToast(status?.locked ? t('unlock.setupPendingLocked') : t('unlock.setupPending'), 8000);
    };
    // The Mac needs its password when it isn't saved yet or the Mac is locked.
    if (!status?.enabled || status?.locked) {
      const result = askPassword((password) => register(password));
      return result;
    }
    return register(null);
  }

  if (button) button.onclick = () => guarded(setUp);
  if (overlay) {
    overlay.onclick = () => guarded(async () => {
      const known = (status?.devices || []).length > 0;
      if (!status?.enabled || (!mine && !known)) return setUp();
      if (mine && (status?.devices || []).some((d) => d.id === mine && d.pending)) {
        return showToast(t('unlock.waitingForMac'), 6000);
      }
      const ready = take(get);
      get = null;
      if (!ready) return showToast(t('unlock.tapAgain'), 4000);
      let assertion;
      try {
        assertion = await navigator.credentials.get(requestOptions(ready.options, mine));
      } catch (err) {
        if (!mine && err?.name === 'NotAllowedError') return showToast(t('unlock.notFound'), 6000);
        throw err;
      }
      const result = await finishUnlock(assertion);
      // The Mac is typing the password: hide the button now.
      if (status) {
        status.locked = false;
        status.prompt = false;
      }
      hideUntil = Date.now() + 5000;
      fastUntil = Date.now() + 12000;
      render();
      if (!mine) {
        storeId(b64url(assertion.rawId));
        mine = storedId();
      }
      showToast(t(result?.target === 'prompt' ? 'unlock.sentPrompt' : 'unlock.sent'), 4000);
    });
  }
  refresh();
  return { refresh };
}

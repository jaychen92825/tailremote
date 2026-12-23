// Face ID / fingerprint unlock of the remote Mac (see PlatformUnlock on the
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

async function finishSetup(credential) {
  const publicKey = credential.response.getPublicKey?.();
  if (!publicKey) throw new Error(t('unlock.unsupported'));
  const id = b64url(credential.rawId);
  await api('/api/unlock/register', 'POST', {
    id,
    clientDataJSON: b64url(credential.response.clientDataJSON),
    publicKey: b64url(publicKey),
    name: deviceName(),
  });
  storeId(id);
}

async function finishUnlock(assertion) {
  await api('/api/unlock', 'POST', {
    id: b64url(assertion.rawId),
    clientDataJSON: b64url(assertion.response.clientDataJSON),
    authenticatorData: b64url(assertion.response.authenticatorData),
    signature: b64url(assertion.response.signature),
  });
}

// Two controls. When the Mac shows its Lock Screen and this device is set
// up, an unlock button sits over the remote picture; one tap brings up Face
// ID or the fingerprint and the Mac types the saved password. The toolbar
// button is only for setting this device up (shown until it is set up).
// Removing devices is on the Mac (menu bar, Face ID Unlock).
export function installUnlock({ button, overlay, getHost, isConnected = () => true, showToast, every = 3000 }) {
  if (!button && !overlay) return { refresh() {} };
  let busy = false;
  let status = null;
  let mine = '';
  let create = null; // { options, at }
  let get = null;    // { options, at }
  let timer = 0;
  let polling = false;
  const FRESH = 60000;

  function render() {
    const supported = getHost()?.platform === 'macos' && unlockSupported();
    if (button) button.hidden = !supported || Boolean(mine);
    if (overlay) overlay.hidden = !(supported && status?.enabled && mine && status?.locked && isConnected());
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
      if (status.enabled && !mine && !status.locked && (!create || now - create.at > FRESH)) {
        create = { options: await api('/api/unlock/register/options', 'POST', { name: deviceName() }), at: Date.now() };
      }
      if (status.enabled && mine && status.locked && (!get || now - get.at > FRESH)) {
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
      timer = setInterval(() => {
        if (document.visibilityState === 'visible' && !busy) poll();
      }, every);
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

  // Safari only shows the Face ID sheet when the call comes straight from the
  // tap, so the options were fetched ahead of time; nothing is awaited first.
  if (button) {
    button.onclick = () => guarded(async () => {
      if (!status?.enabled) return showToast(t('unlock.offOnMac'), 6000);
      if (status.locked) return showToast(t('unlock.setupWhileUnlocked'), 6000);
      const ready = create && Date.now() - create.at < FRESH * 1.6 ? create : null;
      create = null;
      if (!ready) return showToast(t('unlock.tapAgain'), 4000);
      const credential = await navigator.credentials.create(creationOptions(ready.options));
      await finishSetup(credential);
      mine = storedId();
      showToast(t('unlock.setupDone'), 5000);
    });
  }
  if (overlay) {
    overlay.onclick = () => guarded(async () => {
      const ready = get && Date.now() - get.at < FRESH * 1.6 ? get : null;
      get = null;
      if (!ready) return showToast(t('unlock.tapAgain'), 4000);
      const assertion = await navigator.credentials.get(requestOptions(ready.options, mine));
      await finishUnlock(assertion);
      showToast(t('unlock.sent'), 4000);
    });
  }
  refresh();
  return { refresh };
}

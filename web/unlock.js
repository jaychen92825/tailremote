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

// Wires the toolbar button. One button, by state: off on the Mac -> explain;
// this device not set up -> set it up (the system sheet is the confirmation);
// set up -> unlock; when the Mac answers that it isn't locked, offer to
// remove this device.
export function installUnlock({ button, getHost, showToast, every = 15000 }) {
  if (!button) return { refresh() {} };
  let busy = false;
  let prepared = null; // { status, mine, create, get, at }
  let timer = 0;

  async function prepare() {
    try {
      const status = await api('/api/unlock');
      let mine = storedId();
      if (mine && !(status.devices || []).some((d) => d.id === mine)) {
        storeId('');
        mine = '';
      }
      let create = null;
      let get = null;
      if (status.enabled && !mine && !status.locked) create = await api('/api/unlock/register/options', 'POST', { name: deviceName() });
      if (status.enabled && mine) get = await api('/api/unlock/options', 'POST', {});
      prepared = { status, mine, create, get, at: Date.now() };
    } catch {
      prepared = null;
    }
  }

  function refresh() {
    const show = getHost()?.platform === 'macos' && unlockSupported();
    button.hidden = !show;
    if (show && !timer) {
      prepare();
      timer = setInterval(() => {
        if (!button.hidden && document.visibilityState === 'visible' && !busy) prepare();
      }, every);
    } else if (!show && timer) {
      clearInterval(timer);
      timer = 0;
    }
  }

  button.onclick = async () => {
    if (busy) return;
    const p = prepared && Date.now() - prepared.at < 100000 ? prepared : null;
    busy = true;
    button.disabled = true;
    try {
      if (!p) {
        await prepare();
        showToast(t('unlock.tapAgain'), 4000);
      } else if (!p.status.enabled) {
        showToast(t('unlock.offOnMac'), 6000);
      } else if (!p.mine) {
        if (p.status.locked || !p.create) {
          showToast(t('unlock.setupWhileUnlocked'), 6000);
        } else {
          const credential = await navigator.credentials.create(creationOptions(p.create));
          await finishSetup(credential);
          showToast(t('unlock.setupDone'), 5000);
        }
      } else if (p.get) {
        // The lock state read a few seconds ago may be old, so always try;
        // the Mac refuses (409) when it isn't locked.
        const assertion = await navigator.credentials.get(requestOptions(p.get, p.mine));
        try {
          await finishUnlock(assertion);
          showToast(t('unlock.sent'), 4000);
        } catch (err) {
          if (err?.detail !== "The Mac isn't locked." || !confirm(t('unlock.confirmRemove'))) throw err;
          await api('/api/unlock/remove', 'POST', { id: p.mine });
          storeId('');
          showToast(t('unlock.removed'), 4000);
        }
      }
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') showToast(t('unlock.cancelled'), 4000);
      else showToast(err?.message || String(err), 6000);
    } finally {
      busy = false;
      button.disabled = false;
      prepared = null;
      prepare();
    }
  };
  refresh();
  return { refresh };
}


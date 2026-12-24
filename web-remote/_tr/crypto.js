// Device keys and signatures for remote access. Formats match the Mac
// (RemoteCrypto.swift) and the signaling server (signaling/core.mjs): raw
// P-256 public keys, raw r||s ECDSA signatures, base64url.
const enc = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad base64url');
  const pad = text.length % 4 === 2 ? '==' : text.length % 4 === 3 ? '=' : '';
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function sha256B64(text) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

export async function deviceId(pubRaw) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', pubRaw))).slice(0, 22);
}

/** New phone key: private key not extractable, kept as a CryptoKey in IndexedDB. */
export async function createPhoneKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, pub: b64url(raw), id: await deviceId(raw) };
}

export async function sign(privateKey, message) {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(message));
  return b64url(new Uint8Array(sig));
}

export async function verify(pubB64, sigB64, message) {
  try {
    const key = await crypto.subtle.importKey('raw', b64urlDecode(pubB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64urlDecode(sigB64), enc.encode(message));
  } catch {
    return false;
  }
}

export async function hmac(secretBytes, message) {
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message))));
}

export function nonce() {
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  return b64url(b);
}

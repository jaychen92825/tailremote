// What travels over the public broker. Anyone can read and write there, so:
//  - every message is AES-256-GCM encrypted with a key that only the Mac and
//    the generated phone page hold (it never goes through the broker);
//  - inside, offers and answers are signed like in the app (P-256, the same
//    strings as web-remote/_tr/protocol.js), which binds the DTLS fingerprint;
//  - an offer counts within a time window, and once.
import { b64url, b64urlDecode, sha256B64, sign, verify, nonce } from '../../../web-remote/_tr/crypto.js';
import { msg } from '../../../web-remote/_tr/protocol.js';

export const MAX_WIRE = 48 * 1024;
export const WINDOW_MS = 5 * 60 * 1000;

const utf8 = new TextEncoder();
const reportText = (macId, phoneId, n, ts, hash) => `tr-test-report-v1|${macId}|${phoneId}|${n}|${ts}|${hash}`;
const errorText = (macId, phoneId, n, code) => `tr-test-error-v1|${macId}|${phoneId}|${n}|${code}`;

export const toMac = (topic) => `${topic}/m`;
export const toPhone = (topic, n) => `${topic}/p/${n}`;

/** `address`: the MQTT topic, so a message can't be moved to another one. */
export async function seal(keyB64, address, value) {
  const key = await crypto.subtle.importKey('raw', b64urlDecode(keyB64), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(address) }, key, utf8.encode(JSON.stringify(value))));
  const wire = new Uint8Array(12 + ct.length);
  wire.set(iv); wire.set(ct, 12);
  return b64url(wire);
}

/** The message, or null for anything not made with this key for this topic. */
export async function unseal(keyB64, address, text) {
  try {
    if (text.length > MAX_WIRE) return null;
    const wire = b64urlDecode(text);
    const key = await crypto.subtle.importKey('raw', b64urlDecode(keyB64), 'AES-GCM', false, ['decrypt']);
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: wire.slice(0, 12), additionalData: utf8.encode(address) }, key, wire.slice(12));
    const value = JSON.parse(new TextDecoder().decode(clear));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// ---- Phone side ----

export async function makeOffer(cfg, privateKey, sdp, n = nonce(), ts = Date.now()) {
  const sig = await sign(privateKey, msg.offer(cfg.macId, cfg.phoneId, n, ts, await sha256B64(sdp)));
  return { nonce: n, wire: await seal(cfg.key, toMac(cfg.topic), { t: 'offer', nonce: n, ts, sdp, sig }) };
}

export async function makeReport(cfg, privateKey, text, n = nonce(), ts = Date.now()) {
  const sig = await sign(privateKey, reportText(cfg.macId, cfg.phoneId, n, ts, await sha256B64(text)));
  return seal(cfg.key, toMac(cfg.topic), { t: 'report', nonce: n, ts, text, sig });
}

/** {sdp} or {error} signed by the Mac for this offer; null for anything else. */
export async function readReply(cfg, n, wire) {
  const m = await unseal(cfg.key, toPhone(cfg.topic, n), wire);
  if (!m || m.nonce !== n) return null;
  if (m.t === 'answer' && typeof m.sdp === 'string' &&
      await verify(cfg.macPub, m.sig, msg.answer(cfg.macId, cfg.phoneId, n, await sha256B64(m.sdp)))) return { sdp: m.sdp };
  if (m.t === 'error' && typeof m.code === 'string' &&
      await verify(cfg.macPub, m.sig, errorText(cfg.macId, cfg.phoneId, n, m.code))) return { error: m.code };
  return null;
}

// ---- Mac side ----

/**
 * Judges what arrives on the Mac's topic. handle(wire) returns
 * {verdict, reply?: {topic, wire}}; verdicts: 'answered', 'repeated', 'report',
 * 'clock', 'busy', 'failed', or a reason it was dropped ('flood', 'not ours',
 * 'bad signature', 'replay', 'expired'). Dropped messages get no reply.
 */
export function createDesk(cfg, privateKey, { answer, onReport = () => {}, now = Date.now, minGapMs = 2000, perSecond = 10, burst = 30 }) {
  const seen = new Map(); // nonce -> {at, reply, repeats}
  let tokens = burst, filled = now(), lastOffer = -Infinity;

  const error = async (n, code) => {
    const topic = toPhone(cfg.topic, n);
    const sig = await sign(privateKey, errorText(cfg.macId, cfg.phoneId, n, code));
    return { topic, wire: await seal(cfg.key, topic, { t: 'error', nonce: n, code, sig }) };
  };

  return async function handle(wire) {
    const at = now();
    tokens = Math.min(burst, tokens + (at - filled) / 1000 * perSecond);
    filled = at;
    if (tokens < 1) return { verdict: 'flood' };
    tokens -= 1;
    if (at > cfg.exp) return { verdict: 'expired' };
    const m = await unseal(cfg.key, toMac(cfg.topic), wire);
    if (!m || !/^[A-Za-z0-9_-]{24}$/.test(m.nonce) || !Number.isFinite(m.ts) || typeof m.sig !== 'string') return { verdict: 'not ours' };
    const body = m.t === 'offer' ? m.sdp : m.t === 'report' ? m.text : null;
    if (typeof body !== 'string') return { verdict: 'not ours' };
    const text = (m.t === 'offer' ? msg.offer : reportText)(cfg.macId, cfg.phoneId, m.nonce, m.ts, await sha256B64(body));
    if (!await verify(cfg.phonePub, m.sig, text)) return { verdict: 'bad signature' };

    for (const [n, s] of seen) if (at - s.at > 2 * WINDOW_MS) seen.delete(n);
    const before = seen.get(m.nonce);
    if (before) {
      // The phone repeats an offer whose answer got lost: same answer, no new session.
      // (No answer yet: it is being made, the next repeat gets it.)
      if (m.t !== 'offer' || ++before.repeats > 12) return { verdict: 'replay' };
      return { verdict: 'repeated', reply: before.reply || undefined };
    }
    if (Math.abs(at - m.ts) > WINDOW_MS) return { verdict: 'clock', reply: m.t === 'offer' ? await error(m.nonce, 'clock') : undefined };
    const entry = { at, reply: null, repeats: 0 };
    seen.set(m.nonce, entry);
    if (m.t === 'report') { onReport(body.slice(0, 16000)); return { verdict: 'report' }; }
    if (at - lastOffer < minGapMs) return { verdict: 'busy', reply: await error(m.nonce, 'busy') };
    lastOffer = at;
    let sdp;
    try { sdp = await answer(body, m.nonce); } catch (e) { return { verdict: 'failed', detail: e.message, reply: await error(m.nonce, 'answer-failed') }; }
    const topic = toPhone(cfg.topic, m.nonce);
    const sig = await sign(privateKey, msg.answer(cfg.macId, cfg.phoneId, m.nonce, await sha256B64(sdp)));
    entry.reply = { topic, wire: await seal(cfg.key, topic, { t: 'answer', nonce: m.nonce, sdp, sig }) };
    return { verdict: 'answered', reply: entry.reply };
  };
}

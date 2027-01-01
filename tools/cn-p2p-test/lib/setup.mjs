// The test's keys, and the phone page that carries the phone's half of them.
import { readFile } from 'node:fs/promises';
import { b64url, deviceId } from '../../../web-remote/_tr/crypto.js';

// Sites that Cloudflare serves under ordinary names. Every one of them has this
// small status page, which also says from which country it was asked.
export const PLAIN = ['https://registry.npmjs.org/cdn-cgi/trace', 'https://unpkg.com/cdn-cgi/trace', 'https://www.cloudflare.com/cdn-cgi/trace'];
// Blocked in mainland China: if it opens, the phone isn't on such a network.
export const CONTROL = 'https://www.google.com/generate_204';

const EC = { name: 'ECDSA', namedCurve: 'P-256' };
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function newKey() {
  const pair = await crypto.subtle.generateKey(EC, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { jwk: await crypto.subtle.exportKey('jwk', pair.privateKey), pub: b64url(raw), id: await deviceId(raw) };
}

/** {cfg, macKey, phoneKey}: cfg is known to both sides, each key only to one. */
export async function newSetup({ days = 7, now = Date.now() } = {}) {
  const mac = await newKey();
  const phone = await newKey();
  return {
    cfg: { v: 1, topic: random(18), key: random(32), macId: mac.id, macPub: mac.pub, phoneId: phone.id, phonePub: phone.pub, exp: now + days * 86400e3 },
    macKey: mac.jwk,
    phoneKey: phone.jwk,
  };
}

export const importPrivate = (jwk) => crypto.subtle.importKey('jwk', jwk, EC, false, ['sign']);

/** One self-contained HTML file: nothing else has to load in China. */
export async function phonePage({ cfg, phoneKey }, { brokers, stun, signal = '', plain = PLAIN, control = CONTROL }) {
  const here = new URL('.', import.meta.url);
  const files = ['../../../web-remote/_tr/crypto.js', '../../../web-remote/_tr/protocol.js', 'net.js', 'mqtt.js', 'envelope.js', 'worker.js', 'phone.js'];
  const parts = await Promise.all(files.map(async (f) => (await readFile(new URL(f, here), 'utf8'))
    .replace(/^import .*$/gm, '').replace(/^export /gm, '')));
  const data = JSON.stringify({ cfg, phoneKey, brokers, stun, signal, plain, control }).replace(/</g, '\\u003c');
  const script = `(() => {\n'use strict';\nconst SETUP = ${data};\n${parts.join('\n')}\nstartPage(SETUP);\n})();`;
  return (await readFile(new URL('../page.html', here), 'utf8')).replace('/*SCRIPT*/', () => script.replace(/<\/script/gi, '<\\/script'));
}

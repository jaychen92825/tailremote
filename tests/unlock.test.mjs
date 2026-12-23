import test from 'node:test';
import assert from 'node:assert/strict';
import { b64url, unb64url, unlockSupported } from '../web/unlock.js';

test('base64url round trip without padding', () => {
  const bytes = new Uint8Array([251, 255, 0, 1, 2, 62, 63]);
  const text = b64url(bytes);
  assert.equal(/[+/=]/.test(text), false);
  assert.deepEqual(Array.from(unb64url(text)), Array.from(bytes));
});

test('passkeys only on https with a domain name', () => {
  const win = { PublicKeyCredential: function () {}, isSecureContext: true };
  assert.equal(unlockSupported({ protocol: 'https:', hostname: 'mac.tail1234.ts.net' }, win), true);
  assert.equal(unlockSupported({ protocol: 'https:', hostname: '100.101.102.103' }, win), false);
  assert.equal(unlockSupported({ protocol: 'http:', hostname: 'mac.tail1234.ts.net' }, win), false);
  assert.equal(unlockSupported({ protocol: 'https:', hostname: 'mac.tail1234.ts.net' }, { isSecureContext: true }), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gestureRows } from '../web/gesture-card.js';
import { SUPPORTED_LOCALES, t } from '../web/i18n.js';

test('every gesture in every mode has its words in every language', () => {
  for (const mode of ['touchscreen', 'mouse', 'direct']) {
    for (const mac of [true, false]) {
      const keys = gestureRows(mode, mac).flat();
      assert.ok(keys.length >= 10);
      for (const key of keys) {
        assert.notEqual(t(key), key, key);
        for (const lang of SUPPORTED_LOCALES.filter((l) => l !== 'en')) {
          const pack = JSON.parse(fs.readFileSync(new URL(`../web/i18n/${lang}.json`, import.meta.url), 'utf8'));
          assert.ok(pack[key], `${lang} ${key}`);
        }
      }
    }
  }
});

test('three fingers, and zooming inside an app, are offered with a Mac only', () => {
  const names = (mac) => gestureRows('touchscreen', mac).map(([name]) => name);
  assert.ok(names(true).includes('gesture.three') && names(true).includes('gesture.pinchMac'));
  assert.ok(!names(false).includes('gesture.three') && names(false).includes('gesture.pinch'));
});

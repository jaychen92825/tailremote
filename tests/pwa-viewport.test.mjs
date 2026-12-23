import test from 'node:test';
import assert from 'node:assert/strict';
import { screenHeightFor, viewportShrunk } from '../web/pwa-viewport.js';

test('a full-width page should be as tall as the screen', () => {
  const screen = { width: 402, height: 874 };
  assert.equal(screenHeightFor(402, screen), 874);
  assert.equal(screenHeightFor(874, screen), 402);
  assert.equal(screenHeightFor(320, screen), 0);
});

test('shrunk only in a standalone app, with no keyboard, clearly short', () => {
  const base = { standalone: true, width: 402, height: 812, tallest: 874, keyboardOpen: false };
  assert.equal(viewportShrunk(base), true);
  assert.equal(viewportShrunk({ ...base, height: 872 }), false);
  assert.equal(viewportShrunk({ ...base, keyboardOpen: true }), false);
  assert.equal(viewportShrunk({ ...base, standalone: false }), false);
  assert.equal(viewportShrunk({ ...base, tallest: 0 }), false);
});

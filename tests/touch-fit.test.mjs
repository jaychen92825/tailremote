import test from 'node:test';
import assert from 'node:assert/strict';
import { touchFitTarget, sameFit, nearlySameFit } from '../web/touch-fit.js';

const ratio = (t) => t.height / t.width;

test('portrait phone gets a 540pt-wide 2x screen with the stage aspect ratio', () => {
  const t = touchFitTarget({ area: { width: 402, height: 874 }, kind: 'phone' });
  assert.equal(t.width, 540);
  assert.equal(t.hiDPI, true);
  assert.ok(Math.abs(ratio(t) - 874 / 402) < 0.01);
  assert.ok(t.height >= 800);
});

test('landscape phone uses the narrowest width that keeps 2x', () => {
  const t = touchFitTarget({ area: { width: 874, height: 402 }, kind: 'phone' });
  assert.ok(t.width >= 800 && t.height >= 525);
  assert.ok(Math.abs(ratio(t) - 402 / 874) < 0.01);
});

test('rotation keeps the long/short relationship', () => {
  const p = touchFitTarget({ area: { width: 390, height: 844 } });
  const l = touchFitTarget({ area: { width: 844, height: 390 } });
  assert.ok(p.height > p.width);
  assert.ok(l.width > l.height);
});

test('squat portrait areas are widened until the long side reaches 800', () => {
  const t = touchFitTarget({ area: { width: 600, height: 700 } });
  assert.ok(t.height >= 800);
  assert.ok(t.width >= 525);
});

test('tablet width follows the 1.24 scale', () => {
  const t = touchFitTarget({ area: { width: 1180, height: 820 }, kind: 'tablet' });
  assert.equal(t.width, 960);
  assert.ok(Math.abs(ratio(t) - 820 / 1180) < 0.01);
});

test('dimensions are even and inside the macOS 2x limit', () => {
  for (const area of [{ width: 300, height: 2000 }, { width: 3000, height: 400 }, { width: 2732, height: 2048 }]) {
    const t = touchFitTarget({ area, kind: 'tablet' });
    assert.equal(t.width % 2, 0);
    assert.equal(t.height % 2, 0);
    assert.ok(t.width <= 4096 && t.height <= 4096);
  }
});

test('windows takes physical pixels', () => {
  assert.deepEqual(touchFitTarget({ area: { width: 402, height: 874 }, platform: 'windows', dpr: 3 }),
    { width: 1206, height: 2622, hiDPI: false });
});

test('unsupported platforms and empty areas return null', () => {
  assert.equal(touchFitTarget({ area: { width: 400, height: 800 }, platform: 'linux' }), null);
  assert.equal(touchFitTarget({ area: { width: 0, height: 800 } }), null);
});

test('sameFit compares logical size and scale', () => {
  const t = { width: 540, height: 1174, hiDPI: true };
  assert.equal(sameFit({ width: 540, height: 1174, pixelWidth: 1080, pixelHeight: 2348 }, t), true);
  assert.equal(sameFit({ width: 540, height: 1174, pixelWidth: 540, pixelHeight: 1174 }, t), false);
});

test('nearlySameFit ignores small height changes from phone toolbars', () => {
  const display = { width: 540, height: 1174, pixelWidth: 1080, pixelHeight: 2348 };
  assert.equal(nearlySameFit(display, { width: 540, height: 1140, hiDPI: true }), true);
  assert.equal(nearlySameFit(display, { width: 540, height: 1000, hiDPI: true }), false);
  assert.equal(nearlySameFit(display, { width: 800, height: 1174, hiDPI: true }), false);
  assert.equal(nearlySameFit(display, { width: 540, height: 1140, hiDPI: false }), false);
});

test('smaller text sizes make the virtual display wider', async () => {
  const { touchFitTarget, TEXT_SIZES } = await import('../web/touch-fit.js');
  const area = { width: 393, height: 780 };
  const large = touchFitTarget({ area, kind: 'phone', textScale: TEXT_SIZES.large });
  const small = touchFitTarget({ area, kind: 'phone', textScale: TEXT_SIZES.small });
  assert.ok(small.width > large.width);
  assert.equal(small.hiDPI, true);
  assert.ok(Math.abs(small.height / small.width - large.height / large.width) < 0.02);
});

test('fit preferences default to a fixed size and large text', async () => {
  const { readFitPrefs, writeFitPrefs } = await import('../web/touch-fit.js');
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.deepEqual(readFitPrefs(storage), { lock: true, text: 'large' });
  writeFitPrefs({ lock: false, text: 'small' }, storage);
  assert.deepEqual(readFitPrefs(storage), { lock: false, text: 'small' });
  store.set('tailremote.fitPrefs', '{"text":"huge"}');
  assert.deepEqual(readFitPrefs(storage), { lock: true, text: 'large' });
});

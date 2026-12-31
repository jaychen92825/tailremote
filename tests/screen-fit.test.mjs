import test from 'node:test';
import assert from 'node:assert/strict';
import { createScreenFit, emptyBeside } from '../web/screen-fit.js';

function setup({ width = 1600, height = 1000 } = {}) {
  const s = { full: false, follows: false, can: true, area: { width: 1600, height: 960 }, sent: [], refuse: false,
    display: { id: 'v', isVirtual: true, width, height, pixelWidth: width * 2, pixelHeight: height * 2 } };
  s.fit = createScreenFit({
    isFull: () => s.full, follows: () => s.follows, canResize: () => s.can, getDisplay: () => s.display, getArea: () => s.area,
    target: (hiDPI) => ({ ...s.area, hiDPI }),
    current: (d) => ({ width: d.width, height: d.height, hiDPI: d.pixelWidth > d.width }),
    resize: async (mode) => {
      s.sent.push(`${mode.width}x${mode.height}${mode.hiDPI ? '@2' : ''}`);
      if (s.refuse) return null;
      const n = mode.hiDPI ? 2 : 1;
      s.display = { ...s.display, width: mode.width, height: mode.height, pixelWidth: mode.width * n, pixelHeight: mode.height * n };
      return s.display;
    },
  });
  return s;
}

test('the room beside the picture', () => {
  assert.equal(emptyBeside({ width: 800, height: 500 }, { width: 1600, height: 1000 }), 0);
  assert.equal(emptyBeside({ width: 1000, height: 1000 }, { width: 1600, height: 1000 }), 600);
  assert.equal(emptyBeside(null, { width: 1, height: 1 }), 0);
});

test('full screen takes its shape, and the old size comes back', async () => {
  const s = setup();
  s.full = true; await s.fit.fit(); await s.fit.fit();
  s.full = false; await s.fit.fit(); await s.fit.fit();
  assert.deepEqual(s.sent, ['1600x960@2', '1600x1000@2']);
});

test('a size picked by hand in full screen stays afterwards', async () => {
  const s = setup();
  s.full = true; await s.fit.fit();
  s.display = { ...s.display, width: 800, height: 480 };
  await s.fit.fit(); // the same shape: left alone
  s.full = false; await s.fit.fit();
  assert.deepEqual(s.sent, ['1600x960@2']);
});

test('only a virtual display, and only for the one who operates', async () => {
  const s = setup();
  s.full = true; s.can = false; await s.fit.fit();
  s.can = true; s.display.isVirtual = false; await s.fit.fit();
  assert.deepEqual(s.sent, []);
});

test('following the window: every size of it, also after full screen', async () => {
  const s = setup();
  s.follows = true; s.area = { width: 1000, height: 700 }; await s.fit.fit();
  s.full = true; s.area = { width: 1600, height: 960 }; await s.fit.fit();
  s.full = false; s.area = { width: 1000, height: 700 }; await s.fit.fit();
  assert.deepEqual(s.sent, ['1000x700@2', '1600x960@2', '1000x700@2']);
});

test('the Mac keeps its size: nothing to put back', async () => {
  const s = setup();
  s.refuse = true; s.full = true; await s.fit.fit();
  s.full = false; await s.fit.fit();
  assert.deepEqual(s.sent, ['1600x960@2']);
});

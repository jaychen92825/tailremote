import test from 'node:test';
import assert from 'node:assert/strict';
import { lensCrop, lensSize, lensZoom, mouseLensEnabled, placeLens, setMouseLensEnabled } from '../web/mouse-lens.js';

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
}

test('the magnifier is on until it is turned off', () => {
  const storage = memoryStorage();
  assert.equal(mouseLensEnabled(storage), true);
  setMouseLensEnabled(false, storage);
  assert.equal(mouseLensEnabled(storage), false);
  setMouseLensEnabled(true, storage);
  assert.equal(mouseLensEnabled(storage), true);
  assert.equal(mouseLensEnabled({ getItem() { throw new Error('blocked'); } }), true);
});

test('a small picture is enlarged more, a zoomed-in one not at all', () => {
  assert.equal(lensZoom(412 / 1512), 5);
  assert.equal(lensZoom(0.5), 3);
  assert.equal(lensZoom(1), 2);
  assert.equal(lensZoom(2), 0);
  assert.equal(lensZoom(0), 3);
  assert.equal(lensSize(412, 860), 148);
  assert.equal(lensSize(320, 200), 124);
  assert.equal(lensSize(1366, 1024), 184);
});

test('the window never covers the tip and stays on the page', () => {
  for (const [width, height] of [[412, 860], [860, 412], [320, 480], [740, 300]]) {
    const size = lensSize(width, height);
    let side = null;
    for (let y = 0; y <= height; y += 7) {
      for (let x = 0; x <= width; x += 11) {
        const spot = placeLens({ x, y, size, width, height, side });
        side = spot.side;
        const where = `${width}x${height} at ${x},${y} (${side})`;
        assert.ok(Math.hypot(spot.cx - x, spot.cy - y) > size / 2 + 4, 'over the tip: ' + where);
        assert.ok(spot.cx - size / 2 >= 0 && spot.cx + size / 2 <= width, 'off the side: ' + where);
        assert.ok(spot.cy - size / 2 >= 0 && spot.cy + size / 2 <= height, 'off the top or bottom: ' + where);
      }
    }
  }
});

test('the window does not jump back and forth near the top', () => {
  const at = (y, side) => placeLens({ x: 200, y, size: 148, width: 412, height: 860, side }).side;
  assert.equal(at(400, null), 'above');
  assert.equal(at(170, 'above'), 'below');
  assert.equal(at(180, 'below'), 'below');
  assert.equal(at(200, 'below'), 'above');
  assert.equal(at(180, 'above'), 'above');
});

test('the tip is in the middle of what is shown, also at the edges of the picture', () => {
  const base = { size: 150, zoom: 3, frameWidth: 400, frameHeight: 800, videoWidth: 800, videoHeight: 1600 };
  const middle = lensCrop({ ...base, pos: { x: 0.5, y: 0.5 } });
  assert.deepEqual(middle, { sx: 350, sy: 750, sw: 100, sh: 100, dx: 0, dy: 0, dw: 1, dh: 1 });
  const corner = lensCrop({ ...base, pos: { x: 0, y: 1 } });
  assert.deepEqual(corner, { sx: 0, sy: 1550, sw: 50, sh: 50, dx: 0.5, dy: 0, dw: 0.5, dh: 0.5 });
});

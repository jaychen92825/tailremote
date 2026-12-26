import test from 'node:test';
import assert from 'node:assert/strict';
import { lensCrop, lensSize, lensZoom, menuArea, mouseLensEnabled, placeLens, setMouseLensEnabled } from '../web/mouse-lens.js';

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
  assert.equal(lensSize(412, 860), 136);
  assert.equal(lensSize(320, 200), 120);
  assert.equal(lensSize(1366, 1024), 176);
});

const full = (width, height) => ({ left: 0, top: 0, right: width, bottom: height });

test('the window never covers the tip and stays on the page', () => {
  for (const [width, height] of [[412, 860], [860, 412], [320, 480], [740, 300]]) {
    const size = lensSize(width, height);
    let spot = null;
    for (let y = 0; y <= height; y += 7) {
      for (let x = 0; x <= width; x += 11) {
        const place = placeLens({ x, y, size, width, height, picture: full(width, height), spot });
        spot = place.spot;
        const where = `${width}x${height} at ${x},${y} (${spot})`;
        assert.ok(Math.hypot(place.cx - x, place.cy - y) > size / 2 + 4, 'over the tip: ' + where);
        assert.ok(place.cx - size / 2 >= 0 && place.cx + size / 2 <= width, 'off the side: ' + where);
        assert.ok(place.cy - size / 2 >= 0 && place.cy + size / 2 <= height, 'off the top or bottom: ' + where);
      }
    }
  }
});

test('next to the picture when a black border has room, covering nothing', () => {
  const size = lensSize(412, 760);
  const wide = { left: 0, top: 246, right: 412, bottom: 514 };
  for (const x of [0, 200, 412]) {
    const place = placeLens({ x, y: 300, size, width: 412, height: 760, picture: wide });
    assert.equal(place.spot, 'above');
    assert.ok(place.cy + size / 2 <= wide.top);
  }
  // A phone on its side: beside the picture.
  const tall = { left: 300, top: 0, right: 560, bottom: 412 };
  assert.equal(placeLens({ x: 400, y: 200, size: 136, width: 860, height: 412, picture: tall }).spot, 'left');
});

test('a menu under the pointer stays readable all the way down', () => {
  // A Mac screen shaped like the phone: the picture fills it.
  const width = 412, height = 760, perPoint = 412 / 640;
  const size = lensSize(width, height);
  // Menus from the left, the middle and the right of the menu bar, 230 points wide.
  for (const title of [30, 90, 150, 210, 300, 390]) {
    const left = Math.min(title - 8, width - 230 * perPoint);
    const menu = { left, right: left + 230 * perPoint, top: 16, bottom: 300 };
    const click = { x: title, y: 8 };
    let spot = null, moves = 0;
    for (let y = 8; y <= 300; y += 4) {
      const place = placeLens({ x: Math.max(title, left + 30), y, size, width, height, picture: full(width, height), perPoint, click, spot });
      if (spot && place.spot !== spot) moves += 1;
      spot = place.spot;
      const over = Math.min(menu.right, place.cx + size / 2) - Math.max(menu.left, place.cx - size / 2);
      const beside = place.cy - size / 2 >= menu.bottom || over <= (menu.right - menu.left) * 0.2;
      assert.ok(beside, `menu at ${title}, pointer at ${y}: ${Math.round(over)} px under the window (${spot})`);
    }
    assert.ok(moves <= 1, `menu at ${title}: moved ${moves} times`);
  }
});

test('the window keeps its corner until something comes near', () => {
  const base = { size: 136, width: 412, height: 760, picture: full(412, 760), perPoint: 0.64 };
  let spot = placeLens({ ...base, x: 300, y: 600 }).spot;
  assert.equal(spot, 'topLeft');
  for (let x = 300; x >= 40; x -= 5) spot = placeLens({ ...base, x, y: 600, spot }).spot;
  assert.equal(spot, 'topLeft');
  // Up the left side, towards it.
  const seen = [];
  for (let y = 600; y >= 0; y -= 5) {
    spot = placeLens({ ...base, x: 60, y, spot }).spot;
    if (seen.at(-1) !== spot) seen.push(spot);
  }
  assert.deepEqual(seen, ['topLeft', 'topRight']);
});

test('a click far away no longer counts', () => {
  const base = { x: 340, y: 420, size: 136, width: 412, height: 760, picture: full(412, 760), perPoint: 0.64, spot: 'topLeft' };
  assert.equal(placeLens({ ...base, click: { x: 60, y: 20 } }).spot, 'topLeft');
  assert.equal(placeLens({ ...base, x: 120, y: 200, click: { x: 60, y: 20 } }).spot, 'topRight');
});

test('the notch and the on-screen mouse are kept free', () => {
  const base = { x: 206, y: 400, size: 136, width: 412, height: 760, picture: full(412, 760) };
  assert.ok(placeLens({ ...base, safeTop: 47 }).cy - 68 >= 47);
  const low = placeLens({ ...base, y: 60, x: 206, click: { x: 90, y: 20 }, dock: 110 });
  assert.ok(low.cy + 68 <= 760 - (low.spot.startsWith('bottom') ? 110 : 0));
  const area = menuArea({ x: 100, y: 100 }, { width: 412, height: 760, perPoint: 0.64 });
  assert.ok(area.right - 100 > 100 - area.left && area.bottom - 100 > 100 - area.top);
});

test('the tip is in the middle of what is shown, also at the edges of the picture', () => {
  const base = { size: 150, zoom: 3, frameWidth: 400, frameHeight: 800, videoWidth: 800, videoHeight: 1600 };
  const middle = lensCrop({ ...base, pos: { x: 0.5, y: 0.5 } });
  assert.deepEqual(middle, { sx: 350, sy: 750, sw: 100, sh: 100, dx: 0, dy: 0, dw: 1, dh: 1 });
  const corner = lensCrop({ ...base, pos: { x: 0, y: 1 } });
  assert.deepEqual(corner, { sx: 0, sy: 1550, sw: 50, sh: 50, dx: 0.5, dy: 0, dw: 0.5, dh: 0.5 });
});

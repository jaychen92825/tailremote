import test from 'node:test';
import assert from 'node:assert/strict';
import { lensCrop, lensSize, lensZoom, mouseLensEnabled, nearClick, placeLens, setMouseLensEnabled } from '../web/mouse-lens.js';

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

// Moves the pointer along points the way the page does: judges a click once,
// when it happens. Returns the places in order, one entry per change.
function walk(base, points, { click = null, spot = null } = {}) {
  const seen = spot ? [spot] : [];
  let fresh = click;
  let last = null;
  for (const [x, y] of points) {
    last = placeLens({ ...base, x, y, spot, click: fresh });
    fresh = null;
    spot = last.spot;
    if (seen.at(-1) !== spot) seen.push(spot);
  }
  return { seen, last, spot };
}
const line = (from, to, steps = 60) => Array.from({ length: steps + 1 }, (_, i) => [
  from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps,
]);
const phone = { size: 136, width: 412, height: 760, picture: full(412, 760), perPoint: 412 / 540 };

test('the window never covers the tip and stays on the page', () => {
  for (const [width, height] of [[412, 860], [860, 412], [320, 480], [740, 300]]) {
    const size = lensSize(width, height);
    let spot = null;
    for (let y = 0; y <= height; y += 7) {
      for (let x = 0; x <= width; x += 11) {
        for (const from of [spot, null]) {
          const place = placeLens({ x, y, size, width, height, picture: full(width, height), spot: from });
          if (from) spot = place.spot;
          const where = `${width}x${height} at ${x},${y} (${place.spot})`;
          assert.ok(Math.hypot(place.cx - x, place.cy - y) > size / 2 + 4, 'over the tip: ' + where);
          assert.ok(place.cx - size / 2 >= 0 && place.cx + size / 2 <= width, 'off the side: ' + where);
          assert.ok(place.cy - size / 2 >= 0 && place.cy + size / 2 <= height, 'off the top or bottom: ' + where);
        }
        spot ??= 'right';
      }
    }
  }
});

test('it stays exactly where it is while the pointer moves about', () => {
  const places = new Set();
  let spot = null;
  // All over the lower three quarters of the page, and the top left.
  for (let i = 0; i < 400; i += 1) {
    const [x, y] = i % 5 ? [(i * 97) % 413, 190 + ((i * 53) % 570)] : [(i * 31) % 200, (i * 17) % 190];
    const place = placeLens({ ...phone, x, y, spot });
    spot = place.spot;
    places.add(`${place.cx},${place.cy}`);
  }
  assert.deepEqual([...places], ['336,76']);
});

test('in a black border around the picture it has one place and never moves', () => {
  const wide = { left: 0, top: 246, right: 412, bottom: 514 };
  const base = { ...phone, picture: wide };
  const places = new Set();
  let spot = null;
  for (let y = 246; y <= 514; y += 9) {
    for (let x = 0; x <= 412; x += 13) {
      const place = placeLens({ ...base, x, y, spot, click: { x, y } });
      spot = place.spot;
      places.add(`${place.spot} ${place.cx},${place.cy}`);
    }
  }
  assert.deepEqual([...places], ['above 206,170']);
  assert.ok(170 + 68 <= wide.top);
  // A phone on its side: beside the picture.
  const tall = { left: 300, top: 0, right: 560, bottom: 412 };
  const side = placeLens({ x: 400, y: 200, size: 136, width: 860, height: 412, picture: tall });
  assert.equal(side.spot, 'besideRight');
  assert.ok(side.cx - 68 >= tall.right);
});

test('it steps aside once when the pointer runs into it, and stays there', () => {
  const up = walk(phone, line([330, 600], [330, 10]));
  assert.deepEqual(up.seen, ['right', 'left']);
  // Moving on, also right at the edge of where it was: no back and forth.
  const on = walk(phone, [...line([330, 10], [330, 300]), ...line([330, 170], [330, 172]), ...line([330, 172], [220, 700])], { spot: up.spot });
  assert.deepEqual(on.seen, ['left']);
  // The next time it appears it is in its place again.
  assert.equal(placeLens({ ...phone, x: 220, y: 700 }).spot, 'right');
  // Unless the pointer is there: not in its place first and then away.
  assert.equal(placeLens({ ...phone, x: 330, y: 200 }).spot, 'left');
});

test('a menu that opens under it stays readable all the way down', () => {
  const { width, height, size, perPoint } = phone;
  // Menus from the left, the middle and the right of the menu bar, 230 points wide.
  for (const title of [30, 90, 150, 210, 300, 390]) {
    const left = Math.min(title - 8, width - 230 * perPoint);
    const menu = { left, right: left + 230 * perPoint, bottom: 300 };
    const x = Math.max(title, left + 30);
    const { seen, last } = walk(phone, [[title, 8], ...line([x, 20], [x, 300])], { click: { x: title, y: 8 }, spot: title > 230 ? 'left' : 'right' });
    assert.equal(seen.length <= 2, true, `menu at ${title}: ${seen}`);
    const over = Math.min(menu.right, last.cx + size / 2) - Math.max(menu.left, last.cx - size / 2);
    assert.ok(over <= (menu.right - menu.left) * 0.25, `menu at ${title}: ${Math.round(over)} px under the window (${last.spot})`);
  }
  assert.ok(height > 300);
});

test('a click further down, or one long ago, moves nothing', () => {
  assert.deepEqual(walk(phone, line([330, 420], [120, 500]), { click: { x: 330, y: 420 } }).seen, ['right']);
  const click = { x: 330, y: 20 };
  assert.equal(nearClick({ x: 300, y: 200 }, click, phone), true);
  assert.equal(nearClick({ x: 60, y: 700 }, click, phone), false);
  assert.equal(nearClick({ x: 60, y: 700 }, null, phone), false);
});

test('the notch is kept free', () => {
  assert.equal(placeLens({ ...phone, x: 206, y: 500, safeTop: 47 }).cy, 47 + 8 + 68);
});

test('the tip is in the middle of what is shown, also at the edges of the picture', () => {
  const base = { size: 150, zoom: 3, frameWidth: 400, frameHeight: 800, videoWidth: 800, videoHeight: 1600 };
  const middle = lensCrop({ ...base, pos: { x: 0.5, y: 0.5 } });
  assert.deepEqual(middle, { sx: 350, sy: 750, sw: 100, sh: 100, dx: 0, dy: 0, dw: 1, dh: 1 });
  const corner = lensCrop({ ...base, pos: { x: 0, y: 1 } });
  assert.deepEqual(corner, { sx: 0, sy: 1550, sw: 50, sh: 50, dx: 0.5, dy: 0, dw: 0.5, dh: 0.5 });
});

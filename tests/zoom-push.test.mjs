// Push up with the keyboard: the picture's bottom edge sits on the top of what
// covers it, including when the page was already resized for the keyboard and
// no inset is given (Android, interactive-widget=resizes-content, key bar off).
import test from 'node:test';
import assert from 'node:assert/strict';

function setup() {
  let rect = { left: 0, top: 0, width: 400, height: 800 };
  const observers = [];
  globalThis.matchMedia = () => ({ addEventListener() {} });
  globalThis.window = { devicePixelRatio: 2, addEventListener() {}, visualViewport: null };
  globalThis.document = { getElementById: () => null, body: { classList: { contains: (c) => c === 'touch-mode' } } };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class { constructor(cb) { observers.push(cb); } observe() {} };
  const stage = { getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }) };
  const video = { videoWidth: 1000, videoHeight: 2000, style: {}, classList: { add() {}, remove() {} }, addEventListener() {} };
  return {
    stage, video,
    resize(h) { rect = { ...rect, height: h }; observers.forEach((cb) => cb()); },
  };
}

test('push up with no inset (page resized for the keyboard): bottom on the keyboard top', async () => {
  const env = setup();
  const { createZoom } = await import('../web/zoom.js?push1');
  const zoom = createZoom(env.stage, env.video);
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 800);
  // Keyboard opens: the page (and stage) shrink to 450; key bar off, inset 0.
  env.resize(450);
  zoom.setFitLock({ width: 400, height: 800 });
  zoom.setKeyboardInset(0);
  zoom.setPushBottom(450);
  assert.equal(Math.round(zoom.frame.height), 800, 'keeps its width and size');
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 450, 'bottom edge on the keyboard top');
  assert.equal(zoom.pushDebug().result, 'aligned');
});

test('push up with a key bar inset: bottom on the key bar top', async () => {
  const env = setup();
  const { createZoom } = await import('../web/zoom.js?push2');
  const zoom = createZoom(env.stage, env.video);
  env.resize(450);
  zoom.setFitLock({ width: 400, height: 800 });
  zoom.setKeyboardInset(90, undefined, 36);
  zoom.setPushBottom(360);
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 360);
});

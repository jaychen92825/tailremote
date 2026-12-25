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
  zoom.setKeyboardOpen(true);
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
  zoom.setKeyboardOpen(true);
  zoom.setFitLock({ width: 400, height: 800 });
  zoom.setKeyboardInset(90, undefined, 36);
  zoom.setPushBottom(360);
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 360);
});

test('keyboard state has one source: push sizes alone do nothing, closing ends push up', async () => {
  const env = setup();
  const { createZoom } = await import('../web/zoom.js?push3');
  const zoom = createZoom(env.stage, env.video);
  env.resize(450);
  // Push sizes without the keyboard being up: no push.
  zoom.setFitLock({ width: 400, height: 800 });
  zoom.setPushBottom(450);
  assert.equal(zoom.pushDebug().result, 'no keyboard');
  assert.equal(zoom.keyboardOpen, false);
  zoom.setKeyboardOpen(true);
  zoom.setPushBottom(449);
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 449);
  // Keyboard down (page back to full height): push up ends with it.
  env.resize(800);
  zoom.setKeyboardOpen(false);
  assert.equal(zoom.pushDebug().fitLock, null);
  assert.equal(Math.round(zoom.frame.top), 0);
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 800);
});

test('a hand move is forgotten when the keyboard comes up again', async () => {
  const env = setup();
  const { createZoom } = await import('../web/zoom.js?push4');
  const zoom = createZoom(env.stage, env.video);
  env.resize(450);
  zoom.setKeyboardOpen(true);
  zoom.setFitLock({ width: 400, height: 800 });
  zoom.setPushBottom(450);
  // Panning with the keyboard up works (no inset given) and stops push up.
  const before = zoom.frame.top;
  zoom.panBy(0, 100);
  assert.equal(Math.round(zoom.frame.top - before), 100);
  assert.equal(zoom.pushDebug().userPanned, true);
  zoom.setKeyboardOpen(false);
  env.resize(450);
  zoom.setKeyboardOpen(true);
  zoom.setFitLock({ width: 400, height: 800 });
  zoom.setPushBottom(450);
  assert.equal(zoom.pushDebug().userPanned, false);
  assert.equal(Math.round(zoom.frame.top + zoom.frame.height), 450);
});

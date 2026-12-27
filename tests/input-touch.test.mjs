import test from 'node:test';
import assert from 'node:assert/strict';
import { installTouchInput, mouseGain, smoothSpeed } from '../web/input-touch.js';
import { inputSender } from '../web/input-sender.js';
import { noteDismissTap } from '../web/dismiss-tap.js';

function target() {
  const listeners = new Map();
  return {
    addEventListener(name, fn) { listeners.set(name, fn); },
    focus() {},
    emit(name, points = []) {
      listeners.get(name)?.({
        targetTouches: points.map(([clientX, clientY]) => ({ clientX, clientY })),
        cancelable: true,
        preventDefault() {},
      });
    },
  };
}

// Exercise the actual installed handlers with a deterministic clock, rather
// than a second copy of the gesture recognizer.
function fixture(t, { mode = 'touchscreen', remoteMagnify = true, zoomed = false, scrollScale = 1, keyboardOpen = false, height = 300 } = {}) {
  let now = 100;
  let nextId = 1;
  const timers = new Map(), rafs = new Map();
  const replace = (name, value) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => prev ? Object.defineProperty(globalThis, name, prev) : delete globalThis[name]);
  };
  const stage = target(), keyboard = target();
  replace('window', target());
  replace('document', { getElementById: () => null, activeElement: keyboard });
  replace('performance', { now: () => now });
  replace('setTimeout', (fn, delay) => {
    const id = nextId++;
    timers.set(id, { fn, due: now + delay });
    return id;
  });
  replace('clearTimeout', (id) => timers.delete(id));
  replace('requestAnimationFrame', (fn) => {
    const id = nextId++;
    rafs.set(id, fn);
    return id;
  });
  replace('cancelAnimationFrame', (id) => rafs.delete(id));
  const advance = (ms) => {
    const until = now + ms;
    while (true) {
      const due = [...timers.entries()].filter(([, timer]) => timer.due <= until)
        .sort((a, b) => a[1].due - b[1].due)[0];
      if (!due) break;
      now = due[1].due;
      timers.delete(due[0]);
      due[1].fn();
    }
    now = until;
  };
  const frame = (ms = 16) => {
    advance(ms);
    for (const [id, cb] of [...rafs.entries()]) {
      rafs.delete(id);
      cb(now);
    }
  };
  const events = [], wire = [], pans = [], zooms = [], keys = [];
  const state = { latched: new Set(), buttons: 0, pos: { x: 0.5, y: 0.5 } };
  const zoom = {
    frame: { left: 0, top: 0, width: 300, height },
    viewport: { left: 0, top: 0, right: 300, bottom: height, width: 300, height },
    isZoomed: zoomed, scale: zoomed ? 2 : 1, keyboardInset: 0, keyboardOpen,
    panBy: (...args) => pans.push(args), zoomAt: (...args) => zooms.push(args),
    settle() {}, stopSettle() {}, isOutOfBounds: () => false,
  };
  const channel = { readyState: 'open', bufferedAmount: 0, send: (data) => wire.push(new Uint8Array(data.slice(0))) };
  const sender = inputSender(channel);
  const send = (event) => {
    events.push({ ...event });
    sender(event);
  };
  const pointer = (action, button, modifiers) => {
    const bit = [1, 4, 2][button];
    if (action === 'down') state.buttons |= bit;
    if (action === 'up') state.buttons &= ~bit;
    send({ type: 'pointer', action, button, buttons: state.buttons, ...state.pos, modifiers });
  };
  const touch = installTouchInput({
    stage, zoom, touchViewer: true, touchCursor: null, softKeyboard: keyboard,
    mode: () => mode, remoteMagnify: () => remoteMagnify, touchScrollScale: () => scrollScale, state, modifiers: () => 0,
    pointAt: (x, y, crop = false) => (!crop && (x < 0 || y < 0 || x > 300 || y > 300)) ? null :
      { x: Math.max(0, Math.min(1, x / 300)), y: Math.max(0, Math.min(1, y / 300)) },
    pointer, commitTap: (tap, emit) => emit(tap), send, transmit: send,
    enqueue: (fn) => fn(), keyTap() {}, clearLatched() {}, consumeLatched: () => [],
    emitKey: (action, code) => keys.push([action, code]),
  });
  t.after(() => sender.cancelPending());
  const start = (...points) => stage.emit('touchstart', points);
  const move = (...points) => stage.emit('touchmove', points);
  const end = (...points) => stage.emit('touchend', points);
  return { start, move, end, frame, advance, cancel: () => stage.emit('touchcancel'),
    touch, events, wire, state, pans, zooms, rafs, keys };
}

const buttons = (f) => f.events.filter((e) => e.type === 'pointer' && e.action !== 'move')
  .map(({ action, button }) => [action, button]);
const wheels = (f) => f.events.filter((e) => e.type === 'wheel');

test('touchscreen tap instantly clicks absolute touch point', (t) => {
  const f = fixture(t);
  f.start([90, 120]); f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
  assert.equal(f.events.find((e) => e.action === 'down').x, 0.3);
  assert.equal(f.state.buttons, 0);
});

test('single-finger swipe scrolls the initial touched control, not a mouse selection or local pan', (t) => {
  const f = fixture(t);
  f.start([90, 120]); f.advance(20); f.move([92, 116]); f.advance(20); f.move([100, 90]);
  assert.equal(wheels(f).length, 1);
  assert.equal(wheels(f)[0].dy, 30);
  assert.equal(wheels(f)[0].dx, -10);
  assert.equal(wheels(f)[0].x, 0.3);
  assert.equal(wheels(f)[0].y, 0.4);
  assert.equal(f.events.some((e) => e.type === 'pointer'), false);
  assert.equal(f.pans.length, 0);
  assert.deepEqual(f.wire.map((b) => b[0]), [4]);
  f.advance(450); f.end();
  assert.deepEqual(buttons(f), []);
});

test('touchscreen horizontal swipe works even when local view is zoomed', (t) => {
  const f = fixture(t, { zoomed: true });
  f.start([100, 100]); f.advance(20); f.move([160, 100]); f.end();
  assert.equal(wheels(f)[0].dx, -60);
  assert.ok(wheels(f)[0].dy === 0);
  assert.equal(f.pans.length, 0);
  assert.deepEqual(buttons(f), []);
});

test('stationary long press waits until lift then selects the word (double click)', (t) => {
  const f = fixture(t);
  f.start([100, 100]); f.advance(425);
  assert.deepEqual(buttons(f), []);
  f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0], ['down', 0], ['up', 0]]);
});

test('two-finger tap is a right click', (t) => {
  const f = fixture(t);
  f.start([100, 100], [140, 100]); f.end([100, 100]); f.end();
  assert.deepEqual(buttons(f), [['down', 2], ['up', 2]]);
});

test('two-finger tap anywhere right-clicks where the last tap left the cursor', (t) => {
  const f = fixture(t);
  f.start([90, 120]); f.end();
  f.start([210, 240], [250, 240]); f.end([210, 240]); f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0], ['down', 2], ['up', 2]]);
  const right = f.events.find((e) => e.type === 'pointer' && e.action === 'down' && e.button === 2);
  assert.equal(right.x, 0.3);
  assert.equal(right.y, 0.4);
});

test('a quick two-finger tap that slides a little as it lands is still a right click', (t) => {
  const f = fixture(t);
  f.start([100, 100], [140, 100]); f.advance(40); f.move([106, 108], [156, 112]); f.advance(40); f.end([106, 108]); f.end();
  assert.deepEqual(buttons(f), [['down', 2], ['up', 2]]);
  assert.equal(wheels(f).length, 0);
});

test('a slower two-finger slide still scrolls, with no right click', (t) => {
  const f = fixture(t);
  f.start([100, 100], [140, 100]); f.advance(250); f.move([100, 80], [140, 80]); f.advance(20); f.move([100, 60], [140, 60]); f.end([100, 60]); f.end();
  assert.ok(wheels(f).length >= 1);
  assert.deepEqual(buttons(f), []);
});

test('long press then move becomes left drag, with release on lift', (t) => {
  const f = fixture(t);
  f.start([100, 100]); f.advance(425); f.move([130, 140]);
  assert.deepEqual(buttons(f), [['down', 0]]);
  assert.equal(f.state.buttons, 1);
  f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
  assert.equal(f.state.buttons, 0);
  assert.equal(wheels(f).length, 0);
});

test('cancelling a drag releases the left button without a context click', (t) => {
  const f = fixture(t);
  f.start([100, 100]); f.advance(425); f.move([150, 150]); f.cancel();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
  assert.equal(f.state.buttons, 0);
});

test('fast swipe has inertia and touching again catches it without clicking', (t) => {
  const f = fixture(t);
  f.start([150, 150]); f.advance(16); f.move([150, 100]); f.end();
  assert.ok(f.rafs.size > 0);
  f.frame();
  const count = wheels(f).length;
  assert.ok(count >= 2);
  f.start([150, 120]); f.end(); f.frame(100);
  assert.equal(wheels(f).length, count);
  assert.equal(f.rafs.size, 0);
  assert.deepEqual(buttons(f), []);
});

test('a tap on the slow tail of a fling clicks (and stops the fling)', (t) => {
  // The remote picture lags, so the page already looks still: swallowing this
  // tap read as a missed click. A fast fling is still only caught (above).
  const f = fixture(t);
  f.start([150, 150]); f.advance(16); f.move([150, 100]); f.end();
  for (let i = 0; i < 40; i += 1) f.frame(16); // about 0.64 s: under the catch speed
  assert.ok(f.rafs.size > 0, 'fling still running');
  f.start([150, 120]); f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
  f.frame(100);
  assert.equal(f.rafs.size, 0);
});

test('touch from outside the remote frame cannot click or scroll', (t) => {
  const f = fixture(t);
  f.start([-10, 100]); f.advance(20); f.move([50, 100]); f.end();
  assert.deepEqual(f.events, []);
});

test('macOS two-finger pinch sends begin/change/end and no click on remaining finger', (t) => {
  const f = fixture(t);
  f.start([100, 150]); f.start([100, 150], [200, 150]);
  f.advance(20); f.move([80, 150], [220, 150]); f.end([80, 150]); f.end();
  assert.deepEqual(f.events.map((e) => e.phase), ['begin', 'change', 'end']);
  assert.ok(Math.abs(f.events[1].amount - 0.4) < 1e-6);
  assert.deepEqual(f.wire.map((b) => b[0]), [8, 8, 8]);
  assert.equal(f.zooms.length, 0);
  assert.deepEqual(buttons(f), []);
});

test('non-macOS pinch zooms local viewer instead', (t) => {
  const f = fixture(t, { remoteMagnify: false });
  f.start([100, 150], [200, 150]); f.move([80, 150], [220, 150]); f.end();
  assert.equal(f.zooms.length, 1);
  assert.equal(f.zooms[0][0], 1.4);
  assert.deepEqual(f.events, []);
});

test('three fingers pinch the local viewport on Mac', (t) => {
  const f = fixture(t);
  f.start([100, 150], [200, 150], [150, 170]);
  f.move([80, 150], [220, 150], [150, 170]); f.end();
  assert.equal(f.zooms[0][0], 1.4);
  assert.deepEqual(f.events, []);
});

test('multi-touch cancellation terminates active magnification', (t) => {
  const f = fixture(t);
  f.start([100, 150], [200, 150]); f.move([80, 150], [220, 150]); f.cancel();
  assert.deepEqual(f.events.map((e) => e.phase), ['begin', 'change', 'end']);
});

test('legacy direct mode retains single-finger local pan', (t) => {
  const f = fixture(t, { mode: 'direct' });
  f.start([100, 100]); f.advance(16); f.move([100, 60]); f.advance(100); f.end();
  assert.equal(f.pans.length, 1);
  assert.equal(wheels(f).length, 0);
  assert.deepEqual(buttons(f), []);
});

test('legacy mouse mode retains relative cursor movement', (t) => {
  const f = fixture(t, { mode: 'mouse' });
  f.start([100, 100]); f.advance(16); f.move([120, 100]); f.end();
  assert.equal(wheels(f).length, 0);
  assert.ok(f.events.some((e) => e.type === 'pointer' && e.action === 'move'));
});

test('touchscreen scroll uses display scale for both swipe and inertia', (t) => {
  const f = fixture(t, { scrollScale: 3 });
  f.start([150, 150]); f.advance(16); f.move([150, 100]); f.end();
  assert.equal(wheels(f)[0].dy, 150);
  f.frame();
  assert.ok(wheels(f)[1].dy > 30);
  f.start([150, 100]); f.end();
});

test('adding a finger to an active drag releases it and never clicks the remaining touch', (t) => {
  const f = fixture(t);
  f.start([100, 100]); f.advance(425); f.move([120, 120]);
  f.start([120, 120], [200, 150]); f.end([120, 120]); f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
  assert.equal(f.state.buttons, 0);
});

test('mode/session cancellation stops remote magnification when the wire is open', (t) => {
  const f = fixture(t);
  f.start([100, 150], [200, 150]); f.move([80, 150], [220, 150]); f.touch.cancelGesture(true);
  assert.deepEqual(f.events.map((e) => e.phase), ['begin', 'change', 'end']);
});

const comboKeys = (f) => f.keys.filter(([action]) => action === 'down').map(([, code]) => code);

test('three-finger swipe left switches to the desktop on the right (Control-Right), once', (t) => {
  for (const mode of ['touchscreen', 'mouse']) {
    const f = fixture(t, { mode });
    f.start([150, 150], [180, 150], [210, 150]); f.advance(20);
    f.move([120, 152], [150, 152], [180, 152]); f.advance(20);
    f.move([60, 152], [90, 152], [120, 152]); f.advance(20);
    f.move([20, 152], [50, 152], [80, 152]);
    f.end();
    assert.deepEqual(comboKeys(f), ['ControlLeft', 'ArrowRight'], mode);
    assert.deepEqual(f.keys.map(([a]) => a), ['down', 'down', 'up', 'up'], mode);
    assert.equal(f.pans.length, 0, mode);
    assert.deepEqual(buttons(f), [], mode);
  }
});

test('three-finger swipe up opens Mission Control; right goes to the desktop on the left', (t) => {
  const up = fixture(t);
  up.start([100, 200], [130, 200], [160, 200]); up.advance(20);
  up.move([100, 160], [130, 160], [160, 160]); up.advance(20);
  up.move([100, 110], [130, 110], [160, 110]); up.end();
  assert.deepEqual(comboKeys(up), ['ControlLeft', 'ArrowUp']);
  const right = fixture(t);
  right.start([60, 150], [90, 150], [120, 150]); right.advance(20);
  right.move([100, 150], [130, 150], [160, 150]); right.advance(20);
  right.move([150, 150], [180, 150], [210, 150]); right.end();
  assert.deepEqual(comboKeys(right), ['ControlLeft', 'ArrowLeft']);
});

test('three fingers still move the picture when zoomed in, with the keyboard up, or off a Mac', (t) => {
  for (const opts of [{ zoomed: true }, { keyboardOpen: true }, { remoteMagnify: false }]) {
    const f = fixture(t, opts);
    f.start([150, 150], [180, 150], [210, 150]); f.advance(20);
    f.move([120, 152], [150, 152], [180, 152]); f.advance(20);
    f.move([40, 152], [70, 152], [100, 152]); f.end();
    assert.deepEqual(f.keys, [], JSON.stringify(opts));
    assert.ok(f.pans.length > 0, JSON.stringify(opts));
  }
});

test('a touch that closed a menu does nothing on the Mac, second finger included', (t) => {
  const f = fixture(t);
  noteDismissTap({ pointerType: 'touch' });
  f.start([100, 100]);
  f.start([100, 100], [140, 100]);
  f.move([100, 60], [140, 60]);
  f.end([100, 60]);
  f.end();
  f.advance(1000);
  assert.deepEqual(f.events, []);
  // The next touch is an ordinary tap again.
  f.start([100, 100]); f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
});

test('a menu closed by a tap elsewhere, not on the picture, leaves the next tap alone', (t) => {
  const f = fixture(t);
  noteDismissTap({ pointerType: 'touch' });
  f.advance(400);
  f.start([100, 100]); f.end();
  assert.deepEqual(buttons(f), [['down', 0], ['up', 0]]);
});

// How far the pointer goes for one swipe of a finger that speeds up and slows
// down again, looked at 60 times a second like touch events.
function swipe(px, ms) {
  const at = (time) => { const u = Math.min(1, time / ms); return px * (10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5); };
  let speed = 0, went = 0, last = 0;
  for (let time = 1000 / 60, i = 0; time < ms + 1000 / 60; time += 1000 / 60, i += 1) {
    const step = at(time) - last;
    last += step;
    speed = i === 0 ? 0 : smoothSpeed(speed, step / (1000 / 60));
    went += step * mouseGain(400, speed);
  }
  return went;
}

test('the pointer moves as far as a slow finger, and much farther than a quick one', () => {
  const height = 746; // the picture on a phone
  assert.ok(Math.abs(swipe(12, 200) - 12) < 0.1, 'a careful move is 1 to 1');
  assert.ok(swipe(60, 400) < 62, 'so is a slow swipe');
  assert.ok(height / swipe(100, 160) < 3, 'an ordinary swipe: ' + (height / swipe(100, 160)).toFixed(1));
  assert.ok(height / swipe(110, 110) < 2, 'a quick swipe: ' + (height / swipe(110, 110)).toFixed(1));
  assert.ok(swipe(130, 90) < height, 'one flick does not jump over the whole screen');
  let last = 0;
  for (let speed = 0; speed <= 4; speed += 0.05) {
    const gain = mouseGain(400, speed);
    assert.ok(gain >= last && gain <= 4.5, `gain ${gain} at ${speed}`);
    last = gain;
  }
  assert.equal(mouseGain(NaN, 1), 1);
});

test('slowing down brings the fine movement back at once', () => {
  let speed = 1.5;
  for (let i = 0; i < 3; i += 1) speed = smoothSpeed(speed, 0.1);
  assert.ok(mouseGain(400, speed) < 1.05);
  assert.ok(smoothSpeed(0.2, 1) < 0.8, 'one odd sample does not count in full');
});

test('two quick swipes, or three ordinary ones, take the pointer from the bottom to the top', (t) => {
  const swipesToTop = (px, ms) => {
    const f = fixture(t, { mode: 'mouse', height: 746 });
    f.state.pos = { x: 0.5, y: 1 };
    let swipes = 0;
    while (f.state.pos.y > 0.01 && swipes < 20) {
      f.advance(250);
      f.start([150, 600]);
      for (let time = 16; time < ms + 16; time += 16) {
        const u = Math.min(1, time / ms);
        f.advance(16);
        f.move([150, 600 - px * (10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5)]);
      }
      f.end();
      swipes += 1;
    }
    return swipes;
  };
  assert.ok(swipesToTop(110, 110) <= 2, 'quick: ' + swipesToTop(110, 110));
  assert.ok(swipesToTop(130, 90) <= 2, 'flick: ' + swipesToTop(130, 90));
  assert.ok(swipesToTop(100, 160) <= 3, 'ordinary: ' + swipesToTop(100, 160));
});

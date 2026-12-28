import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPictureSleep, readSleepAfter } from '../web/picture-sleep.js';

const MINUTE = 60_000;

// A page that waits for its picture does so until there is another connection.
const open = [];
afterEach(() => { for (const env of open.splice(0)) env.session = null; });

function setup() {
  const listeners = {};
  const target = (name) => ({
    addEventListener: (type, fn) => { (listeners[`${name}:${type}`] ||= []).push(fn); },
  });
  const fire = (type, event = {}) => {
    const stopped = { it: false };
    for (const fn of listeners[type] || []) {
      fn({ preventDefault() {}, stopImmediatePropagation() { stopped.it = true; }, ...event });
    }
    return stopped.it;
  };
  const env = {
    time: 1_000_000, sent: [], states: [], frames: 100, energy: 0, audible: false, supported: true, minutes: 10, released: 0, fire,
    doc: { visibilityState: 'visible', pictureInPictureElement: null, ...target('doc') },
    video: target('video'),
  };
  env.connect = () => {
    env.session = {
      pc: { connectionState: 'connected' }, isInputHealthy: () => true,
      sendRaw: (word) => { env.sent.push(word); return true; },
    };
  };
  env.connect();
  open.push(env);
  env.sleep = createPictureSleep({
    getSession: () => env.session, video: env.video, supported: () => env.supported, hasPicture: () => true,
    audible: () => env.audible, isPicture: (node) => node === 'stage', readFrames: async () => env.frames,
    beforeSleep: () => { env.released += 1; }, onChange: (state) => env.states.push(state),
    minutes: () => env.minutes, soundEnergy: async () => env.energy,
    doc: env.doc, win: target('win'), now: () => env.time, wait: async () => { env.time += 50; await new Promise(setImmediate); },
  });
  env.visible = (on) => {
    env.doc.visibilityState = on ? 'visible' : 'hidden';
    fire('doc:visibilitychange');
  };
  /** Lets time go by, with the ticks of a real page. */
  env.pass = async (ms, each) => {
    for (let left = ms; left > 0; left -= 5000) {
      env.time += Math.min(5000, left);
      each?.();
      await env.sleep.tick();
    }
  };
  env.settled = async () => { for (let i = 0; i < 20; i += 1) await new Promise(setImmediate); };
  env.take = () => env.sent.splice(0).join(' ');
  return env;
}

test('the time is 10 minutes unless it was set', () => {
  assert.equal(readSleepAfter(), 10);
});

test('pauses after the set time without input, and only then', async () => {
  const env = setup();
  await env.pass(9 * MINUTE);
  env.fire('win:pointerdown');
  await env.pass(9.9 * MINUTE);
  assert.equal(env.take(), '');
  await env.pass(MINUTE / 5);
  assert.equal(env.take(), 'video-sleep');
  assert.equal(env.sleep.state, 'asleep');
  assert.equal(env.released, 1);
  await env.pass(60 * MINUTE);
  assert.equal(env.take(), '');
  env.minutes = 0;
  env.fire('win:pointerdown');
  env.frames += 1;
  await env.settled();
  env.take();
  await env.pass(60 * MINUTE);
  assert.equal(env.take(), '');
});

test('nothing goes to the Mac until a new picture is there', async () => {
  const env = setup();
  const down = { type: 'key', action: 'down', code: 'KeyA' };
  assert.equal(env.sleep.allow(down), true);
  await env.pass(11 * MINUTE);
  assert.equal(env.sleep.allow({ type: 'key', action: 'up', code: 'KeyA' }), true, 'a key that was down before still ends');
  assert.equal(env.fire('win:keydown', { code: 'KeyB', target: 'stage' }), true);
  assert.equal(env.take(), 'video-sleep video-wake');
  await env.settled();
  assert.equal(env.sleep.state, 'waking');
  assert.equal(env.sleep.allow({ type: 'pointer', action: 'down', button: 0 }), false);
  assert.equal(env.sleep.allow({ type: 'text', text: 'x' }), false);
  assert.equal(env.sleep.allow({ type: 'wheel' }), false);
  assert.equal(env.sleep.allow({ type: 'pointer', action: 'move', buttons: 0 }), true);
  env.frames += 1;
  await env.settled();
  assert.equal(env.sleep.state, 'awake');
  assert.deepEqual(env.states, ['asleep', 'waking', 'awake']);
  assert.equal(env.fire('win:keyup', { code: 'KeyB', target: 'stage' }), true);
  assert.equal(env.sleep.allow({ type: 'pointer', action: 'up', button: 0 }), false, 'the click that was held back');
  assert.equal(env.sleep.allow({ type: 'pointer', action: 'down', button: 0 }), true);
});

test('typing in a panel wakes the picture and is not lost', async () => {
  const env = setup();
  await env.pass(11 * MINUTE);
  assert.equal(env.fire('win:keydown', { code: 'KeyB', target: 'search' }), false);
  assert.equal(env.take(), 'video-sleep video-wake');
});

test('asks again when the screen stands still and nothing comes', async () => {
  const env = setup();
  await env.pass(11 * MINUTE);
  env.take();
  env.fire('win:pointerdown');
  for (let i = 0; i < 4; i += 1) await env.settled();
  assert.match(env.take(), /^video-wake request-keyframe/);
});

test('a film goes on without input, also through a quiet scene', async () => {
  const env = setup();
  env.audible = true;
  await env.pass(30 * MINUTE, () => { env.energy += 0.01; });
  assert.equal(env.take(), '');
  await env.pass(40_000);
  await env.pass(5000, () => { env.energy += 0.01; });
  await env.pass(40_000);
  assert.equal(env.take(), '');
  await env.pass(30_000);
  assert.equal(env.take(), 'video-sleep');
});

test('with sound on but silent it pauses in time', async () => {
  const env = setup();
  env.audible = true;
  await env.pass(9.9 * MINUTE);
  assert.equal(env.take(), '');
  await env.pass(10_000);
  assert.equal(env.take(), 'video-sleep');
});

test('the Mac counts the seconds in the background', async () => {
  const env = setup();
  env.visible(false);
  assert.equal(env.take(), 'video-sleep:15');
  env.time += 5000;
  env.visible(true);
  assert.equal(env.take(), 'video-wake');
  assert.equal(env.sleep.state, 'awake');
  env.visible(false);
  env.time += 20_000;
  env.visible(true);
  assert.equal(env.take(), 'video-sleep:15 video-wake');
  assert.equal(env.sleep.state, 'waking');
  env.visible(false);
  assert.equal(env.sleep.state, 'awake', 'left again before the picture was back');
  assert.equal(env.take(), 'video-sleep:15');
});

test('the mini window keeps the picture', async () => {
  const env = setup();
  env.doc.pictureInPictureElement = env.video;
  env.visible(false);
  await env.pass(30 * MINUTE);
  assert.equal(env.take(), '');
  env.doc.pictureInPictureElement = null;
  env.fire('video:leavepictureinpicture');
  assert.equal(env.take(), 'video-sleep:15');
  // Chrome may open it by itself a moment after the page is gone.
  env.doc.pictureInPictureElement = env.video;
  env.fire('video:enterpictureinpicture');
  assert.equal(env.take(), 'video-wake');
});

test('a mouse that lies still is no input, a moved one is', async () => {
  const env = setup();
  env.fire('win:pointermove', { screenX: 100, screenY: 100 });
  await env.pass(11 * MINUTE);
  env.fire('win:pointermove', { screenX: 101, screenY: 100 });
  assert.equal(env.take(), 'video-sleep');
  env.fire('win:pointermove', { screenX: 120, screenY: 100 });
  assert.equal(env.take(), 'video-wake');
});

test('a new connection starts awake, and pauses again when still nobody is there', async () => {
  const env = setup();
  await env.pass(11 * MINUTE);
  env.take();
  env.connect();
  assert.equal(env.sleep.state, 'awake');
  await env.pass(5000);
  assert.equal(env.take(), 'video-sleep');
});

test('a Mac that does not know the messages gets none', async () => {
  const env = setup();
  env.supported = false;
  env.visible(false);
  env.visible(true);
  await env.pass(30 * MINUTE);
  assert.equal(env.take(), '');
});

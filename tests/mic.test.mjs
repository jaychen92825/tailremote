import test from 'node:test';
import assert from 'node:assert/strict';
import { micFrame, MIC_FRAME } from '../web/mic.js';

test('mic frames carry the type, a little-endian sequence and the samples', () => {
  const pcm = new Int16Array([1, -2, 300]);
  const frame = micFrame(0x1234, pcm);
  assert.equal(frame[0], MIC_FRAME);
  assert.equal(frame[1], 0x34);
  assert.equal(frame[2], 0x12);
  assert.equal(frame.length, 3 + 6);
  const back = new Int16Array(frame.slice(3).buffer);
  assert.deepEqual(Array.from(back), [1, -2, 300]);
});

// A fake browser: getUserMedia and addModule wait until the test lets them go,
// so the test can stop, toggle again or swap the session in the middle.
function fakeBrowser() {
  const tracks = [];
  const pendingMedia = [];
  const pendingModules = [];
  const nodes = [];
  globalThis.window = { isSecureContext: true, confirm: () => true };
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ bundled: true, installed: true, ready: true }) });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: {
    mediaDevices: {
      getUserMedia: () => new Promise((resolve) => {
        pendingMedia.push(() => {
          const track = { live: true, stop() { this.live = false; } };
          tracks.push(track);
          resolve({ getTracks: () => [track] });
        });
      }),
    },
  } });
  globalThis.AudioContext = class {
    constructor() {
      this.closed = false;
      this.destination = {};
      this.audioWorklet = { addModule: () => new Promise((resolve) => pendingModules.push(resolve)) };
    }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    close() { this.closed = true; return Promise.resolve(); }
  };
  globalThis.AudioWorkletNode = class {
    constructor() { this.port = {}; nodes.push(this); }
    connect() {}
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    tracks,
    nodes,
    liveTracks: () => tracks.filter((t) => t.live).length,
    // Lets every waiting browser step finish, in order.
    async settle() {
      for (let i = 0; i < 6; i++) {
        await tick();
        while (pendingMedia.length) pendingMedia.shift()();
        await tick();
        while (pendingModules.length) pendingModules.shift()();
      }
      await tick();
    },
  };
}

function fakeSession() {
  const sent = [];
  return { sent, sendMic: (bytes) => { sent.push(bytes); return true; } };
}

const { createRemoteMic } = await import('../web/mic.js');

test('stopping while the microphone is starting keeps it off and frees what the start made', async () => {
  const browser = fakeBrowser();
  const session = fakeSession();
  const mic = createRemoteMic({ getSession: () => session, showToast: () => {} });
  const starting = mic.toggle();
  mic.stop();
  await browser.settle();
  await starting;
  assert.equal(mic.on, false);
  assert.equal(mic.state, 'idle');
  assert.equal(browser.liveTracks(), 0);
});

test('a second tap while starting cancels, and no stream is left running', async () => {
  const browser = fakeBrowser();
  const session = fakeSession();
  const mic = createRemoteMic({ getSession: () => session, showToast: () => {} });
  const first = mic.toggle();
  const second = mic.toggle();
  await browser.settle();
  await Promise.all([first, second]);
  assert.equal(mic.on, false);
  assert.equal(browser.liveTracks(), 0);
  // Turning it on and off again leaves nothing behind either.
  const third = mic.toggle();
  await browser.settle();
  await third;
  assert.equal(mic.on, true);
  mic.stop();
  assert.equal(browser.liveTracks(), 0);
});

test('the microphone never sends to a session that replaced the one it started on', async () => {
  const browser = fakeBrowser();
  const first = fakeSession();
  const second = fakeSession();
  let current = first;
  const mic = createRemoteMic({ getSession: () => current, showToast: () => {} });
  const starting = mic.toggle();
  await browser.settle();
  await starting;
  assert.equal(mic.on, true);
  const node = browser.nodes.at(-1);
  node.port.onmessage({ data: new Int16Array(240).buffer });
  assert.equal(first.sent.length, 1);
  current = second; // a reconnect
  node.port.onmessage({ data: new Int16Array(240).buffer });
  node.port.onmessage({ data: new Int16Array(240).buffer });
  assert.equal(second.sent.length, 0);
  assert.equal(mic.on, false);
  assert.equal(browser.liveTracks(), 0);
});

test('a session swapped while the microphone is starting stops the start', async () => {
  const browser = fakeBrowser();
  const first = fakeSession();
  let current = first;
  const mic = createRemoteMic({ getSession: () => current, showToast: () => {} });
  const starting = mic.toggle();
  current = fakeSession();
  await browser.settle();
  await starting;
  assert.equal(mic.on, false);
  assert.equal(mic.state, 'idle');
  assert.equal(browser.liveTracks(), 0);
});

// The picture pauses while nobody looks at it, and the connection stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { openViewer, pointer, startMac } from '../helpers/fake-mac.mjs';

const note = `document.getElementById('sleepNote')`;
const paused = `!${note}.hidden && !${note}.classList.contains('quiet')`;
// Time and the page's place in front are the test's to set.
const control = `
  { const real = Date.now.bind(Date); window.ahead = 0; Date.now = () => real() + window.ahead; }
  window.secondMs = 20;
  window.show = (visible) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !visible });
    document.dispatchEvent(new Event('visibilitychange'));
  };`;
// The sound is on: the last minute of the wait it has to be silent.
const idleFor = (minutes) => `(async () => {
  window.ahead += ${minutes - 1} * 60000 + 1000;
  await new Promise((resolve) => setTimeout(resolve, 5200));
  window.ahead += 60000;
})()`;
const sleepWords = `window.words.splice(0).filter((w) => w.startsWith('video-') && w !== 'video-ready').join(' ')`;

async function withViewer(status, run) {
  const { server, url } = await startMac('macos', status);
  let cdp;
  try {
    cdp = await startChrome();
    await openViewer(cdp, url, control);
    await cdp.evaluate('window.firstPeer = window.peer; window.words.length = 0');
    const key = async (name, code) => {
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: name, code });
    };
    await run(cdp, pointer(cdp), key);
    assert.equal(await cdp.evaluate(`window.peer === window.firstPeer && window.peer.connectionState`), 'connected');
  } finally {
    await cdp?.close();
    server.close();
  }
}

test('the picture pauses and comes back', { timeout: 90000 }, async (t) => {
  await withViewer({ pictureSleep: true }, async (cdp, mouse, key) => {
    const stage = `document.getElementById('stage')`;
    const stopped = async () => {
      await cdp.wait('window.asleep');
      const before = await cdp.evaluate('window.drawn');
      await delay(200);
      assert.equal(await cdp.evaluate('window.drawn'), before);
    };

    await t.test('a short look at another tab changes nothing', async () => {
      await cdp.evaluate('window.secondMs = 1000; window.show(false)');
      await delay(200);
      await cdp.evaluate('window.show(true)');
      assert.equal(await cdp.evaluate(sleepWords), 'video-sleep:15 video-wake');
      assert.equal(await cdp.evaluate(`${note}.hidden`), true);
      await cdp.evaluate('window.secondMs = 20');
    });

    await t.test('in the background it pauses, and is back with the page', async () => {
      await cdp.evaluate('window.show(false)');
      await stopped();
      await cdp.evaluate('window.ahead += 16000; window.wakeMs = 1500; window.show(true)');
      assert.equal(await cdp.evaluate(sleepWords), 'video-sleep:15 video-wake');
      // Nothing to read yet, but a click would hit what isn't on show.
      assert.deepEqual(await cdp.evaluate(`[${note}.hidden, ${note}.className]`), [false, 'quiet']);
      await mouse.click(stage);
      await cdp.wait(paused);
      assert.match(await cdp.evaluate(`${note}.innerText`), /Getting the picture back/);
      await cdp.wait(`${note}.hidden`);
      assert.equal(await cdp.evaluate('window.asleep'), false);
      assert.deepEqual(await cdp.evaluate('window.clicks'), []);
      await cdp.evaluate('window.wakeMs = 300');
    });

    await t.test('without input it pauses, and says so', async () => {
      await mouse.click(stage);
      await cdp.wait('window.clicks.splice(0).length === 2');
      await cdp.evaluate(idleFor(9));
      await delay(5200);
      assert.equal(await cdp.evaluate(sleepWords), '');
      await cdp.evaluate('window.ahead += 60000');
      await cdp.wait(paused);
      await stopped();
      assert.match(await cdp.evaluate(`${note}.innerText`), /still connected[^]*Move the mouse[^]*at \d/);
    });

    await t.test('a mouse that lies still does not wake it, a click does and stays here', async () => {
      const middle = { type: 'mouseMoved', x: 640, y: 400, button: 'none' };
      await cdp.send('Input.dispatchMouseEvent', middle);
      await delay(150);
      assert.equal(await cdp.evaluate('window.asleep'), true);
      await mouse.click(note);
      await cdp.wait(`${note}.hidden`);
      assert.equal(await cdp.evaluate(sleepWords), 'video-sleep video-wake');
      assert.deepEqual(await cdp.evaluate('window.clicks'), []);
      await mouse.click(stage);
      await cdp.wait('window.clicks.splice(0).length === 2');
    });

    await t.test('so does a key', async () => {
      await cdp.evaluate(idleFor(10));
      await cdp.wait(paused);
      await key('a', 'KeyA');
      await cdp.wait(`${note}.hidden`);
      assert.deepEqual(await cdp.evaluate('window.keys'), []);
      await key('b', 'KeyB');
      await cdp.wait('window.keys.length === 2');
      assert.equal(await cdp.evaluate('window.keys.splice(0).join(" ")'), '+KeyB -KeyB');
    });

    await t.test('the time is a setting', async () => {
      await mouse.click(`document.getElementById('qualityButton')`);
      const choice = (text) => `[...document.querySelectorAll('#panel .segmented button')].find((b) => b.innerText === '${text}')`;
      assert.equal(await cdp.wait(`${choice('10 min')}?.getAttribute('aria-pressed')`), 'true');
      await mouse.click(choice('30 min'));
      await key('Escape', 'Escape');
      await cdp.wait(`!document.getElementById('panel').open`);
      await cdp.evaluate('window.words.length = 0');
      await cdp.evaluate(idleFor(11));
      await delay(5200);
      assert.equal(await cdp.evaluate(sleepWords), '');
      await cdp.evaluate(idleFor(20));
      await cdp.wait(paused);
    });
  });
});

test('a Mac that does not know it is not asked', { timeout: 30000 }, async () => {
  await withViewer({}, async (cdp) => {
    await cdp.evaluate('window.show(false)');
    await delay(100);
    await cdp.evaluate('window.show(true); window.ahead += 40 * 60000');
    await delay(5500);
    assert.equal(await cdp.evaluate(sleepWords), '');
    assert.equal(await cdp.evaluate(`${note}.hidden`), true);
  });
});

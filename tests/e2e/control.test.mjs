// Several devices on one Mac: who watches, asking for control, handing it over.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { openViewer, pointer, startMac } from '../helpers/fake-mac.mjs';

const note = `document.getElementById('controlNote')`;
const forget = 'window.words.length = 0';
const sent = `window.words.filter((w) => w.startsWith('control-')).join(' ')`;
const toast = `document.getElementById('transferToastText').textContent`;
const button = (text) => `[...${note}.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(text)})`;
const says = (state) => `window.channel.send('control:' + ${JSON.stringify(typeof state === 'string' ? state : JSON.stringify(state))})`;
const seen = (id) => `document.getElementById('${id}').getBoundingClientRect().width > 0`;

for (const touch of [false, true]) {
  test(`one of several devices, ${touch ? 'a phone' : 'a computer'}`, { timeout: 90_000 }, async (t) => {
    const { server, url } = await startMac('macos', { micReady: true });
    let cdp;
    try {
      cdp = await startChrome();
      const shot = async (name) => {
        if (!process.env.WEB_E2E_SHOTS) return;
        await delay(400);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(`${process.env.WEB_E2E_SHOTS}/control-${touch ? 'phone' : 'computer'}-${name}.png`, Buffer.from(data, 'base64'));
      };
      if (touch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await openViewer(cdp, url);
      if (touch) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await cdp.evaluate('location.reload()');
        await delay(500);
        await cdp.wait(`window.peer?.connectionState === 'connected' && document.getElementById('connection').hidden`);
        await cdp.evaluate(`document.querySelector('#gestureCard button')?.click()`);
      }
      const mouse = pointer(cdp);
      const type = async (key) => {
        for (const kind of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type: kind, key, code: 'Key' + key.toUpperCase() });
      };
      // The words are on their way for a moment.
      const heard = async (expected) => {
        await cdp.wait(`${sent}.length >= ${expected.length}`);
        assert.equal(await cdp.evaluate(sent), expected);
        await cdp.evaluate(forget);
      };
      const click = async (text) => { await cdp.wait(`Boolean(${button(text)})`); await mouse.click(button(text)); };

      await t.test('alone, nothing is different', async () => {
        await cdp.wait(`window.words.includes('control-hello')`);
        await cdp.evaluate(says({ operates: true, others: [] }));
        await delay(100);
        assert.equal(await cdp.evaluate(`${note}.hidden && !document.body.classList.contains('watching') && document.getElementById('giveControlButton').hidden`), true);
        await cdp.evaluate(forget);
      });

      await t.test('watching: nothing goes to the Mac, and it says who operates', async () => {
        await cdp.evaluate(says({ operates: false, by: 'iPhone' }));
        await cdp.wait(`!${note}.hidden`);
        assert.match(await cdp.evaluate(`${note}.innerText`), /iPhone is operating\. You're watching\.\s+Ask for control/);
        await cdp.evaluate('window.keys.length = window.clicks.length = 0');
        if (!touch) {
          await mouse.click(`document.getElementById('stage')`);
          await type('a');
          await delay(150);
          assert.deepEqual(await cdp.evaluate('[window.keys, window.clicks]'), [[], []]);
          assert.equal(await cdp.evaluate(`${note}.classList.contains('nudged')`), true);
        }
        assert.equal(await cdp.evaluate(seen('uploadButton')), false);
        if (touch) assert.equal(await cdp.evaluate(`${seen('dockKeyboard')} || ${seen('mouseDock')}`), false);
        await shot('watching');
        if (touch) await cdp.evaluate(`document.getElementById('moreButton').click()`);
        else await mouse.click(`document.getElementById('moreButton')`);
        await delay(200);
        await shot('watching-more');
        assert.equal(await cdp.evaluate(`[...document.querySelectorAll('#moreMenu .moreGroup')].some((g) => g.getBoundingClientRect().height > 0 && !g.querySelector('button') )`), false);
        await cdp.evaluate(`document.getElementById('moreButton').click()`);
      });

      await t.test('asking, taking it back, and a no', async () => {
        await click('Ask for control');
        await cdp.evaluate(says({ operates: false, by: 'iPhone', asking: { name: 'Me', ms: 10_000 } }));
        await cdp.wait(`${note}.innerText.includes('Waiting for an answer')`);
        assert.match(await cdp.evaluate(`${note}.innerText`), /\b(9|10) s/);
        await shot('asked');
        await click('Cancel');
        await cdp.evaluate(says({ operates: false, by: 'iPhone' }));
        await cdp.wait(`Boolean(${button('Ask for control')})`);
        await cdp.evaluate(says('declined'));
        await cdp.wait(`${toast} === 'The other device declined.'`);
        await heard('control-ask control-cancel');
      });

      await t.test('handed over: everything works again', async () => {
        await cdp.evaluate(says({ operates: true, others: [{ id: 'one', name: 'iPhone' }] }));
        await cdp.wait(`${note}.hidden`);
        assert.equal(await cdp.evaluate(toast), "You're operating the Mac now.");
        if (!touch) {
          await mouse.click(`document.getElementById('stage')`);
          await type('a');
          await cdp.wait(`window.keys.length === 2 && window.clicks.length === 2`);
        }
      });

      await t.test('somebody asks: no, or yes', async () => {
        await cdp.evaluate(forget);
        await cdp.evaluate(says({ operates: true, others: [{ id: 'one', name: 'iPhone' }], asking: { name: 'iPhone', ms: 10_000 } }));
        await cdp.wait(`${note}.innerText.includes('iPhone wants to operate')`);
        await shot('wanted');
        await click('Decline');
        await click('Hand over');
        await heard('control-no control-yes');
      });

      await t.test('handing over unasked', async () => {
        const give = `document.getElementById('giveControlButton')`;
        await cdp.evaluate(says({ operates: true, others: [{ id: 'one', name: 'iPhone' }] }));
        await cdp.wait(`!${give}.hidden && ${give}.innerText !== undefined && ${give}.textContent.includes('Hand control to iPhone')`);
        await cdp.evaluate(`document.getElementById('moreButton').click()`);
        await delay(200);
        await shot('give');
        await cdp.evaluate(`${give}.click()`);
        await heard('control-give:one');
        await cdp.evaluate(says({ operates: true, others: [{ id: 'one', name: 'iPhone' }, { id: 'two', name: '' }] }));
        await cdp.wait(`${toast} === 'Another device is watching now.'`);
        await cdp.evaluate(`${give}.click()`);
        await cdp.wait(`${note}.innerText.includes('which device')`);
        await shot('choose');
        await click('Another device');
        await heard('control-give:two');
      });

      await t.test('one too many: it says why, and stays away', async () => {
        await cdp.evaluate(says('full'));
        await cdp.wait(`!document.getElementById('connection').hidden && document.getElementById('connectionTitle').textContent.startsWith('Another device connected.')`);
        await delay(300);
        assert.equal(await cdp.evaluate(`document.getElementById('reconnect').hidden || !document.body.classList.contains('watching')`), true);
        assert.equal(await cdp.evaluate(`${note}.getBoundingClientRect().width`), 0);
      });
    } finally {
      await cdp?.close();
      server.close();
    }
  });
}

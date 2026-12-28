// The More menu on a computer: the Mac's apps, the microphone and shortcuts,
// used with a real mouse and keyboard over real data channels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { openViewer, pointer, startMac } from '../helpers/fake-mac.mjs';

const byId = (id) => `document.getElementById('${id}')`;
const item = (text) => `[...document.querySelectorAll('#moreMenu button')].find((b) => b.innerText.includes('${text}'))`;
const isOpen = '!document.getElementById("moreMenu").hidden';
const takeKeys = 'window.keys.splice(0).join(" ")';

test('More on a computer', { timeout: 45000 }, async (t) => {
  const { server, posts, url } = await startMac('macos');
  let cdp;
  try {
    cdp = await startChrome();
    await openViewer(cdp, url);
    const mouse = pointer(cdp);
    const key = async (name, code) => {
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: name, code });
    };

    await t.test('a shortcut presses its keys on the Mac, and typing goes on there', async () => {
      await mouse.click(byId('moreButton'));
      assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('#moreMenu button')].map((b) => b.querySelector('.btnLabel').innerText)`),
        ['Apps', 'Microphone', 'Mission Control', 'Switch apps', 'Desktop on the left', 'Desktop on the right', 'Spotlight', 'Edit shortcuts…']);
      await mouse.click(item('Spotlight'));
      await cdp.wait('window.keys.length === 4');
      assert.equal(await cdp.evaluate(takeKeys), '+MetaLeft +Space -Space -MetaLeft');
      await cdp.wait(`!(${isOpen}) && document.activeElement.id === 'stage'`);
      await key('a', 'KeyA');
      await cdp.wait('window.keys.length === 2');
      assert.equal(await cdp.evaluate(takeKeys), '+KeyA -KeyA');
    });

    await t.test('the app switcher stays open while the mouse button is down', async () => {
      await mouse.click(byId('moreButton'));
      const point = await mouse.press(item('Switch apps'));
      await cdp.wait('window.keys.length === 2');
      assert.equal(await cdp.evaluate(takeKeys), '+MetaLeft +Tab');
      await mouse.move({ x: point.x + 75, y: point.y });
      await cdp.wait('window.keys.length === 4');
      assert.equal(await cdp.evaluate(takeKeys), '+ArrowRight -ArrowRight +ArrowRight -ArrowRight');
      await mouse.release({ x: point.x + 75, y: point.y });
      await cdp.wait('window.keys.length === 2');
      assert.equal(await cdp.evaluate(takeKeys), '-Tab -MetaLeft');
    });

    await t.test('the keyboard works the menu, and Escape closes only the menu', async () => {
      await mouse.click(byId('moreButton'));
      await key('ArrowUp', 'ArrowUp');
      assert.match(await cdp.evaluate('document.activeElement.innerText'), /Edit shortcuts/);
      await key('Escape', 'Escape');
      await cdp.wait(`!(${isOpen}) && document.activeElement.id === 'stage'`);
      assert.equal(await cdp.evaluate(`${byId('toolbar')}.classList.contains('collapsed')`), false);
      assert.equal(await cdp.evaluate(takeKeys), '');
    });

    await t.test('windows keep their size: one on this screen only comes forward', async () => {
      const row = (title) => `[...document.querySelectorAll('.winRow')].find((b) => b.innerText.includes('${title}'))`;
      for (const title of ['Here', 'Elsewhere', 'In the Dock']) {
        await mouse.click(byId('moreButton'));
        await mouse.click(byId('appsButton'));
        await cdp.wait(`document.activeElement.className === 'appSearch' && Boolean(${row(title)})`);
        await mouse.click(row(title));
        await cdp.wait(`!${byId('panel')}.open`);
      }
      const place = { pid: 7, display: 'display-1', fill: false, fontSteps: 0 };
      assert.deepEqual(posts.splice(0), [
        ['/api/windows/focus', { pid: 7, window: 1 }],
        ['/api/windows/move', { ...place, window: 2 }],
        ['/api/windows/focus', { pid: 7, window: 3 }],
      ]);
    });

    await t.test('the shortcuts are changed in Settings, without what only a phone has', async () => {
      await mouse.click(byId('moreButton'));
      await mouse.click(item('Edit shortcuts'));
      await cdp.wait(`document.querySelectorAll('.appSettings h3').length === 4`);
      assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('.appSettings h3')].map((h) => h.innerText)`),
        ['Shortcuts', 'Mac screen and windows', "When you're away from the Mac", 'Clipboard and background']);
      assert.equal(await cdp.evaluate(`document.querySelectorAll('.appSettings .menuSelect').length`), 0);
      await mouse.click(`document.querySelector('.shortcutHead .appAction')`);
      await mouse.click(`document.querySelectorAll('.shortcutMods button')[4]`);
      await cdp.evaluate(`(() => { const s = document.querySelector('.shortcutPick select'); s.value = 'KeyW'; s.onchange(); })()`);
      await mouse.click(`document.querySelector('.shortcutActions .primary')`);
      await cdp.wait(`document.querySelectorAll('.shortcutRow').length === 6`);
      await key('Escape', 'Escape');
      await cdp.wait(`!${byId('panel')}.open`);
      await mouse.click(byId('moreButton'));
      await mouse.click(item('⌘W'));
      await cdp.wait('window.keys.length === 4');
      assert.equal(await cdp.evaluate(takeKeys), '+MetaLeft +KeyW -KeyW -MetaLeft');
    });

    await t.test('the switches for being away go to the Mac, and say what is missing', async () => {
      await mouse.click(byId('moreButton'));
      await mouse.click(item('Edit shortcuts'));
      const row = (label) => `[...document.querySelectorAll('.appOption')].find((o) => o.innerText.includes('${label}'))`;
      const notes = `[...document.querySelectorAll('.appOptionHint.notice')].map((p) => p.innerText.slice(0, 40))`;
      const lock = `${row('Lock when remote use ends')}?.querySelector('input')`;
      await cdp.wait(`Boolean(${lock})`);
      assert.deepEqual(await cdp.evaluate(notes), []);
      for (const [label, key] of [['Stay awake while plugged in', 'stayAwake'], ['Mute the Mac during remote use', 'mute'], ['Lock when remote use ends', 'lockAfter']]) {
        const box = `${row(label)}?.querySelector('input')`;
        await cdp.evaluate(`${box}.scrollIntoView({ block: 'center' })`);
        await mouse.click(box);
        await cdp.wait(`${box}?.checked === true && !document.querySelector('.busy')`);
        assert.deepEqual(posts.splice(0), [['/api/away', { [key]: true }]]);
      }
      // Nothing can unlock this Mac yet: that shows without a tap.
      await cdp.wait(`${notes}.length === 1`);
      assert.deepEqual(await cdp.evaluate(notes), ['The Mac locks when you disconnect. No de']);
      await mouse.click(lock);
      await cdp.wait(`${notes}.length === 0`);
      assert.deepEqual(posts.splice(0), [['/api/away', { lockAfter: false }]]);
    });
  } finally {
    await cdp?.close();
    server.close();
  }
});

test('no More for a host that is not a Mac', { timeout: 30000 }, async () => {
  const { server, url } = await startMac('linux');
  let cdp;
  try {
    cdp = await startChrome();
    await openViewer(cdp, url);
    await delay(200);
    assert.equal(await cdp.evaluate(`document.getElementById('moreWrap').getClientRects().length`), 0);
  } finally {
    await cdp?.close();
    server.close();
  }
});

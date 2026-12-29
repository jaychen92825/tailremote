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
        ['Apps', 'Microphone', 'Mission Control', 'Switch apps', 'Desktop on the left', 'Desktop on the right', 'Spotlight', 'Edit shortcuts…', 'Arrange buttons']);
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
      assert.match(await cdp.evaluate('document.activeElement.innerText'), /Arrange buttons/);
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

test('the toolbar on a computer can be arranged', { timeout: 45000 }, async (t) => {
  const { server, url } = await startMac('macos');
  let cdp;
  try {
    cdp = await startChrome();
    await openViewer(cdp, url);
    const mouse = pointer(cdp);
    const key = async (name, code) => {
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: name, code });
    };
    const shortcut = (n) => `document.querySelector('[data-shortcut="dockKey-${n}"]')`;
    // The buttons that show, by id: in the toolbar without its two ends, and in More.
    const ids = (selector) => cdp.evaluate(`[...document.querySelectorAll('${selector}')].filter((b) => b.offsetWidth).map((b) => b.id || b.dataset.shortcut)
      .filter((id) => id && !/^(pinBarButton|display|more|arrangeDone|disconnect|full)/.test(id)).join(' ')`);
    const bar = () => ids('#toolbar > *');
    const more = () => ids('#moreMenu button');
    const arrange = async () => {
      await mouse.click(byId('moreButton'));
      await mouse.click(item('Arrange buttons'));
      await cdp.wait(`${byId('toolbar')}.classList.contains('arranging')`);
    };
    const place = (expression, dx = 0) => cdp.evaluate(`(() => { const b = ${expression}.getBoundingClientRect(); return { x: b.x + b.width / 2 + ${dx} * b.width, y: b.y + b.height / 2 }; })()`);
    const drag = async (from, to) => {
      const start = await mouse.press(from);
      for (const part of [0.2, 0.6, 1]) await mouse.move({ x: start.x + (to.x - start.x) * part, y: start.y + (to.y - start.y) * part });
    };
    const quiet = async () => assert.deepEqual(await cdp.evaluate('[window.keys.splice(0), window.clicks.splice(0)]'), [[], []]);
    const STANDARD = 'qualityButton sound uploadButton pipButton';

    await t.test('a shortcut dragged into the toolbar works there', async () => {
      assert.equal(await bar(), STANDARD);
      await arrange();
      const to = await place(byId('sound'), 0.4);
      await drag(shortcut(5), to);
      assert.equal(await bar(), 'qualityButton sound dockKey-5 uploadButton pipButton');
      await mouse.release(to);
      assert.equal(await cdp.evaluate(`document.querySelectorAll('.toolbarGhost, .landing').length`), 0);
      await quiet();
      await mouse.click(byId('arrangeDone'));
      await cdp.wait(`!(${isOpen}) && document.activeElement.id === 'stage'`);
      assert.equal(await cdp.evaluate(`${shortcut(5)}.title`), 'Spotlight (⌘␣)');
      await mouse.click(shortcut(5));
      await cdp.wait('window.keys.length === 4');
      assert.equal(await cdp.evaluate(takeKeys), '+MetaLeft +Space -Space -MetaLeft');
      assert.equal(await cdp.evaluate('document.activeElement.id'), 'stage');
    });

    await t.test('a button dragged out of it goes into More, and works there', async () => {
      await arrange();
      await drag(byId('sound'), { x: 300, y: 500 });
      await mouse.release({ x: 300, y: 500 });
      assert.equal(await bar(), 'qualityButton dockKey-5 uploadButton pipButton');
      assert.equal(await more(), 'appsButton micButton sound dockKey-1 dockKey-2 dockKey-3 dockKey-4');
      await quiet();
      await mouse.click(byId('arrangeDone'));
      await mouse.click(byId('moreButton'));
      const before = await cdp.evaluate(`${byId('sound')}.getAttribute('aria-pressed')`);
      await mouse.click(byId('sound'));
      await cdp.wait(`${byId('sound')}.getAttribute('aria-pressed') !== '${before}' && !(${isOpen})`);
    });

    await t.test('Escape puts a dragged button back, then ends arranging', async () => {
      await arrange();
      const to = await place(byId('uploadButton'));
      await drag(shortcut(1), to);
      assert.match(await bar(), /dockKey-1/);
      await key('Escape', 'Escape');
      assert.equal(await bar(), 'qualityButton dockKey-5 uploadButton pipButton');
      await mouse.release(to);
      assert.equal(await bar(), 'qualityButton dockKey-5 uploadButton pipButton');
      await key('Escape', 'Escape');
      await cdp.wait(`!(${isOpen}) && !${byId('toolbar')}.classList.contains('arranging')`);
      await quiet();
    });

    await t.test('without dragging: a click moves it across, the arrow keys along', async () => {
      await arrange();
      await mouse.click(shortcut(2));
      await mouse.click(byId('appsButton'));
      assert.equal(await bar(), 'qualityButton dockKey-5 uploadButton pipButton dockKey-2 appsButton');
      await cdp.evaluate(`${byId('appsButton')}.focus()`);
      for (let i = 0; i < 4; i++) await key('ArrowLeft', 'ArrowLeft');
      assert.equal(await cdp.evaluate('document.activeElement.id'), 'appsButton');
      assert.match(await bar(), /^qualityButton appsButton /);
      await quiet();
      await mouse.click(byId('arrangeDone'));
      await mouse.click(byId('appsButton'));
      await cdp.wait(`${byId('panel')}.open && ${byId('appsButton')}.getAttribute('aria-expanded') === 'true'`);
      await mouse.click(byId('appsButton'));
      await cdp.wait(`!${byId('panel')}.open`);
    });

    await t.test('it is the same after a reload', async () => {
      const before = await bar();
      await cdp.send('Page.reload');
      await cdp.wait(`window.peer?.connectionState === 'connected' && document.getElementById('connection').hidden && Boolean(${shortcut(5)})`);
      assert.equal(await bar(), before);
    });

    await t.test('in a narrow window words go first, then buttons, until there is room', async () => {
      const before = await bar();
      const size = (width) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
      const fits = `(() => { const r = ${byId('toolbar')}.getBoundingClientRect(); const all = [...document.querySelectorAll('#toolbar > *')].filter((b) => b.offsetWidth);
        return r.left >= 0 && r.right <= innerWidth && all.at(-1).getBoundingClientRect().right <= r.right; })()`;
      await size(740);
      await cdp.wait(`${byId('toolbar')}.classList.contains('tight')`);
      assert.equal(await bar(), before);
      assert.equal(await cdp.evaluate(fits), true);
      await size(400);
      await cdp.wait(`${byId('moreMenu')}.querySelector('#uploadButton, #pipButton')`);
      assert.equal(await cdp.evaluate(fits), true);
      await size(1280);
      await cdp.wait(`!${byId('toolbar')}.classList.contains('tight')`);
      assert.equal(await bar(), before);
    });

    await t.test('a shortcut removed in Settings leaves the toolbar', async () => {
      await mouse.click(byId('moreButton'));
      await mouse.click(item('Edit shortcuts'));
      await cdp.wait(`document.querySelectorAll('.shortcutRow').length === 5`);
      await mouse.click(`document.querySelector('.shortcutRow [aria-label="Remove Spotlight"]')`);
      await cdp.wait(`document.querySelectorAll('.shortcutRow').length === 4 && !${shortcut(5)}`);
      assert.match(await bar(), /dockKey-2/);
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

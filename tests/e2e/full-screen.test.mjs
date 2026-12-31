// Full screen on a computer, and what is on the page around the picture: notes,
// the bars after disconnecting, removing the virtual display, the way to the Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { openViewer, pointer, startMac } from '../helpers/fake-mac.mjs';

const byId = (id) => `document.getElementById('${id}')`;
const seen = (id) => `Boolean(${byId(id)}?.checkVisibility({ opacityProperty: true }))`;
const box = (id) => `(() => { const r = ${byId(id)}.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`;
const CONNECTED = `window.peer?.connectionState === 'connected' && ${byId('screen')}?.videoWidth > 0 && ${byId('connection')}.hidden`;

// Chrome's headless shell has no full screen: there the page is only told.
const FULL = `(() => {
  const ask = Element.prototype.requestFullscreen, leave = Document.prototype.exitFullscreen;
  let told = null;
  const tell = (el) => { told = el; Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => told }); document.dispatchEvent(new Event('fullscreenchange')); };
  Element.prototype.requestFullscreen = function () { return ask.call(this).catch(() => tell(this)); };
  Document.prototype.exitFullscreen = async function () { if (!told) return leave.call(this); tell(null); };
})();`;

async function start({ touch = false, width = 1280, height = 700, before = '' } = {}) {
  const mac = await startMac('macos', { virtualDisplays: true });
  const [physical] = mac.answers['/api/status'].displays;
  const virtual = { ...physical, id: 'virtual', name: 'Virtual', primary: false, isVirtual: true, width: 1280, height: 800, pixelWidth: 1280, pixelHeight: 800 };
  mac.answers['/api/status'].displays.push(virtual);
  const cdp = await startChrome();
  if (touch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const size = async (w, h) => cdp.send('Emulation.setDeviceMetricsOverride',
    { width: w, height: h, screenWidth: touch ? w : 1280, screenHeight: touch ? h : 800, deviceScaleFactor: 1, mobile: touch });
  await openViewer(cdp, mac.url + 'display/virtual', before);
  await size(width, height);
  await cdp.evaluate('localStorage.clear(); location.reload()');
  await delay(400);
  await cdp.wait(CONNECTED);
  mac.posts.length = 0;
  const shot = async (name) => {
    if (!process.env.WEB_E2E_SHOTS) return;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(process.env.WEB_E2E_SHOTS, `full-${name}.png`), Buffer.from(data, 'base64'));
  };
  const close = async () => { await cdp.close(); mac.server.closeAllConnections(); mac.server.close(); };
  const modes = () => mac.posts.filter(([p]) => p.endsWith('/mode')).map(([, m]) => `${m.width}x${m.height}`);
  const until = async (check, what) => {
    for (let i = 0; i < 60; i++) { if (check()) return; await delay(50); }
    assert.fail(what + ': ' + JSON.stringify(mac.posts));
  };
  return { ...mac, cdp, mouse: pointer(cdp), size, shot, close, modes, until };
}

test('full screen on a computer', { timeout: 45000 }, async (t) => {
  const v = await start({ before: FULL });
  const { cdp, mouse, modes, until } = v;
  try {
    await t.test('the picture has all of it, and the Mac takes its shape and gets its size back', async () => {
      assert.equal(await cdp.evaluate(`${byId('pinBarButton')}.getAttribute('aria-pressed')`), 'true');
      await mouse.click(byId('full'));
      await cdp.wait(`document.fullscreenElement?.id === 'viewer'`);
      // As on a screen with a notch: less high than the screen.
      await v.size(1280, 760);
      await until(() => modes().length === 1, 'fitted');
      assert.deepEqual(modes(), ['1280x760']);
      await cdp.evaluate(`document.activeElement.blur()`);
      await mouse.move({ x: 600, y: 500 });
      await cdp.wait(`${byId('toolbar')}.classList.contains('collapsed')`);
      await delay(400);
      assert.equal(await cdp.evaluate(`getComputedStyle(${byId('revealBar')}).opacity`), '0');
      await v.shot('on');
      await mouse.move({ x: 600, y: 40 });
      await cdp.wait(`Number(getComputedStyle(${byId('revealBar')}).opacity) > 0.3`);
      await cdp.evaluate('document.exitFullscreen()');
      await v.size(1280, 700);
      await until(() => modes().length === 2, 'put back');
      assert.deepEqual(modes(), ['1280x760', '1280x800']);
      await cdp.wait(`!${byId('toolbar')}.classList.contains('collapsed')`); // pinned, as before
    });

    await t.test('a size with the same shape stays', async () => {
      v.posts.length = 0;
      await mouse.click(byId('full'));
      await cdp.wait('Boolean(document.fullscreenElement)');
      await v.size(1280, 800);
      await delay(900);
      await cdp.evaluate('document.exitFullscreen()');
      await v.size(1280, 700);
      await delay(900);
      assert.deepEqual(modes(), []);
    });

    await t.test('refused by the browser: it says so, and offers to fill the window', async () => {
      await v.size(1000, 760);
      await cdp.evaluate(`Element.prototype.requestFullscreen = () => Promise.reject(new TypeError('not granted'))`);
      await mouse.click(byId('full'));
      await cdp.wait(seen('transferToast'));
      assert.match(await cdp.evaluate(`${byId('transferToastText')}.textContent`), /doesn't let a page go full screen/);
      await v.shot('refused');
      await mouse.click(byId('transferToastAction'));
      await until(() => modes().length === 1, 'filled');
      assert.deepEqual(modes(), ['1000x760']);
      await v.size(900, 700);
      await until(() => modes().length === 2, 'followed');
      assert.equal(modes()[1], '900x700');
      await cdp.evaluate('location.reload()');
      await delay(400);
      await cdp.wait(CONNECTED);
      await delay(800);
      assert.equal(modes().length, 2, 'kept over a reload');
    });

    await t.test('the button says what it is for, and More how the Mac is reached', async () => {
      assert.equal(await cdp.evaluate(`${byId('qualityButton')}.innerText.replace(/\\s+/g, ' ').trim()`), 'Stream Maxxing');
      await mouse.click(byId('moreButton'));
      await cdp.wait(`/^(Local network|Direct \\(P2P\\)) · \\d+ ms$/.test(document.querySelector('.moreLink').textContent)`);
      await v.shot('more');
      await mouse.click(byId('moreButton'));
    });

    await t.test('removing the virtual display takes two presses', async () => {
      await mouse.click(`document.querySelector('#toolbar .disp-more')`);
      const remove = `document.querySelector('.rowIconBtn.danger')`;
      await mouse.click(remove);
      await delay(200);
      assert.equal(await cdp.evaluate(`${remove}.textContent`), 'Tap again to remove');
      await v.shot('remove');
      assert.ok(!v.posts.some(([, what]) => what === 'DELETE'));
      await mouse.click(remove);
      await until(() => v.posts.some(([, what]) => what === 'DELETE'), 'removed');
    });
  } finally { await v.close(); }
});

test('the bar on a phone', { timeout: 45000 }, async (t) => {
  const v = await start({ touch: true, width: 390, height: 844 });
  const { cdp } = v;
  const card = `Boolean(${byId('gestureCard')})`;
  try {
    await t.test('each input mode explains its gestures once', async () => {
      await cdp.wait(card);
      await v.shot('gestures-mouse');
      await cdp.evaluate(`document.querySelector('.gestureDone').click()`);
      await cdp.evaluate(`${byId('mouseButton')}.click()`);
      await cdp.wait(card);
      await cdp.evaluate(`document.querySelector('.gestureDone').click()`);
      for (let i = 0; i < 2; i++) await cdp.evaluate(`${byId('mouseButton')}.click()`);
      assert.equal(await cdp.evaluate(card), false);
    });

    for (const mode of ['touchscreen', 'mouse']) {
      await t.test(`a note stays clear of the bar (${mode})`, async () => {
        await cdp.evaluate(`${byId('dockArrange')}.click()`);
        await cdp.wait(seen('transferToast'));
        await delay(300);
        await v.shot('note-' + mode);
        const note = await cdp.evaluate(box('transferToast'));
        const bar = await cdp.evaluate(box('dockBar'));
        assert.ok(note.bottom <= bar.top && note.left >= 0 && note.right <= 390, JSON.stringify({ note, bar }));
        await cdp.evaluate(`${byId('dockArrangeDone')}.click(); ${byId('transferToastDismiss')}.click(); ${byId('mouseButton')}.click()`);
        await delay(300);
      });
    }

    await t.test('the question before removing the display fits its button', async () => {
      await cdp.evaluate(`${byId('displayButton')}.click()`);
      const remove = `document.querySelector('.rowIconBtn.danger')`;
      await cdp.wait(`Boolean(${remove})`);
      await cdp.evaluate(`${remove}.click()`);
      assert.ok(await cdp.evaluate(`${remove}.scrollWidth <= ${remove}.clientWidth && ${remove}.clientWidth > 80`));
      await v.shot('phone-remove');
      await cdp.evaluate(`${byId('displayButton')}.click()`);
      await delay(300);
    });

    await t.test('after disconnecting only the way back is left', async () => {
      await cdp.evaluate(`${byId('moreButton')}.click()`);
      await delay(1200);
      await v.shot('phone-more');
      await cdp.evaluate(`${byId('disconnectButton')}.click()`);
      await cdp.wait(seen('reconnect'));
      await v.shot('left');
      for (const id of ['dockBar', 'mouseDock', 'dockKeyboard', 'dockApps', 'toolbar', 'moreMenu']) assert.equal(await cdp.evaluate(seen(id)), false, id);
      await cdp.evaluate(`${byId('reconnect')}.click()`);
      await cdp.wait(`${CONNECTED} && ${seen('dockBar')}`);
    });
  } finally { await v.close(); }
});

// Two Macs from one browser: side by side in two tabs, and one after the other.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { inViewer, openRelayViewer, picture, startRelayMac } from '../helpers/relay-mac.mjs';

const named = inViewer(`fetch('/api/status').then((r) => r.json()).then((s) => s.name)`);
const connects = `document.getElementById('primary').textContent === 'Connect'`;

test('two Macs from one browser', { timeout: 120_000 }, async (t) => {
  const mac = await startRelayMac();
  let cdp;
  try {
    cdp = await startChrome();
    const shot = async (tab, name) => {
      if (!process.env.WEB_E2E_SHOTS) return;
      const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(`${process.env.WEB_E2E_SHOTS}/${name}.png`, Buffer.from(data, 'base64'));
    };

    await t.test('with one Mac there is none to switch to', async () => {
      await openRelayViewer(cdp, mac, mac.installAs('Studio'));
      assert.equal(await cdp.evaluate(inViewer(`document.getElementById('switchMacButton').hidden`)), true);
    });

    await t.test('each tab is served by its own Mac, and neither stops the other', async () => {
      const other = await cdp.newTab();
      await other.send('Page.enable');
      await other.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 760, deviceScaleFactor: 1, mobile: false });
      await other.send('Page.navigate', { url: mac.url });
      await other.wait(`document.readyState === 'complete' && document.getElementById('title').textContent !== ''`);
      await other.evaluate(mac.installAs('Laptop'));
      await other.evaluate(`location.hash = ''; window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: document.getElementById('viewer').contentWindow, data: { type: 'tr-disconnect' } }))`);
      const row = `[...document.querySelectorAll('#home button')].find((b) => b.textContent.includes('Laptop'))`;
      await other.wait(`Boolean(${row})`);
      await other.evaluate(`${row}.click()`);
      await other.wait(picture, 20_000);
      await delay(500);
      assert.equal(await other.evaluate(named), 'Laptop');
      assert.equal(await cdp.evaluate(named), 'Studio');
      // Both show a display called display-1; that one isn't taken over.
      assert.equal(await cdp.evaluate(picture), true);
      assert.equal(await other.evaluate(picture), true);
      // The page of the frame loaded anew still belongs to its own tab.
      await cdp.evaluate(inViewer('location.reload()'));
      await delay(300);
      await cdp.wait(picture, 20_000);
      assert.equal(await cdp.evaluate(named), 'Studio');
      assert.equal(await cdp.evaluate(`window.macs.Studio.requests.some((r) => r.includes('tr=') || r.includes('mac='))`), false);
    });

    await t.test('switching gives the first its screen back and shows the second', async () => {
      await cdp.evaluate(`document.getElementById('viewer').contentWindow.postMessage({ type: 'tr-leave' }, location.origin)`);
      await cdp.wait(`Boolean([...document.querySelectorAll('#home button')].length) && !document.getElementById('viewer').classList.contains('shown')`);
      await cdp.evaluate(mac.installAs('Office'));
      const row = `[...document.querySelectorAll('#home button')].find((b) => b.textContent.includes('Studio'))`;
      await cdp.wait(`Boolean(${row}) || ${connects}`);
      await cdp.evaluate(`(${row} || document.getElementById('primary')).click()`);
      await cdp.wait(picture, 20_000);
      assert.equal(await cdp.evaluate(named), 'Studio');
      await cdp.evaluate(`window.macs.Studio.requests.length = 0`);
      await cdp.evaluate(inViewer(`document.getElementById('moreButton').click()`));
      await cdp.wait(inViewer(`document.getElementById('switchMacButton').getBoundingClientRect().width > 0`));
      await shot(cdp, 'switch-more');
      await cdp.evaluate(inViewer(`document.getElementById('switchMacButton').click()`));
      const go = `[...document.querySelectorAll('#sheet button')].find((b) => b.textContent.includes('Office'))`;
      await cdp.wait(`document.getElementById('sheet').open && Boolean(${go})`);
      assert.equal(await cdp.evaluate(`document.getElementById('sheetBody').textContent.includes('Switch to Studio')`), false);
      await shot(cdp, 'switch-sheet');
      await cdp.evaluate(`${go}.click()`);
      await cdp.wait(`window.macs.Office.pictures.length > 0`, 20_000);
      await cdp.wait(picture, 20_000);
      assert.equal(await cdp.evaluate(named), 'Office');
      assert.ok(await cdp.evaluate(`window.macs.Studio.requests.some((r) => /^POST \\/api\\/sessions\\/[^/]+\\/disconnect$/.test(r))`));
    });
  } finally {
    await cdp?.close();
    await mac.close();
  }
});

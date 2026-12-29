// The viewer while the Mac waits at its login window (LoginWindowHost.swift),
// and once somebody has logged in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startChrome } from '../helpers/chrome.mjs';
import { openViewer, startMac } from '../helpers/fake-mac.mjs';

const note = `document.body.innerText.includes('at its login window')`;
const apps = `!document.getElementById('dockApps').hidden`;

test('at the login window', { timeout: 45000 }, async (t) => {
  const { server, answers, url } = await startMac('macos', { loginWindow: true });
  let cdp;
  try {
    cdp = await startChrome();
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await openViewer(cdp, url);

    await t.test('it says what happens after the password, and offers no apps', async () => {
      await cdp.wait(note);
      assert.equal(await cdp.evaluate(apps), false);
    });

    await t.test('after the login everything is there again, without a reload', async () => {
      await cdp.evaluate(`window.samePage = true`);
      answers['/api/status'].loginWindow = undefined;
      await cdp.evaluate(`window.peer.close()`);
      await cdp.wait(apps, 20_000);
      assert.equal(await cdp.evaluate(`window.samePage`), true);
    });
  } finally {
    await cdp?.close();
    server.close();
  }
});

// Connected to one Mac, helping another past its disk password.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { startChrome } from '../helpers/chrome.mjs';
import { openViewer, pointer, startMac } from '../helpers/fake-mac.mjs';

const card = (name, loginWindow) => ({ name, user: 'someone', hosts: [name + '.local'], keys: ['ssh-ed25519 A'], loginWindow });
const kept = JSON.stringify({ a: card('Studio', true), b: card('Laptop', true) });
const text = `(document.querySelector('.unlockSheetText')?.textContent || '')`;
const field = `document.querySelector('.unlockSheet input')`;
const go = `document.querySelector('.unlockSheet button[type=submit]')`;
const PASSWORD = 'made up 1';

for (const touch of [false, true]) {
  test(`helping another Mac, ${touch ? 'on a phone' : 'on a computer'}`, { timeout: 60_000 }, async (t) => {
    const { server, posts, answers, url } = await startMac('macos', { name: 'Laptop' });
    answers['/api/disk-unlock'] = { id: 'b', card: card('Laptop', true) };
    let state = 'locked';
    let after = 'running';
    const sent = [];
    const own = server.listeners('request')[0];
    server.removeAllListeners('request');
    server.on('request', async (req, res) => {
      if (req.method !== 'POST' || !req.url.startsWith('/api/disk-unlock')) return own(req, res);
      let body = '';
      for await (const chunk of req) body += chunk;
      body = JSON.parse(body);
      sent.push([req.url, body]);
      let now = state;
      if (req.url === '/api/disk-unlock') {
        now = body.password === PASSWORD ? 'sent' : 'wrong-password';
        if (now === 'sent') state = after;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ state: now }));
    });
    const picture = async (name) => {
      if (!process.env.WEB_E2E_PICTURES) return;
      await mkdir(process.env.WEB_E2E_PICTURES, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(`${process.env.WEB_E2E_PICTURES}/disk-${touch ? 'phone' : 'computer'}-${name}.png`, Buffer.from(data, 'base64'));
    };
    let cdp;
    try {
      cdp = await startChrome();
      if (touch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await openViewer(cdp, url, `localStorage.getItem('tailremote.diskCards') || localStorage.setItem('tailremote.diskCards', ${JSON.stringify(kept)});`);
      if (touch) await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      const mouse = pointer(cdp);
      const type = async (words) => { for (const c of words) await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: c, key: c, code: c === ' ' ? 'Space' : /\d/.test(c) ? 'Digit' + c : 'Key' + c.toUpperCase() }); };

      await t.test('it says so when the other one waits, without sending anything', async () => {
        await cdp.wait(`document.querySelector('#diskNote')?.textContent.includes('Studio is waiting')`);
        assert.deepEqual(sent.map(([path, body]) => [path, body.card.name, body.thorough]), [['/api/disk-unlock/look', 'Studio', false]]);
        await picture('note');
      });

      await t.test('the password goes to the helping Mac only, not into its picture', async () => {
        await mouse.click(`document.querySelector('#diskNote .primary')`);
        await cdp.wait(`document.activeElement === ${field} && !${field}.hidden`);
        assert.match(await cdp.evaluate(text), /“someone” on that Mac.*Laptop passes it on/);
        await picture('password');
        await type('wrong');
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
        await cdp.wait(`${text}.includes('wrong') && ${field}.value === ''`);
        await cdp.wait(`document.activeElement === ${field}`);
        await type(PASSWORD);
        await mouse.click(go);
        await cdp.wait(`${text}.includes('Studio is starting')`, 10_000);
        assert.deepEqual(sent.filter(([path]) => path === '/api/disk-unlock').map(([, body]) => [body.card.name, body.password]),
          [['Studio', 'wrong'], ['Studio', PASSWORD]]);
        assert.deepEqual(await cdp.evaluate(`window.keys`), []);
        assert.equal(await cdp.evaluate(`JSON.stringify([localStorage, sessionStorage]).includes(${JSON.stringify(PASSWORD)})`), false);
        await picture('done');
        await mouse.click(`document.querySelector('.unlockSheetRow button')`);
        await cdp.wait(`!document.querySelector('.unlockSheet')`);
      });

      await t.test('More has it too, and it says what it finds', async () => {
        const answersTo = async (next, words) => {
          state = next;
          await cdp.evaluate(`document.getElementById('diskButton').click()`);
          await cdp.wait(`${words}.test(${text})`);
          assert.equal(await cdp.evaluate(`${field}.hidden`), true);
          await cdp.evaluate(`document.querySelector('.unlockSheetRow button').click()`);
        };
        assert.equal(await cdp.evaluate(`document.getElementById('diskButton').closest('#moreMenu') !== null && !document.getElementById('diskButton').hidden`), true);
        await answersTo('running', /already past/);
        await answersTo('missing', /can't find Studio/);
        await answersTo('unrecognized', /No password was sent/);
      });

      await t.test('asked for on the page before, it opens by itself', async () => {
        state = 'locked';
        await cdp.evaluate(`sessionStorage.setItem('tailremote.diskUnlockFor', 'a')`);
        await cdp.send('Page.reload');
        await cdp.wait(`${field} && !${field}.hidden && document.querySelector('.unlockSheetTitle').textContent.includes('Studio')`, 15_000);
        assert.equal(await cdp.evaluate(`sessionStorage.getItem('tailremote.diskUnlockFor')`), null);
      });
      assert.deepEqual(posts, []);
    } finally {
      await cdp?.close();
      server.close();
    }
  });
}

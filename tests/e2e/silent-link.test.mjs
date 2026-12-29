// The path to the Mac goes silent, as some networks do to a connection every
// few minutes: nothing arrives any more and nobody is told. The remote page
// makes a new connection and the viewer goes on, without being loaded again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { inViewer, openRelayViewer, picture, startRelayMac } from '../helpers/relay-mac.mjs';

const frames = inViewer(`document.getElementById('screen').getVideoPlaybackQuality().totalVideoFrames`);
const sameViewer = `${inViewer('window.sameViewer === true')}`;
const home = `!document.getElementById('viewer').classList.contains('shown')`;
const count = (what) => `mac.${what}.length`;
const details = `document.querySelector('#diag .diag-list').textContent`;

async function withViewer(run) {
  const mac = await startRelayMac();
  let cdp;
  try {
    cdp = await startChrome();
    await openRelayViewer(cdp, mac);
    await cdp.evaluate(inViewer('window.sameViewer = true'));
    // This page's own screen, should it come up in between.
    await cdp.evaluate(`window.wentHome = 0; new MutationObserver(() => { if (${home}) window.wentHome += 1; }).observe(document.getElementById('viewer'), { attributes: true })`);
    const plays = async () => {
      const before = await cdp.evaluate(frames);
      await cdp.wait(`${picture} && ${frames} > ${before} + 10`);
    };
    await run({ mac, cdp, plays });
  } finally {
    await cdp?.close();
    await mac.close();
  }
}

test('the link goes silent', { timeout: 90_000 }, async (t) => {
  await withViewer(async ({ mac, cdp, plays }) => {
    await t.test('the Mac\'s log hears which way it is', async () => {
      await cdp.wait(`${count('notes')} === 1`);
      assert.match(await cdp.evaluate('mac.notes[0]'), /^path Relay udp, \d+ ms$/);
    });

    await t.test('a short gap changes nothing', async () => {
      mac.turn.silence();
      await delay(1500);
      mac.turn.resume();
      await plays();
      await delay(3500);
      assert.deepEqual(await cdp.evaluate(`[${count('links')}, ${count('pictures')}]`), [2, 1]);
    });

    await t.test('told of a new link while the picture plays, the viewer keeps it', async () => {
      await cdp.evaluate(`document.getElementById('viewer').contentWindow.postMessage({ type: 'tr-new-link' }, location.origin)`);
      await delay(500);
      assert.equal(await cdp.evaluate(count('pictures')), 1);
      await plays();
    });

    await t.test('the old link comes back before the new one is there: it stays', async () => {
      await cdp.evaluate('mac.held = []');
      mac.turn.silence();
      await cdp.wait(`mac.held.length > 0`);
      const pings = await cdp.evaluate('mac.pings');
      mac.turn.resume();
      // A held back message is sent again after a few seconds at the latest.
      await cdp.wait(`mac.pings > ${pings}`);
      await cdp.evaluate(`{ const go = mac.held; mac.held = null; go.forEach((f) => f()); }`);
      await cdp.wait(`/the old connection came back/.test(${details})`);
      assert.equal(await cdp.evaluate(`${sameViewer} && window.wentHome === 0`), true);
      await cdp.wait(picture);
      await plays();
    });

    await t.test('silent for good: a new link, the relay at once, and the same viewer page', async () => {
      const [links, pictures, asked] = await cdp.evaluate(`[${count('links')}, ${count('pictures')}, mac.relayAsked]`);
      const started = Date.now();
      mac.turn.silence();
      await cdp.wait(`${count('pictures')} > ${pictures}`);
      await cdp.wait(`mac.pictures.at(-1).connectionState === 'connected'`);
      await plays();
      const took = Date.now() - started;
      // The browser alone needs 7 s to notice; before this it took 15 s.
      assert.ok(took < 9000, `took ${took} ms`);
      assert.equal(await cdp.evaluate(`${sameViewer} && window.wentHome === 0`), true);
      assert.deepEqual(await cdp.evaluate(`[${count('links')}, mac.relayAsked]`), [links + 2, asked + 1]);
      await cdp.wait(`mac.notes.some((n) => /^path Relay udp, \\d+ ms, after \\d\\.\\d s of silence, new link in \\d\\.\\d s$/.test(n))`);
      assert.match(await cdp.evaluate(details), /New connection took over/);
      // What the viewer asks for now goes over the new one.
      assert.equal(await cdp.evaluate(inViewer(`fetch('/api/status').then((r) => r.status)`)), 200);
    });

    await t.test('and once more', async () => {
      const pictures = await cdp.evaluate(count('pictures'));
      mac.turn.silence();
      await cdp.wait(`${count('pictures')} > ${pictures}`);
      await cdp.wait(`mac.pictures.at(-1).connectionState === 'connected'`);
      await plays();
      assert.equal(await cdp.evaluate(`${sameViewer} && window.wentHome === 0`), true);
    });
  });
});

test('no new link to be had', { timeout: 90_000 }, async (t) => {
  await withViewer(async ({ mac, cdp }) => {
    await t.test('this page\'s own screen says so and keeps trying', async () => {
      await cdp.evaluate('mac.away = true');
      mac.turn.silence();
      await cdp.wait(home, 30_000);
      assert.match(await cdp.evaluate(`document.getElementById('title').textContent`), /Connection lost|Reconnecting/);
      await cdp.evaluate('mac.away = false');
      await cdp.wait(`document.getElementById('title').textContent === 'Connection lost' ? (document.getElementById('primary').click(), false) : ${picture}`, 40_000);
      assert.equal(await cdp.evaluate(sameViewer), false);
    });

    await t.test('Disconnect works while nothing gets through', async () => {
      await cdp.evaluate('mac.away = true');
      mac.turn.silence();
      await cdp.wait(`/Nothing arrives from the Mac/.test(${details})`);
      await delay(9000);
      await cdp.evaluate(inViewer(`window.parent.postMessage({ type: 'tr-disconnecting' }, location.origin)`));
      await cdp.wait(`${home} && document.getElementById('primary').textContent === 'Connect'`, 3000);
      await delay(1500);
      assert.equal(await cdp.evaluate(`document.getElementById('primary').textContent`), 'Connect');
    });
  });
});

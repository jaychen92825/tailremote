// Files both ways: in pieces over the connection without Tailscale (the
// viewer runs in the page of web-remote/ there), and as before elsewhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { delay, startChrome } from '../helpers/chrome.mjs';
import { openViewer, startMac } from '../helpers/fake-mac.mjs';
import { fileMac } from '../helpers/file-mac.mjs';

const MB = 1024 * 1024;
const view = `document.getElementById('viewer')?.contentWindow`;
const doc = `document.getElementById('viewer')?.contentDocument`;
const ready = `${view}?.peer?.connectionState === 'connected' && ${doc}?.getElementById('screen')?.videoWidth > 0`;
const rows = `[...${doc}.querySelectorAll('.tqRow')].map((row) => ({
  status: row.className.replace('tqRow status-', ''), badge: row.querySelector('.tqBadge').textContent,
  title: row.querySelector('.tqTitle').textContent, left: row.querySelector('.tqMeta span').textContent,
  action: row.querySelector('.tqAction').hidden ? '' : row.querySelector('.tqAction').textContent }))`;
const press = (what) => `${doc}.querySelector('.tqRow ${what}').click()`;
const say = (word) => `(${view}.channel.send(${JSON.stringify(word)}), true)`;
// Chosen with the toolbar's button; the bytes follow a pattern.
const choose = (...files) => `(() => {
  const w = ${view};
  const dt = new w.DataTransfer();
  for (const [name, size, seed] of ${JSON.stringify(files)}) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 7 + (i >> 9) + seed) & 255;
    dt.items.add(new w.File([bytes], name));
  }
  const input = w.document.getElementById('uploadInput');
  input.files = dt.files;
  input.dispatchEvent(new w.Event('change'));
})()`;
const pattern = (size, seed) => { const b = Buffer.alloc(size); for (let i = 0; i < size; i++) b[i] = (i * 7 + (i >> 9) + seed) & 255; return b; };
const reload = async (cdp) => {
  await cdp.evaluate(`${view}.location.replace('about:blank')`);
  await cdp.wait(`${doc}?.URL === 'about:blank'`);
  await cdp.evaluate(`${view}.location.replace('/')`);
  await cdp.wait(ready);
};

async function withFiles(run, { before = '', tunnel = true } = {}) {
  const mac = fileMac();
  const { server, posts, url } = await startMac('macos', {}, mac);
  const folder = await mkdtemp(path.join(tmpdir(), 'tailremote-saved-'));
  let cdp;
  try {
    cdp = await startChrome();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder });
    await openViewer(cdp, tunnel ? `${url}_tr/` : url, before, tunnel ? ready : undefined);
    const saved = async (count) => {
      for (let i = 0; i < 200; i++) {
        const names = (await readdir(folder)).filter((n) => !n.endsWith('.crdownload') && !n.startsWith('.'));
        if (names.length >= count) { await delay(100); return names.sort(); }
        await delay(50);
      }
      throw new Error('nothing was saved');
    };
    await run({ cdp, mac, posts, saved, read: (name) => readFile(path.join(folder, name)) });
  } finally {
    await cdp?.close();
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
}

test('files go to the Mac in pieces', { timeout: 90000 }, async (t) => {
  await withFiles(async ({ cdp, mac }) => {
    await t.test('several at once, whole', async () => {
      assert.equal(await cdp.evaluate(`${doc}.getElementById('uploadButton').hidden`), false);
      await cdp.evaluate(choose(['big.bin', 9 * MB + 123, 1], ['small.txt', 10, 2], ['empty.txt', 0, 0]));
      for (let i = 0; i < 200 && mac.stored.length < 3; i++) await delay(50);
      const by = Object.fromEntries(mac.stored.map((f) => [f.name, f]));
      assert.deepEqual(by['big.bin'].data.equals(pattern(9 * MB + 123, 1)), true);
      assert.deepEqual(by['small.txt'].data.equals(pattern(10, 2)), true);
      assert.equal(by['empty.txt'].data.length, 0);
      assert.equal(by['big.bin'].destination, 'downloads');
      assert.ok(mac.parts > 20 && mac.parts < 700, `${mac.parts} pieces`);
    });

    await t.test('a broken link: the rest goes on, nothing starts over', async () => {
      mac.stored.length = 0;
      const before = mac.parts;
      mac.breakAfter = 12;
      await cdp.evaluate(choose(['again.bin', 12 * MB, 3]));
      while (!mac.down) await delay(20);
      await delay(600);
      mac.breakAfter = Infinity;
      mac.down = false;
      for (let i = 0; i < 200 && !mac.stored.length; i++) await delay(50);
      assert.ok(mac.stored[0].data.equals(pattern(12 * MB, 3)));
      assert.equal(mac.asked.filter((a) => a === 'POST begin').length >= 2, true);
      assert.ok(mac.parts - before > 12);
    });

    await t.test('the page around it loads the viewer anew: it still goes on', async () => {
      mac.stored.length = 0;
      mac.delayMs = 30;
      mac.breakAfter = 8;
      await cdp.evaluate(choose(['one.bin', 11 * MB, 4], ['two.bin', 100, 5]));
      while (!mac.down) await delay(20);
      mac.breakAfter = Infinity;
      mac.down = false;
      await reload(cdp);
      for (let i = 0; i < 300 && mac.stored.length < 2; i++) await delay(50);
      mac.delayMs = 0;
      const by = Object.fromEntries(mac.stored.map((f) => [f.name, f]));
      assert.equal(mac.stored.length, 2);
      assert.ok(by['one.bin'].data.equals(pattern(11 * MB, 4)));
      assert.ok(by['two.bin'].data.equals(pattern(100, 5)));
      await cdp.wait(`${rows}.every((r) => r.status === 'done')`);
      assert.equal(await cdp.evaluate(`window.__trFiles.uploads.size`), 0);
    });

    await t.test('the Mac forgot it (started anew): from the beginning', async () => {
      mac.stored.length = 0;
      mac.breakAfter = 6;
      await cdp.evaluate(choose(['anew.bin', 11 * MB, 6]));
      while (!mac.down) await delay(20);
      mac.forget();
      mac.breakAfter = Infinity;
      mac.down = false;
      for (let i = 0; i < 200 && !mac.stored.length; i++) await delay(50);
      assert.ok(mac.stored[0].data.equals(pattern(11 * MB, 6)));
    });

    await t.test('cancelled: the Mac is told and nothing arrives', async () => {
      mac.stored.length = 0;
      mac.asked.length = 0;
      mac.delayMs = 60;
      await cdp.wait(`${rows}.length === 0`);
      await cdp.evaluate(choose(['never.bin', 20 * MB, 7]));
      await cdp.wait(`${rows}[0]?.status === 'running' && !${rows}[0].left.startsWith('0%')`);
      await cdp.evaluate(press('.tqCancel'));
      mac.delayMs = 0;
      await cdp.wait(`${rows}[0]?.status === 'cancelled'`);
      for (let i = 0; i < 60 && !mac.asked.includes('POST cancel'); i++) await delay(50);
      assert.ok(mac.asked.includes('POST cancel'));
      await delay(200); // pieces that were still under way
      const count = mac.asked.length;
      await delay(300);
      assert.equal(mac.asked.length, count);
      assert.equal(mac.stored.length, 0);
      await cdp.evaluate(press('.tqCancel'));
      await cdp.wait(`${rows}.length === 0`);
    });
  });
});

test('files come from the Mac', { timeout: 90000 }, async (t) => {
  await withFiles(async ({ cdp, mac, saved, read }) => {
    const photo = randomBytes(7 * MB + 11);
    const note = randomBytes(300);
    mac.content.set('t-photo', photo);
    mac.content.set('t-note', note);
    const offer = (id, ...files) => ({ id, files: files.map(([token, name]) => ({ token, name, size: mac.content.get(token).length })) });

    await t.test('offered, saved with one tap, and the Mac hears of it', async () => {
      mac.offers.push(offer('o-1', ['t-photo', 'photo.jpg']));
      await cdp.evaluate(say('files-offer'));
      const [row] = await cdp.wait(`${rows}.length && ${rows}`);
      assert.deepEqual(row, { status: 'offered', badge: 'From More test', title: 'photo.jpg', left: '7.0 MB', action: 'Save' });
      assert.equal(mac.asked.includes('GET part'), false, 'nothing is fetched before the tap');
      await cdp.evaluate(press('.tqAction'));
      assert.deepEqual(await saved(1), ['photo.jpg']);
      assert.ok((await read('photo.jpg')).equals(photo));
      await cdp.wait(`${rows}[0]?.left === 'Saved to this device'`);
      assert.deepEqual(mac.settled, [['o-1', 'saved']]);
      await cdp.wait(`${rows}.length === 0`);
    });

    await t.test('the viewer is loaded anew halfway: only the rest is fetched', async () => {
      mac.offers.push(offer('o-2', ['t-note', 'note.txt'], ['t-photo', 'second.jpg']));
      mac.delayMs = 25;
      mac.breakAfter = 14;
      await cdp.evaluate(say('files-offer'));
      await cdp.wait(`${rows}[0]?.title === '2 files'`);
      await cdp.evaluate(press('.tqAction'));
      while (!mac.down) await delay(20);
      const got = await cdp.evaluate(`[...window.__trFiles.incoming.values()][0].files[1].kept.reduce((n, p) => n + p.blob.size, 0)`);
      assert.ok(got > 0 && got < photo.length, `${got} bytes were here`);
      mac.breakAfter = Infinity;
      mac.down = false;
      mac.parts = 0;
      await reload(cdp);
      assert.deepEqual(await saved(3), ['note.txt', 'photo.jpg', 'second.jpg']);
      mac.delayMs = 0;
      assert.ok((await read('second.jpg')).equals(photo));
      assert.ok((await read('note.txt')).equals(note));
      assert.deepEqual(mac.settled.at(-1), ['o-2', 'saved']);
      await cdp.wait(`${rows}.length === 0`);
      assert.equal(await cdp.evaluate(`window.__trFiles.incoming.size`), 0);
    });

    await t.test('turned down, and taken back on the Mac', async () => {
      mac.offers.push(offer('o-3', ['t-note', 'no.txt']));
      await cdp.evaluate(say('files-offer'));
      await cdp.wait(`${rows}.length === 1`);
      await cdp.evaluate(press('.tqCancel'));
      await cdp.wait(`${rows}.length === 0`);
      for (let i = 0; i < 60 && mac.settled.at(-1)[0] !== 'o-3'; i++) await delay(25);
      assert.deepEqual(mac.settled.at(-1), ['o-3', 'declined']);
      mac.offers.push(offer('o-4', ['t-note', 'back.txt']));
      await cdp.evaluate(say('files-offer'));
      await cdp.wait(`${rows}.length === 1`);
      mac.offers.length = 0;
      await cdp.evaluate(say('files-offer'));
      await cdp.wait(`${rows}[0]?.left === 'Taken back on the Mac' && ${rows}[0].action === ''`);
      await cdp.wait(`${rows}.length === 0`);
    });

    await t.test('turned down while the link was gone: not offered twice, and the Mac hears of it', async () => {
      mac.offers.push(offer('o-7', ['t-note', 'once.txt']));
      await cdp.evaluate(say('files-offer'));
      await cdp.wait(`${rows}.length === 1`);
      mac.down = true;
      await cdp.evaluate(press('.tqCancel'));
      await cdp.wait(`${rows}.length === 0`);
      await delay(200);
      mac.down = false;
      assert.equal(mac.offers.length, 1);
      await reload(cdp);
      for (let i = 0; i < 60 && mac.offers.length; i++) await delay(25);
      assert.deepEqual(mac.settled.at(-1), ['o-7', 'declined']);
      assert.equal(await cdp.evaluate(`${rows}.length`), 0);
    });

    await t.test('what waited there shows after connecting', async () => {
      mac.offers.push(offer('o-5', ['t-note', 'waited.txt']));
      await reload(cdp);
      await cdp.wait(`${rows}[0]?.title === 'waited.txt' && ${rows}[0].status === 'offered'`);
      await cdp.evaluate(press('.tqCancel'));
      await cdp.wait(`${rows}.length === 0`);
    });

    await t.test('gone on the Mac: says so, and can be tried again', async () => {
      mac.offers.push(offer('o-6', ['t-note', 'gone.txt']));
      mac.content.delete('t-note');
      await cdp.evaluate(say('files-offer'));
      await cdp.wait(`${rows}.length === 1`);
      await cdp.evaluate(press('.tqAction'));
      await cdp.wait(`${rows}[0]?.status === 'error' && ${rows}[0].action === 'Try again'`);
      mac.content.set('t-note', note);
      await cdp.evaluate(press('.tqAction'));
      assert.ok((await saved(4)).includes('gone.txt'));
    });
  });
});

test('on an iPhone the share sheet gets the file, with a second tap', { timeout: 60000 }, async () => {
  const before = `
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
    window.shared = [];
    navigator.canShare = () => true;
    navigator.share = async ({ files }) => {
      if (window.closeSheet) { window.closeSheet = false; throw new DOMException('closed', 'AbortError'); }
      for (const f of files) window.shared.push([f.name, f.type, f.size]);
    };`;
  await withFiles(async ({ cdp, mac }) => {
    mac.content.set('t', randomBytes(2 * MB));
    mac.offers.push({ id: 'o', files: [{ token: 't', name: 'IMG_1.HEIC', size: 2 * MB }] });
    await cdp.evaluate(say('files-offer'));
    await cdp.wait(`${rows}.length === 1`);
    await cdp.evaluate(press('.tqAction'));
    await cdp.wait(`${rows}[0]?.status === 'ready' && ${rows}[0].left === '2.0 MB received. Tap Save.'`);
    await cdp.evaluate(`${view.replace('?.', '.')}.closeSheet = true`);
    await cdp.evaluate(press('.tqAction'));
    await delay(100);
    assert.equal((await cdp.evaluate(rows))[0].status, 'ready', 'closing the sheet loses nothing');
    await cdp.evaluate(press('.tqAction'));
    await cdp.wait(`${rows}[0]?.status === 'done'`);
    assert.deepEqual(await cdp.evaluate(`${view}.shared`), [['IMG_1.HEIC', 'image/heic', 2 * MB]]);
    assert.deepEqual(mac.settled, [['o', 'saved']]);
  }, { before });
});

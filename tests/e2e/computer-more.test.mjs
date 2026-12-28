// The More menu on a computer: the Mac's apps, the microphone and shortcuts,
// used with a real mouse and keyboard over real data channels.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { delay, startChrome } from '../helpers/chrome.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Answers the viewer's offer in the page itself, and notes the keys it sends.
function installPeer() {
  const originalFetch = window.fetch.bind(window);
  window.keys = [];
  window.fetch = async (url, init) => {
    if (url !== '/api/offer') return originalFetch(url, init);
    const pc = window.peer = new RTCPeerConnection({ iceServers: [] });
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      context.fillStyle = `hsl(${frame++ % 360} 70% 50%)`;
      context.fillRect(0, 0, 640, 360);
    }, 33);
    pc.ondatachannel = ({ channel }) => {
      channel.binaryType = 'arraybuffer';
      channel.onmessage = ({ data }) => {
        if (!(data instanceof ArrayBuffer)) return;
        const bytes = new Uint8Array(data);
        if (bytes[0] === 5 || bytes[0] === 6) window.keys.push((bytes[0] === 5 ? '+' : '-') + new TextDecoder().decode(bytes.subarray(4)));
      };
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: JSON.parse(init.body).sdp });
    const stream = canvas.captureStream(30);
    pc.addTrack(stream.getVideoTracks()[0], stream);
    await pc.setLocalDescription(await pc.createAnswer());
    while (pc.iceGatheringState !== 'complete') await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({ sessionID: 'peer-1', sdp: pc.localDescription.sdp });
  };
}

async function startServer(platform) {
  const posts = [];
  const window = (id, title, more = {}) => ({ id, title, minimized: false, display: 'display-1', ...more });
  const answers = {
    '/api/status': {
      name: 'More test', platform, screenRecording: true, sameDevice: false, virtualDisplays: false, codecs: ['H264'], update: null,
      displays: [{ id: 'display-1', name: 'Display', primary: true, width: 640, height: 360,
        pixelWidth: 640, pixelHeight: 360, refreshRate: 60, isVirtual: false, cursorBaked: false }],
    },
    '/api/windows': {
      apps: [{ pid: 7, name: 'Notes', bundleID: 'notes', windows: [window(1, 'Here'), window(2, 'Elsewhere', { display: 'display-2' }), window(3, 'In the Dock', { minimized: true })] }],
      follow: null, virtualDisplay: null, backgroundHold: { enabled: true, minutes: 3 },
    },
    '/api/apps': { apps: [{ name: 'Maps', bundleID: 'maps', running: false }] },
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname.startsWith('/api/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.method === 'POST' && /^\/api\/windows\/(move|focus)$/.test(pathname)) posts.push([pathname, JSON.parse(body)]);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(answers[pathname] || { ok: true }));
      return;
    }
    const file = pathname === '/' || pathname.startsWith('/display/') ? 'index.html' : pathname.slice(1);
    try {
      const content = await readFile(path.join(root, 'web', file));
      res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css',
        '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream');
      res.end(content);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, posts, url: `http://127.0.0.1:${server.address().port}/` };
}

async function openViewer(cdp, url) {
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Emulation.setLocaleOverride', { locale: 'en-US' });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.setItem('tailremote.pinBar', '1'); (${installPeer.toString()})()`,
  });
  await cdp.send('Page.navigate', { url });
  await cdp.wait(`window.peer?.connectionState === 'connected' && document.getElementById('screen')?.videoWidth > 0 &&
    document.getElementById('connection').hidden`);
}

function pointer(cdp) {
  const at = (expression) => cdp.wait(`(() => {
    const node = ${expression};
    const box = node?.getBoundingClientRect();
    return box?.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
  })()`);
  const send = (type, point, more = {}) => cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, ...more });
  const press = async (expression) => {
    const point = await at(expression);
    await send('mouseMoved', point, { button: 'none', clickCount: 0 });
    await send('mousePressed', point, { buttons: 1 });
    return point;
  };
  return {
    press,
    move: (point) => send('mouseMoved', point, { buttons: 1 }),
    release: (point) => send('mouseReleased', point),
    click: async (expression) => { await send('mouseReleased', await press(expression)); },
  };
}
const byId = (id) => `document.getElementById('${id}')`;
const item = (text) => `[...document.querySelectorAll('#moreMenu button')].find((b) => b.innerText.includes('${text}'))`;
const isOpen = '!document.getElementById("moreMenu").hidden';
const takeKeys = 'window.keys.splice(0).join(" ")';

test('More on a computer', { timeout: 45000 }, async (t) => {
  const { server, posts, url } = await startServer('macos');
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
      await cdp.wait(`document.querySelectorAll('.appSettings h3').length === 3`);
      assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('.appSettings h3')].map((h) => h.innerText)`),
        ['Shortcuts', 'Mac screen and windows', 'Clipboard and background']);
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
  } finally {
    await cdp?.close();
    server.close();
  }
});

test('no More for a host that is not a Mac', { timeout: 30000 }, async () => {
  const { server, url } = await startServer('linux');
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

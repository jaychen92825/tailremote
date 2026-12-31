// A stand-in for the Mac in the browser tests: its answers over HTTP, and the
// picture and data channels from a peer connection inside the page itself.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Answers the viewer's offer in the page itself, and notes the keys, clicks
// and words it sends. Like the Mac it sends no picture between `video-sleep`
// and `video-wake`, and takes `window.wakeMs` to begin again.
function installPeer() {
  const originalFetch = window.fetch.bind(window);
  window.keys = [];
  window.clicks = [];
  window.words = [];
  window.drawn = 0;
  window.asleep = false;
  window.wakeMs = 300;
  window.secondMs = 1000;
  window.fetch = async (url, init) => {
    if (url !== '/api/offer') return originalFetch(url, init);
    const pc = window.peer = new RTCPeerConnection({ iceServers: [] });
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext('2d');
    let frame = 0;
    const stream = canvas.captureStream(0);
    let sleepTimer = 0;
    setInterval(() => {
      if (window.asleep) return;
      window.drawn += 1;
      context.fillStyle = `hsl(${frame++ % 360} 70% 50%)`;
      context.fillRect(0, 0, 640, 360);
      stream.getVideoTracks()[0].requestFrame();
    }, 33);
    pc.ondatachannel = ({ channel }) => {
      if (channel.label === 'input') window.channel = channel;
      channel.binaryType = 'arraybuffer';
      channel.onmessage = ({ data }) => {
        if (!(data instanceof ArrayBuffer)) {
          window.words.push(data);
          const [word, seconds = 0] = data.split(':');
          if (word === 'video-sleep' || word === 'video-wake') {
            clearTimeout(sleepTimer);
            const asleep = word === 'video-sleep';
            sleepTimer = setTimeout(() => { window.asleep = asleep; }, asleep ? seconds * window.secondMs : window.asleep ? window.wakeMs : 0);
          }
          return;
        }
        const bytes = new Uint8Array(data);
        if (bytes[0] === 2 || bytes[0] === 3) window.clicks.push(bytes[0]);
        if (bytes[0] === 5 || bytes[0] === 6) window.keys.push((bytes[0] === 5 ? '+' : '-') + new TextDecoder().decode(bytes.subarray(4)));
      };
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: JSON.parse(init.body).sdp });
    pc.addTrack(stream.getVideoTracks()[0], stream);
    await pc.setLocalDescription(await pc.createAnswer());
    while (pc.iceGatheringState !== 'complete') await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({ sessionID: 'peer-1', sdp: pc.localDescription.sdp });
  };
}

/** `files`: see file-mac.mjs. */
export async function startMac(platform, status = {}, files = null) {
  const posts = [];
  const window = (id, title, more = {}) => ({ id, title, minimized: false, display: 'display-1', ...more });
  const answers = {
    '/api/status': {
      name: 'More test', platform, screenRecording: true, sameDevice: false, virtualDisplays: false, codecs: ['H264'], update: null, ...status,
      displays: [{ id: 'display-1', name: 'Display', primary: true, width: 640, height: 360,
        pixelWidth: 640, pixelHeight: 360, refreshRate: 60, isVirtual: false, cursorBaked: false }],
    },
    '/api/windows': {
      apps: [{ pid: 7, name: 'Notes', bundleID: 'notes', windows: [window(1, 'Here'), window(2, 'Elsewhere', { display: 'display-2' }), window(3, 'In the Dock', { minimized: true })] }],
      follow: null, virtualDisplay: null, backgroundHold: { enabled: true, minutes: 3 },
      away: { stayAwake: false, onPower: true, lockAfter: false, canUnlock: false, mute: false, canMute: true },
    },
    '/api/apps': { apps: [{ name: 'Maps', bundleID: 'maps', running: false }] },
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (await files?.handle(req, res)) return;
    if (pathname.startsWith('/api/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.method === 'POST' && pathname === '/api/away') {
        posts.push([pathname, JSON.parse(body)]);
        answers[pathname] = Object.assign(answers['/api/windows'].away, JSON.parse(body));
      }
      if (req.method === 'POST' && /^\/api\/(windows\/(move|focus)|clipboard)$/.test(pathname)) posts.push([pathname, JSON.parse(body)]);
      const [, id, mode] = pathname.match(/^\/api\/displays\/([^/]+)(\/mode)?$/) || [];
      const displays = answers['/api/status'].displays;
      const shown = displays.find((d) => d.id === id);
      if (shown && req.method === 'POST' && mode) {
        const { width, height, hiDPI } = JSON.parse(body);
        posts.push([pathname, { width, height, hiDPI }]);
        Object.assign(shown, { width, height, pixelWidth: hiDPI ? width * 2 : width, pixelHeight: hiDPI ? height * 2 : height });
        answers[pathname] = shown;
      } else if (shown && req.method === 'DELETE') {
        posts.push([pathname, 'DELETE']);
        displays.splice(displays.indexOf(shown), 1);
      }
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
  return { server, posts, answers, url: `http://127.0.0.1:${server.address().port}/` };
}

export async function openViewer(cdp, url, before = '', ready = `window.peer?.connectionState === 'connected' && document.getElementById('screen')?.videoWidth > 0 &&
    document.getElementById('connection').hidden`) {
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Emulation.setLocaleOverride', { locale: 'en-US' });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.setItem('tailremote.pinBar', '1'); (${installPeer.toString()})(); ${before}`,
  });
  await cdp.send('Page.navigate', { url });
  await cdp.wait(ready);
}

export function pointer(cdp) {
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

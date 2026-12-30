// The phone page of remote access in a real browser: it uses the local network
// when the Mac is there, else the Mac's Tailscale address, a direct path over
// the internet and a relay, in this order, and offers the Mac's Tailscale page when the
// signaling server is gone. One code from the Mac connects a paired phone and pairs a new one.
// The Mac here is a second connection in the same page, which follows
// RemoteControlSession.swift and RemoteConnect.swift.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { startServer } from '../../signaling/server.mjs';
import { startChrome } from '../helpers/chrome.mjs';
import { startTurn } from '../helpers/turn.mjs';

/**
 * Runs in the page. `mac.direct`: its address in the local network works.
 * `mac.tailscale`, `mac.internet`: it has such an address too, one that works
 * (true) or one that doesn't ('dead'). `mac.relay`: TURN servers it can give
 * access to.
 */
async function installMac() {
  const { b64url, sha256B64, sign, verify } = await import('/_tr/crypto.js');
  const { msg } = await import('/_tr/protocol.js');
  const { T, frame, parseFrame } = await import('/_tr/tunnel.js');
  const { store } = await import('/_tr/store.js');
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const id = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))).slice(0, 22);
  const mac = window.mac = { direct: true, tailscale: false, internet: false, relay: null, paired: true, offers: [], pairings: 0, relayAsked: 0 };
  const enc = new TextEncoder();
  const text = [];
  new MutationObserver(() => text.push(document.getElementById('status').textContent))
    .observe(document.getElementById('status'), { childList: true, characterData: true, subtree: true });
  mac.said = text;

  const answer = async (sdp, relayed) => {
    const pc = new RTCPeerConnection();
    mac.pc = pc;
    pc.ondatachannel = ({ channel }) => {
      channel.binaryType = 'arraybuffer';
      const paths = new Map();
      channel.onmessage = ({ data }) => {
        const f = parseFrame(data);
        if (f.type === T.PING) channel.send(frame(T.PONG, 0));
        if (f.type === T.REQ_HEAD) paths.set(f.id, JSON.parse(new TextDecoder().decode(f.payload)).p);
        if (f.type !== T.REQ_END) return;
        const status = paths.get(f.id).startsWith('/api/status');
        const body = status ? JSON.stringify({ url: 'https://studio.tail1234.ts.net:7443' })
          : '<!doctype html><title>viewer</title><video id="screen"></video>';
        channel.send(frame(T.RES_HEAD, f.id, enc.encode(JSON.stringify({ s: 200, h: { 'content-type': status ? 'application/json' : 'text/html' } }))));
        channel.send(frame(T.RES_BODY, f.id, enc.encode(body)));
        channel.send(frame(T.RES_END, f.id));
      };
    };
    // The phone has to do the reaching: this side doesn't know its addresses.
    await pc.setRemoteDescription({ type: 'offer', sdp: sdp.split('\r\n').filter((l) => !l.startsWith('a=candidate:')).join('\r\n') });
    await pc.setLocalDescription(await pc.createAnswer());
    while (pc.iceGatheringState !== 'complete') await new Promise((r) => setTimeout(r, 20));
    // A real Mac names its addresses; a browser gives .local names, which
    // another one asked to use only the relay doesn't look up, and which don't
    // say what kind of path it is.
    const own = pc.localDescription.sdp.replace(/[-\w]+\.local/g, mac.address);
    if (relayed) return own;
    return own.split('\r\n').flatMap((line) => {
      if (!line.startsWith('a=candidate:')) return [line];
      const nowhere = (ip) => `a=candidate:9 1 udp 2122260223 ${ip} 50000 typ host generation 0`;
      const lines = [mac.direct ? line : nowhere('10.255.255.1')];
      if (mac.tailscale) lines.push((mac.tailscale === 'dead' ? nowhere('192.0.2.1') : line).replace('a=candidate:', 'a=x-tr-tailscale:'));
      // Everything is on one machine here; what makes it the internet is how it is marked.
      if (mac.internet) lines.push(line.replace(/ typ host/, ' typ srflx raddr 0.0.0.0 rport 0'));
      return lines;
    }).join('\r\n');
  };

  const ws = new WebSocket(location.origin.replace('http', 'ws') + '/v1/ws');
  const phones = new Map();
  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', role: 'mac', v: 1 }));
  await new Promise((ready) => {
    ws.onmessage = async ({ data }) => {
      const m = JSON.parse(data);
      if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', pub: b64url(raw), sig: await sign(pair.privateKey, 'tr-sig-v1|mac-auth|' + m.nonce) }));
      if (m.t === 'ready') ready();
      if (m.t === 'peer-joined') phones.set(m.peer, m);
      if (m.t !== 'msg') return;
      const send = (body) => ws.send(JSON.stringify({ t: 'msg', to: m.from, body }));
      if (m.body.k === 'pair-req') {
        mac.pairings += 1;
        mac.paired = true;
        send({ k: 'pair-ok', nonce: m.body.nonce, sig: await sign(pair.privateKey, msg.pairOk(id, phones.get(m.from).phoneId, m.body.nonce)) });
      }
      if (m.body.k === 'relay-req') {
        mac.relayAsked += 1;
        const phone = phones.get(m.from);
        const trusted = await verify(phone.pub, m.body.sig, msg.relay(id, phone.phoneId, m.body.nonce, m.body.ts));
        return send(trusted && mac.relay ? { k: 'relay', nonce: m.body.nonce, servers: mac.relay } : { k: 'error', nonce: m.body.nonce, code: 'no-relay' });
      }
      if (m.body.k !== 'offer') return;
      if (!mac.paired) return send({ k: 'error', nonce: m.body.nonce, code: 'not-paired' });
      const { nonce, ts, sdp, sig } = m.body;
      const phone = phones.get(m.from);
      const trusted = await verify(phone.pub, sig, msg.offer(id, phone.phoneId, nonce, ts, await sha256B64(sdp)));
      mac.offers.push({ trusted, sdp, relay: m.body.relay === true });
      const reply = await answer(sdp, m.body.relay === true);
      send({ k: 'answer', nonce, sdp: reply, sig: await sign(pair.privateKey, msg.answer(id, phone.phoneId, nonce, await sha256B64(reply))) });
    };
  });
  await store.putMac({ macId: id, pub: b64url(raw), name: 'Studio', paired: Date.now() });
  mac.stored = async () => (await store.listMacs())[0];
  mac.forget = () => store.removeMac(id);
  /** What the QR code says; `left`: seconds until its code runs out. */
  mac.link = (left = 300) => location.origin + '/#pair=' + b64url(enc.encode(JSON.stringify({
    v: 1, m: id, k: b64url(raw), c: b64url(crypto.getRandomValues(new Uint8Array(16))), n: 'Studio', e: Math.floor(Date.now() / 1000) + left })));
}

const connected = `document.getElementById('viewer').classList.contains('shown')`;
const press = (id) => `document.getElementById('${id}').click()`;
const label = (id) => `document.getElementById('${id}').hidden ? '' : document.getElementById('${id}').textContent`;

test('the local network first, then Tailscale, a direct path, the relay, and the Tailscale page', { timeout: 150_000 }, async (t) => {
  let server = await startServer({ port: 0, log: () => {} });
  const turn = await startTurn();
  let up = true;
  let page;
  try {
    page = await startChrome();
    await page.send('Page.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await page.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/_tr/` });
    await page.wait(`document.readyState === 'complete' && document.getElementById('title').textContent !== ''`);
    await page.evaluate(`(${installMac.toString()})().then(() => { mac.address = '${turn.host}'; })`);
    const leave = async () => {
      await page.evaluate(`document.getElementById('viewer').contentWindow.eval("parent.postMessage({ type: 'tr-disconnect' }, location.origin)")`);
      await page.wait(`!(${connected}) && ${label('primary')} === 'Connect'`);
      await page.evaluate('mac.pc.close(); mac.said.length = 0');
    };
    const shot = async (name) => {
      if (!process.env.WEB_E2E_SHOTS) return;
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(`${process.env.WEB_E2E_SHOTS}/${name}.png`, Buffer.from(data, 'base64'));
    };
    // The page was drawn before it had a Mac.
    await page.evaluate(`window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: document.getElementById('viewer').contentWindow, data: { type: 'tr-disconnect' } }))`);
    await page.wait(`${label('primary')} === 'Connect'`);

    await t.test('the local network is used without waiting, and the others are left alone', async () => {
      await page.evaluate('mac.tailscale = true; mac.internet = true');
      const started = Date.now();
      await page.evaluate(press('primary'));
      await page.wait(connected);
      assert.ok(Date.now() - started < 4500, `took ${Date.now() - started} ms`);
      assert.equal(await page.evaluate('mac.offers.at(-1).trusted'), true);
      assert.equal(await page.evaluate(`mac.said.some((s) => /Tailscale|direct path/.test(s))`), false);
    });

    await t.test('the phone keeps the address of the Mac\'s Tailscale page', async () => {
      await page.wait(`mac.stored().then((m) => m.tailscale === 'https://studio.tail1234.ts.net:7443/')`);
      await leave();
    });

    await t.test('on another network Tailscale is next, and the direct path is left alone', async () => {
      await page.evaluate('mac.direct = false');
      const started = Date.now();
      await page.evaluate(press('primary'));
      await page.wait(`mac.said.some((s) => /Trying Tailscale/.test(s))`);
      await shot('phone-trying-tailscale');
      await page.wait(connected);
      const took = Date.now() - started;
      assert.ok(took >= 800 && took < 2800, `took ${took} ms`);
      assert.equal(await page.evaluate(`mac.said.some((s) => /direct path/.test(s))`), false);
      await leave();
    });

    await t.test('without Tailscale on this device the direct path comes after it', async () => {
      await page.evaluate(`mac.tailscale = 'dead'`);
      const started = Date.now();
      await page.evaluate(press('primary'));
      await page.wait(`mac.said.some((s) => /Trying a direct path/.test(s))`);
      await shot('phone-trying-direct');
      await page.wait(connected);
      const took = Date.now() - started;
      assert.ok(took >= 2800 && took < 5800, `took ${took} ms`);
      const said = await page.evaluate('mac.said');
      assert.ok(said.findIndex((s) => /Trying Tailscale/.test(s)) < said.findIndex((s) => /direct path/.test(s)));
      assert.equal(await page.evaluate('mac.relayAsked'), 0);
      await leave();
    });

    const details = `import('/_tr/remote.js').then(() => document.getElementById('diag').querySelector('.diag-list').textContent)`;

    await t.test('with neither, the relay carries it, and the picture gets it too', async () => {
      assert.equal(turn.stats.allocations, 0);
      await page.evaluate(`mac.direct = false; mac.tailscale = false; mac.internet = false; mac.relayAsked = 0; mac.relay = ${JSON.stringify(turn.servers)}`);
      const started = Date.now();
      await page.evaluate(press('primary'));
      await page.wait(`mac.said.some((s) => /Trying the relay/.test(s))`);
      await shot('phone-trying-relay');
      await page.wait(connected);
      const took = Date.now() - started;
      assert.ok(took >= 5000 && took < 10_000, `took ${took} ms`);
      const offer = await page.evaluate('mac.offers.at(-1)');
      assert.equal(offer.trusted && offer.relay, true);
      // Only the relay's address: this network's own ones didn't work.
      assert.deepEqual([...new Set(offer.sdp.match(/ typ \w+/g))], [' typ relay']);
      assert.ok(turn.stats.toPeer > 0 && turn.stats.fromPeer > 0);
      assert.equal(await page.evaluate(`window.__trRemoteIceServers.filter((s) => s.credential).length`), 1);
      assert.match(await page.evaluate(details), /What each way answered/);
      await leave();
    });

    await t.test('the next time it doesn\'t wait as long, and the local network still goes first', async () => {
      await page.wait(`mac.stored().then((m) => m.lastPath === 'Relay')`);
      let started = Date.now();
      await page.evaluate(press('primary'));
      await page.wait(connected);
      assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
      await leave();
      await page.evaluate('mac.direct = true; mac.relayAsked = 0');
      started = Date.now();
      await page.evaluate(press('primary'));
      await page.wait(connected);
      assert.equal(await page.evaluate('mac.relayAsked'), 0);
      assert.equal(await page.evaluate(`window.__trRemoteIceServers.filter((s) => s.credential).length`), 0);
      await page.wait(`mac.stored().then((m) => m.lastPath && m.lastPath !== 'Relay')`);
      await leave();
    });

    await t.test('a Mac that isn\'t there may wait for its disk password: another one can enter it', async () => {
      const failed = async () => {
        await page.evaluate(`[...document.querySelectorAll('.macRow')].find((b) => b.querySelector('strong').textContent === 'Attic').click()`);
        await page.wait(`/isn't online/.test(document.getElementById('status').textContent)`);
      };
      await page.evaluate(`import('/_tr/store.js').then(async ({ store }) => {
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const { b64url } = await import('/_tr/crypto.js');
        const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
        mac.attic = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))).slice(0, 22);
        await store.putMac({ macId: mac.attic, pub: b64url(raw), name: 'Attic', paired: Date.now() });
      })`);
      await page.evaluate(`window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: document.getElementById('viewer').contentWindow, data: { type: 'tr-disconnect' } }))`);
      await page.wait(`document.querySelectorAll('.macRow').length === 2`);
      // Not known to have one: nothing is offered.
      await failed();
      assert.notEqual(await page.evaluate(label('secondary')), 'Unlock its disk');
      await page.evaluate(press('back'));
      await page.wait(`document.querySelectorAll('.macRow').length === 2 && !document.getElementById('macs').hidden`);
      await page.evaluate(`localStorage.setItem('tailremote.diskCards', JSON.stringify({ [mac.attic]: { name: 'Attic' } }))`);
      await failed();
      assert.equal(await page.evaluate(label('secondary')), 'Unlock its disk');
      assert.match(await page.evaluate(`document.getElementById('status').textContent`), /Another Mac at home can enter it/);
      await shot('phone-disk');
      await page.evaluate(press('secondary'));
      await page.wait(connected);
      // The viewer reads this with its first picture.
      assert.equal(await page.evaluate(`document.getElementById('viewer').contentWindow.sessionStorage.getItem('tailremote.diskUnlockFor') === mac.attic`), true);
      await page.evaluate(`sessionStorage.removeItem('tailremote.diskUnlockFor')`);
      await page.evaluate(`import('/_tr/store.js').then(({ store }) => store.removeMac(mac.attic))`);
      await leave();
    });

    await t.test('nothing works, the relay neither: it says so', async () => {
      await page.evaluate(`mac.direct = false; mac.relay = [{ ...${JSON.stringify(turn.servers[0])}, credential: 'wrong' }]`);
      await page.evaluate(press('primary'));
      await page.wait(`/lets neither a direct connection nor the relay through/.test(document.getElementById('status').textContent)`, 30_000);
      await shot('phone-nothing-works');
      await page.evaluate(`mac.relay = null; mac.said.length = 0; ${press('secondary')}`).catch(() => {});
      await page.evaluate(`window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: document.getElementById('viewer').contentWindow, data: { type: 'tr-disconnect' } }))`);
      await page.wait(`${label('primary')} === 'Connect'`);
    });

    // As scanned: pasted, because the Mac lives in this page and a page load ends it.
    const openLink = async (left) => {
      await page.evaluate(press('more'));
      for (const name of ['Pair another Mac', 'Paste a link']) {
        const button = `[...document.querySelectorAll('#sheetBody button')].find((b) => b.textContent === '${name}')`;
        await page.wait(`Boolean(${button})`);
        await page.evaluate(`${button}.click()`);
      }
      await page.evaluate(`document.querySelector('#sheetBody input').value = mac.link(${left}); document.querySelector('#sheetBody form').requestSubmit()`);
    };

    await t.test('the Mac\'s code connects a paired phone at once, also when it is an old one', async () => {
      await page.evaluate('mac.direct = true; mac.tailscale = false');
      for (const left of [300, -60]) {
        await openLink(left);
        await page.wait(connected);
        assert.equal(await page.evaluate('mac.pairings'), 0);
        await leave();
      }
    });

    await t.test('a phone the Mac has removed pairs again with the same code', async () => {
      await page.evaluate('mac.paired = false');
      await openLink(300);
      await page.wait(`document.getElementById('title').textContent === 'Studio is paired'`);
      assert.equal(await page.evaluate('mac.pairings'), 1);
      await page.evaluate(press('primary'));
      await page.wait(connected);
      // Pairing starts anew; the address is asked for again once connected.
      await page.wait(`mac.stored().then((m) => Boolean(m.tailscale))`);
      await leave();
      await page.evaluate('mac.paired = false');
      await openLink(-60);
      await page.wait(`/has expired/.test(document.getElementById('status').textContent)`);
      await page.evaluate(`mac.paired = true; ${press('back')}`);
      await page.wait(`${label('primary')} === 'Connect'`);
    });

    await t.test('with the signaling server gone the page offers Tailscale instead', async () => {
      await server.close();
      up = false;
      await page.evaluate(press('primary'));
      await page.wait(`${label('primary')} === 'Open over Tailscale'`, 20_000);
      assert.equal(await page.evaluate(label('secondary')), 'Try again');
      await shot('phone-server-gone');
    });

    await t.test('opening the page from the code: a paired phone connects, a new one pairs', async () => {
      server = await startServer({ port: server.port, log: () => {} });
      up = true;
      const link = await page.evaluate('mac.link()');
      const open = async () => {
        await page.send('Page.navigate', { url: 'about:blank' });
        await page.send('Page.navigate', { url: link });
        await page.wait(`location.pathname === '/_tr/' && location.hash === '' && /Studio$/.test(document.getElementById('title')?.textContent)`);
        return page.evaluate(`document.getElementById('title').textContent`);
      };
      assert.match(await open(), /^(Connecting|Couldn't connect) to Studio$/);
      await page.evaluate(`import('/_tr/store.js').then(({ store }) => store.listMacs().then((macs) => store.removeMac(macs[0].macId)))`);
      assert.match(await open(), /^(Pairing|Couldn't pair) with Studio$/);
    });
  } finally {
    await page?.close();
    turn.close();
    if (up) await server.close();
  }
});

// The whole test on one machine: the real phone page in Chrome (opened as a
// file, as on the phone), a local broker and the real TailRTC helper.
// Needs out/peer (./build-peer.sh) and Chrome (WEB_E2E_CHROME).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startChrome } from '../../../tests/helpers/chrome.mjs';
import { toMac } from '../lib/envelope.js';
import { isPrivate } from '../lib/net.js';
import { newSetup, phonePage } from '../lib/setup.mjs';
import { startServer } from '../../../signaling/server.mjs';
import { serve } from '../mac.mjs';
import http from 'node:http';
import { startBroker } from './broker.mjs';

const peerBin = fileURLToPath(new URL('../out/peer', import.meta.url));
const lan = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address || '127.0.0.1';
const dead = { name: '坏的', url: 'ws://127.0.0.1:9/mqtt' };

test('phone page', { timeout: 180000 }, async (t) => {
  const broker = await startBroker();
  const dir = await mkdtemp(path.join(tmpdir(), 'cn-p2p-'));
  const chrome = await startChrome();
  const setup = await newSetup();
  const good = { name: '本地', url: broker.url };
  const logs = [], reports = [];
  // Stands in for a site behind Cloudflare; the worker is the real signaling server, run here.
  const site = http.createServer((_, res) => res.writeHead(200, { 'access-control-allow-origin': '*' }).end('h=x\nloc=SG\n'));
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const plain = [`http://127.0.0.1:${site.address().port}/cdn-cgi/trace`, 'http://127.0.0.1:9/'];
  const control = 'http://127.0.0.1:9/';
  const worker = await startServer({ port: 0, log: () => {} });
  const signal = `ws://127.0.0.1:${worker.port}/v1/ws`;
  const run = async (brokers, signal = '') => {
    const file = path.join(dir, 'page.html');
    await writeFile(file, await phonePage({ ...setup }, { brokers, stun: [], signal, plain, control }).then((h) => h.replace('startPage(SETUP)', 'startPage({ ...SETUP, timing: { holdMs: 3000, askMs: 1000, connectMs: 8000 } })')));
    await chrome.send('Page.navigate', { url: pathToFileURL(file).href });
    await chrome.wait("document.readyState === 'complete' && !!document.getElementById('wifi').onclick");
    await chrome.evaluate("window.testResult = null; document.getElementById('wifi').click()");
    await chrome.wait('!!window.testResult', 60000);
    return chrome.evaluate('window.testResult');
  };
  const mac = (hosts) => serve(setup, { brokers: [dead, good], peerBin, stun: [], hosts, log: (l) => logs.push(l), onReport: (r) => reports.push(r) });
  try {
    await t.test('finds the Mac through the broker and passes data both ways', async () => {
      const server = await mac([lan]);
      // Someone else writing on the same topic all the while.
      const noise = setInterval(() => broker.deliver(toMac(setup.cfg.topic), 'junk'), 500);
      const r = await run([dead, good]);
      clearInterval(noise);
      assert.equal(r.code, isPrivate(lan) ? 'lan' : 'direct-ok', r.lines.join('\n'));
      assert.match(r.lines.join('\n'), /坏的 不通.*本地 通/);
      assert.match(r.lines.join('\n'), /双向传数据：✓/);
      assert.ok(r.sent);
      assert.equal(reports.length, 1);
      assert.match(reports[0], /^结论：/);
      assert.ok(logs.some((l) => l.startsWith('✓ 直连打通')), logs.join('\n'));
      assert.ok(server.dropped.get('not ours') > 0);
      assert.ok(broker.seen.every((m) => !/v=0|candidate|结论/.test(m.text)), 'nothing readable on the broker');
      console.log(r.lines.join('\n') + '\n--\n' + logs.join('\n'));
      server.stop();
    });
    await t.test('still tests the direct connection when only the present server works', async () => {
      const server = await serve(setup, { brokers: [{ name: '现在的', url: signal, worker: true }], peerBin, stun: [], hosts: [lan], log: () => {}, onReport: (r) => reports.push(r) });
      const before = reports.length;
      const r = await run([dead], signal);
      assert.match(r.lines.join('\n'), /经 现在的 Cloudflare 网址 找到/);
      assert.match(r.lines[1], /公共消息服务器 0\/1 台能用；现在的 Cloudflare 网址能用/);
      assert.match(r.code, /^(lan|direct-ok)$/);
      assert.equal(reports.length, before + 1);
      server.stop();
    });
    await t.test('a present server that can\'t be reached doesn\'t stop the rest', async () => {
      const server = await mac([lan]);
      const r = await run([good], 'ws://127.0.0.1:9/v1/ws');
      assert.match(r.lines[1], /1\/1 台能用；现在的 Cloudflare 网址不通/);
      assert.match(r.code, /^(lan|direct-ok)$/);
      server.stop();
    });
    await t.test('tells a server that works from a Mac that isn\'t there', async () => {
      const r = await run([dead], signal);
      assert.equal(r.failedAt, 'signal');
      assert.match(r.verdict, /能连上，但 Mac 不在那里/);
    });
    await t.test('says so when the broker is out of reach', async () => {
      const r = await run([dead]);
      assert.equal(r.failedAt, 'signal');
      assert.match(r.lines[1], /^牵线对比：公共消息服务器 0\/1 台能用；现在的 Cloudflare 网址没测；普通域名的 Cloudflare 1\/2 个能用$/);
      assert.match(r.lines.join('\n'), /它看到你在 SG/);
      assert.equal(r.sent, false);
    });
    await t.test('says so when the Mac doesn\'t answer', async () => {
      const r = await run([good]);
      assert.equal(r.failedAt, 'mac');
      assert.match(r.verdict, /能牵线，但没碰到 Mac/);
    });
    await t.test('says the same when the Mac waits on a machine that isn\'t linked', async () => {
      const elsewhere = await startBroker();
      const server = await serve(setup, { brokers: [{ name: '别处', url: elsewhere.url }], peerBin, stun: [], log: () => {} });
      const r = await run([good]);
      assert.equal(r.failedAt, 'mac');
      server.stop();
      elsewhere.close();
    });
    await t.test('says so when only the direct connection fails', async () => {
      const server = await mac(['198.51.100.1']);
      const r = await run([good]);
      assert.equal(r.failedAt, 'direct', r.lines.join('\n'));
      assert.match(reports.at(-1), /需要中转/);
      server.stop();
    });
  } finally {
    await chrome.close();
    broker.close();
    site.close();
    await worker.close();
    await rm(dir, { recursive: true, force: true });
  }
});

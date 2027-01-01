import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesk, makeOffer, makeReport, readReply, seal, toMac, toPhone, unseal, WINDOW_MS } from '../lib/envelope.js';
import { mqttConnect, mqttPacket, mqttParser, mqttPublished, mqttString } from '../lib/mqtt.js';
import { isTailscale, maskIp, pathKind, rankIPv6Last, stripTailscale } from '../lib/net.js';
import { importPrivate, newSetup, phonePage } from '../lib/setup.mjs';
import { checkBroker } from '../mac.mjs';
import { startBroker } from './broker.mjs';

async function parties(extra = {}) {
  const setup = await newSetup();
  const mac = await importPrivate(setup.macKey);
  const phone = await importPrivate(setup.phoneKey);
  const calls = [], reports = [];
  let time = Date.now();
  const desk = createDesk(setup.cfg, mac, { answer: async (sdp) => { calls.push(sdp); return 'ANSWER for ' + sdp; }, onReport: (t) => reports.push(t), now: () => time, ...extra });
  return { ...setup, mac, phone, desk, calls, reports, tick: (ms) => { time += ms; }, now: () => time };
}

test('MQTT packets survive any split of the stream', () => {
  const text = 'x'.repeat(20000);
  const stream = [...mqttPacket(0x20, [0, 0]), ...mqttPacket(0x30, mqttString('a/中'), new TextEncoder().encode(text)), ...mqttPacket(0xd0)];
  for (const size of [1, 7, 4096, stream.length]) {
    const got = [];
    const push = mqttParser((h, b) => got.push([h, b]));
    for (let i = 0; i < stream.length; i += size) push(Uint8Array.from(stream.slice(i, i + size)));
    assert.deepEqual(got.map(([h]) => h), [0x20, 0x30, 0xd0]);
    assert.deepEqual(mqttPublished(...got[1]), { topic: 'a/中', retained: false, text });
  }
  assert.throws(() => mqttParser(() => {}, 100)(Uint8Array.from([0x30, 0xff, 0x7f])), /too big/);
  assert.throws(() => mqttParser(() => {})(Uint8Array.from([0x30, 0x80, 0x80, 0x80, 0x80, 1])), /bad length/);
});

test('offer and answer go round; the phone accepts only the Mac\'s own answer', async () => {
  const p = await parties();
  const offer = await makeOffer(p.cfg, p.phone, 'v=0 offer', undefined, p.now());
  const r = await p.desk(offer.wire);
  assert.equal(r.verdict, 'answered');
  assert.equal(r.reply.topic, toPhone(p.cfg.topic, offer.nonce));
  assert.deepEqual(await readReply(p.cfg, offer.nonce, r.reply.wire), { sdp: 'ANSWER for v=0 offer' });
  assert.ok(!offer.wire.includes('v=0') && !atob(offer.wire.replace(/-/g, '+').replace(/_/g, '/')).includes('offer'));
  // Someone with the phone page (so with the encryption key) can't play the Mac.
  const topic = toPhone(p.cfg.topic, offer.nonce);
  const real = await unseal(p.cfg.key, topic, r.reply.wire);
  assert.equal(await readReply(p.cfg, offer.nonce, await seal(p.cfg.key, topic, { ...real, sdp: 'mine' })), null);
  // Nor can an answer to one offer be passed off as the answer to another.
  const other = 'A'.repeat(24);
  assert.equal(await readReply(p.cfg, other, r.reply.wire), null);
  assert.equal(await readReply(p.cfg, other, await seal(p.cfg.key, toPhone(p.cfg.topic, other), { ...real, nonce: other })), null);
});

test('the Mac drops junk, strangers, changed and repeated messages without a session', async () => {
  const p = await parties({ burst: 1000 });
  const stranger = await newSetup();
  const good = await makeOffer(p.cfg, p.phone, 'v=0', undefined, p.now());
  const wrongKey = { ...p.cfg, key: stranger.cfg.key };
  const flipped = good.wire.slice(0, 40) + (good.wire[40] === 'A' ? 'B' : 'A') + good.wire.slice(41);
  for (const junk of ['', 'hello', '{}', '中文', 'A'.repeat(60000), flipped, (await makeOffer(wrongKey, p.phone, 'v=0')).wire]) {
    assert.deepEqual(await p.desk(junk), { verdict: 'not ours' });
  }
  // Has the encryption key but not the phone's signing key.
  const forged = await makeOffer(p.cfg, await importPrivate(stranger.phoneKey), 'v=0', undefined, p.now());
  assert.deepEqual(await p.desk(forged.wire), { verdict: 'bad signature' });
  const clear = await unseal(p.cfg.key, toMac(p.cfg.topic), good.wire);
  assert.deepEqual(await p.desk(await seal(p.cfg.key, toMac(p.cfg.topic), { ...clear, sdp: 'v=0 changed' })), { verdict: 'bad signature' });
  assert.equal(p.calls.length, 0);

  assert.equal((await p.desk(good.wire)).verdict, 'answered');
  const again = await p.desk(good.wire);
  assert.equal(again.verdict, 'repeated');
  assert.equal(p.calls.length, 1, 'a repeated offer starts nothing new');
  for (let i = 0; i < 11; i++) await p.desk(good.wire);
  assert.deepEqual(await p.desk(good.wire), { verdict: 'replay' });
  // Recorded and sent again much later, when its number is long forgotten.
  p.tick(3 * WINDOW_MS);
  const late = await p.desk(good.wire);
  assert.equal(late.verdict, 'clock');
  assert.equal(p.calls.length, 1);
});

test('wrong clock, too soon, too many, expired, and reports', async () => {
  const p = await parties({ burst: 5, perSecond: 1 });
  const off = await makeOffer(p.cfg, p.phone, 'v=0', undefined, p.now() - WINDOW_MS - 1000);
  const r = await p.desk(off.wire);
  assert.deepEqual(await readReply(p.cfg, off.nonce, r.reply.wire), { error: 'clock' });
  assert.equal((await p.desk((await makeOffer(p.cfg, p.phone, 'a', undefined, p.now())).wire)).verdict, 'answered');
  assert.equal((await p.desk((await makeOffer(p.cfg, p.phone, 'b', undefined, p.now())).wire)).verdict, 'busy');
  const report = await makeReport(p.cfg, p.phone, '结论：成功', undefined, p.now());
  assert.equal((await p.desk(report)).verdict, 'report');
  assert.equal((await p.desk(report)).verdict, 'replay');
  assert.deepEqual(p.reports, ['结论：成功']);
  assert.deepEqual(await p.desk('junk'), { verdict: 'flood' });
  p.tick(8 * 86400e3);
  assert.deepEqual(await p.desk('junk'), { verdict: 'expired' });
});

test('addresses', () => {
  assert.ok(isTailscale('100.101.1.2') && isTailscale('fd7a:115c:a1e0::1') && !isTailscale('100.20.1.2') && !isTailscale('101.101.1.2'));
  assert.equal(maskIp('203.0.113.7'), '203.0.x.x');
  assert.equal(maskIp('2408:8456:1:2::3'), '2408:8456:…');
  const c = (ip) => `a=candidate:1 1 udp 2122260223 ${ip} 5000 typ host`;
  assert.equal(stripTailscale(['v=0', c('100.100.1.1'), c('192.168.1.2')].join('\r\n')), ['v=0', c('192.168.1.2')].join('\r\n'));
  assert.match(rankIPv6Last(c('2001:db8::1')), / 1685921535 2001:db8::1 /);
  assert.equal(rankIPv6Last(c('192.168.1.2')), c('192.168.1.2'));
  const pub = { address: '203.0.113.7', candidateType: 'srflx' };
  assert.equal(pathKind({ address: '100.70.0.1' }, pub, '198.51.100.9'), 'direct');
  assert.equal(pathKind({}, { address: '100.101.1.2' }), 'tailscale');
  assert.equal(pathKind({}, { address: '192.168.1.5' }), 'lan');
  assert.equal(pathKind({}, {}, '192.168.1.5'), 'lan');
  assert.equal(pathKind({}, {}), 'unknown');
  assert.equal(pathKind({ candidateType: 'relay' }, pub), 'relay');
});

test('the Mac\'s own check: passes on a working broker, names the step that fails', async () => {
  const broker = await startBroker();
  const steps = [];
  assert.equal(await checkBroker(broker.url, (ok, t) => steps.push([ok, t])), true);
  assert.ok(steps.every(([ok]) => ok) && /自己发/.test(steps.at(-1)[1]));
  broker.close();
  const closed = [];
  assert.equal(await checkBroker(broker.url, (ok, t) => closed.push([ok, t])), false);
  assert.match(closed.at(-1)[1], /^登录 MQTT/);
  const strict = await startBroker({ refuse: 5 });
  await assert.rejects(mqttConnect(strict.url), (e) => e.stage === 'login' && /code 5/.test(e.message));
  strict.close();
});

test('the phone page holds the phone\'s key, never the Mac\'s', async () => {
  const setup = await newSetup();
  const html = await phonePage(setup, { brokers: [], stun: [] });
  assert.ok(html.includes(setup.phoneKey.d) && !html.includes(setup.macKey.d));
  assert.doesNotMatch(html, /\b(src|href)=|^import |^export /m);
});

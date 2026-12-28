import test from 'node:test';
import assert from 'node:assert/strict';
import { splitRunning, filterInstalled, filterRunning, keepsPlace, windowPlace } from '../web/app-manager.js';

const running = [
  { pid: 1, name: 'Safari', bundleID: 'com.apple.Safari', windows: [
    { id: 10, title: 'Apple', display: 'virtual' },
    { id: 11, title: 'GitHub - tailremote', display: 'abc' },
  ] },
  { pid: 2, name: 'Notes', bundleID: 'com.apple.Notes', windows: [{ id: 20, title: 'Groceries', minimized: true }] },
  { pid: 3, name: 'Music', bundleID: 'com.apple.Music', windows: [] },
];

test('windowPlace tells here, elsewhere and minimized apart', () => {
  assert.equal(windowPlace({ display: 'virtual' }, 'virtual'), 'here');
  assert.equal(windowPlace({ display: 'abc' }, 'virtual'), 'elsewhere');
  assert.equal(windowPlace({}, 'virtual'), 'elsewhere');
  assert.equal(windowPlace({ display: 'virtual', minimized: true }, 'virtual'), 'minimized');
});

test('empty query keeps every running app', () => {
  assert.equal(filterRunning(running, '  ').length, 3);
});

test('app name match keeps all of its windows', () => {
  const out = filterRunning(running, 'safari');
  assert.equal(out.length, 1);
  assert.equal(out[0].windows.length, 2);
});

test('window title match keeps only matching windows', () => {
  const out = filterRunning(running, 'github');
  assert.deepEqual(out.map((a) => a.name), ['Safari']);
  assert.deepEqual(out[0].windows.map((w) => w.id), [11]);
});

test('installed apps filter by name and bundle id', () => {
  const apps = [{ name: 'Terminal', bundleID: 'com.apple.Terminal' }, { name: '备忘录', bundleID: 'com.apple.Notes' }];
  assert.deepEqual(filterInstalled(apps, 'term').map((a) => a.name), ['Terminal']);
  assert.deepEqual(filterInstalled(apps, 'notes').map((a) => a.name), ['备忘录']);
  assert.deepEqual(filterInstalled(apps, '备忘').map((a) => a.name), ['备忘录']);
});

test('windows in another desktop get their own place', () => {
  assert.equal(windowPlace({ display: 'virtual', otherSpace: true }, 'virtual'), 'otherSpace');
});

test('pinyin from the host matches full spelling and initials', () => {
  const apps = [{ name: '备忘录', bundleID: 'com.apple.Notes', pinyin: 'beiwanglu bwl' }, { name: 'Safari', bundleID: 'com.apple.Safari', pinyin: '' }];
  assert.deepEqual(filterInstalled(apps, 'bwl').map((a) => a.name), ['备忘录']);
  assert.deepEqual(filterInstalled(apps, 'beiwang').map((a) => a.name), ['备忘录']);
  assert.deepEqual(filterInstalled(apps, 'bei wang').map((a) => a.name), ['备忘录']);
  const running = [{ pid: 1, name: '微信', bundleID: 'com.tencent.xinWeChat', pinyin: 'weixin wx',
    windows: [{ id: 1, title: '图片和视频', pinyin: 'tupianheshipin tphsp' }, { id: 2, title: '聊天', pinyin: 'liaotian lt' }] }];
  assert.deepEqual(filterRunning(running, 'tphsp')[0].windows.map((w) => w.id), [1]);
  assert.equal(filterRunning(running, 'wx')[0].windows.length, 2);
});

test('apps without windows are kept apart as background apps', () => {
  const apps = [
    { name: 'Safari', windows: [{ id: 1 }] },
    { name: 'Music', windows: [] },
    { name: 'Agent' },
  ];
  const { withWindows, background } = splitRunning(apps);
  assert.deepEqual(withWindows.map((a) => a.name), ['Safari']);
  assert.deepEqual(background.map((a) => a.name), ['Music', 'Agent']);
  assert.deepEqual(splitRunning(null), { withWindows: [], background: [] });
});

test('on a computer a window that is on this display already keeps its place', () => {
  assert.equal(keepsPlace({ display: 'abc' }, 'abc', false), true);
  assert.equal(keepsPlace({ display: 'abc', minimized: true }, 'abc', false), true);
  assert.equal(keepsPlace({ display: 'def' }, 'abc', false), false);
  assert.equal(keepsPlace({}, undefined, false), false);
  // A phone fills its screen with the window.
  assert.equal(keepsPlace({ display: 'abc' }, 'abc', true), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { filterInstalled, filterRunning, windowPlace } from '../web/app-manager.js';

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

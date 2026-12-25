import test from 'node:test';
import assert from 'node:assert/strict';
import { readHoldKeyPrefs, writeHoldKeyPrefs, installHoldKey, holdKeyLabel } from '../web/hold-key.js';

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
}

test('hold key is off by default and holds fn', () => {
  assert.deepEqual(readHoldKeyPrefs(memoryStorage()), { enabled: false, code: 'Fn' });
});

test('hold key prefs keep a known key and drop an unknown one', () => {
  const storage = memoryStorage();
  writeHoldKeyPrefs({ enabled: true, code: 'ControlRight' }, storage);
  assert.deepEqual(readHoldKeyPrefs(storage), { enabled: true, code: 'ControlRight' });
  writeHoldKeyPrefs({ enabled: true, code: 'KeyQ' }, storage);
  assert.equal(readHoldKeyPrefs(storage).code, 'Fn');
  assert.equal(holdKeyLabel('F13'), 'F13');
  assert.equal(holdKeyLabel('Fn'), 'holdKey.fn');
});

test('the button holds the key from finger down to finger up', () => {
  const handlers = {};
  const classes = new Set();
  const button = {
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    setPointerCapture() {},
    setAttribute() {},
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
  };
  const sent = [];
  installHoldKey(button, { keyHold: (code, down) => sent.push([code, down]), getCode: () => 'Fn' });
  const fire = (type, e = {}) => handlers[type].forEach((fn) => fn({ pointerId: 1, preventDefault() {}, stopPropagation() {}, ...e }));
  fire('pointerdown');
  assert.deepEqual(sent, [['Fn', true]]);
  assert.ok(classes.has('held'));
  fire('pointerdown');
  assert.equal(sent.length, 1);
  fire('pointerup', { pointerId: 2 });
  assert.equal(sent.length, 1);
  fire('pointerup');
  assert.deepEqual(sent, [['Fn', true], ['Fn', false]]);
  fire('lostpointercapture');
  assert.equal(sent.length, 2);
  assert.ok(!classes.has('held'));
});

test('with press, the button uses that key press and lets go of it on lift', () => {
  const handlers = {};
  const button = {
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    setAttribute() {},
    classList: { add() {}, remove() {} },
  };
  const log = [];
  installHoldKey(button, {
    keyHold: () => log.push('hold'),
    getCode: () => 'ArrowUp',
    press: (code) => { log.push('down ' + code); return () => log.push('up'); },
  });
  const fire = (type, e = {}) => handlers[type].forEach((fn) => fn({ pointerId: 1, detail: 1, preventDefault() {}, stopPropagation() {}, ...e }));
  fire('pointerdown');
  fire('pointerup');
  fire('click');
  assert.deepEqual(log, ['down ArrowUp', 'up']);
  // A screen reader's click, with no pointer.
  fire('click', { detail: 0 });
  assert.deepEqual(log, ['down ArrowUp', 'up', 'down ArrowUp', 'up']);
});

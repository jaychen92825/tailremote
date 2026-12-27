// A paste into the phone's keyboard goes onto the Mac's clipboard and is
// pasted there with Cmd+V; with clipboard sync off it is typed as text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installSoftKeyboard } from '../web/input-soft-keyboard.js';
import { setClipboardSyncEnabled } from '../web/clipboard-data.js';

function field() {
  const listeners = new Map();
  return {
    value: '\u200b',
    addEventListener(name, fn) { listeners.set(name, fn); },
    setSelectionRange() {},
    focus() {},
    blur() {},
    fire(name, extra = {}) {
      let prevented = false;
      listeners.get(name)?.({ cancelable: true, preventDefault() { prevented = true; }, ...extra });
      return prevented;
    },
  };
}

function setup(t, { mod = 'MetaLeft', latched = new Set() } = {}) {
  const store = new Map();
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)),
  } });
  t.after(() => (prev ? Object.defineProperty(globalThis, 'localStorage', prev) : delete globalThis.localStorage));
  const kb = field();
  const sent = [], keys = [], pastes = [], taps = [];
  installSoftKeyboard({
    stage: { focus() {} }, softKeyboard: kb, latched, modifiers: () => (latched.size ? 8 : 0),
    send: (m) => sent.push(m), transmit: (m) => sent.push(m),
    emitKey: (action, code) => keys.push([action, code]), enqueue: (fn) => fn(),
    paste: async (command, payloadPromise) => { pastes.push(await payloadPromise); command(); },
    keyTap: (code) => { taps.push(code); latched.clear(); }, clearLatched() {}, consumeLatched: () => [], releaseLatchedCodes() {},
    onBeforePaste: () => true, onRemoteClipboardAction() {}, pasteModifier: () => mod,
  });
  return { kb, sent, keys, pastes, taps };
}

const clipboardEvent = (text) => ({
  clipboardData: { files: [], items: [], getData: (type) => (type === 'text/plain' ? text : '') },
});

test('a paste event puts the text on the Mac and presses Cmd+V', async (t) => {
  const f = setup(t);
  const prevented = f.kb.fire('paste', clipboardEvent('line one\nline two'));
  await new Promise((ok) => setTimeout(ok, 0));
  assert.equal(prevented, true);
  assert.deepEqual(f.pastes, [{ kind: 'text', text: 'line one\nline two' }]);
  assert.deepEqual(f.keys, [['down', 'MetaLeft'], ['down', 'KeyV'], ['up', 'KeyV'], ['up', 'MetaLeft']]);
  assert.deepEqual(f.sent, []);
});

test('an insertFromPaste input without a paste event goes the same way (Ctrl+V off a Mac)', async (t) => {
  const f = setup(t, { mod: 'ControlLeft' });
  f.kb.value = '\u200bhello';
  f.kb.fire('input', { inputType: 'insertFromPaste', isComposing: false });
  await new Promise((ok) => setTimeout(ok, 0));
  assert.deepEqual(f.pastes, [{ kind: 'text', text: 'hello' }]);
  assert.deepEqual(f.keys.map(([, c]) => c), ['ControlLeft', 'KeyV', 'KeyV', 'ControlLeft']);
  assert.equal(f.kb.value, '\u200b');
});

test('with clipboard sync off a paste is typed as text', async (t) => {
  const f = setup(t);
  setClipboardSyncEnabled(false);
  const prevented = f.kb.fire('paste', clipboardEvent('hi'));
  assert.equal(prevented, false);
  f.kb.value = '\u200bhi';
  f.kb.fire('input', { inputType: 'insertFromPaste', isComposing: false });
  assert.deepEqual(f.pastes, []);
  assert.deepEqual(f.sent, [{ type: 'text', text: 'hi' }]);
});

test('with Command waiting, the first letter of a pinyin word is the shortcut', (t) => {
  const f = setup(t, { latched: new Set(['MetaLeft']) });
  f.kb.fire('compositionstart');
  f.kb.value = '\u200ba';
  f.kb.fire('input', { inputType: 'insertCompositionText', isComposing: true, data: 'a' });
  assert.deepEqual(f.taps, ['KeyA']);
  assert.equal(f.kb.value, '\u200b');
  // What the keyboard makes of the dropped word is not typed.
  f.kb.value = '\u200b啊';
  f.kb.fire('input', { inputType: 'insertFromComposition', isComposing: false, data: '啊' });
  f.kb.fire('compositionend');
  assert.deepEqual(f.sent, []);
  // Without a modifier the word is composed as always.
  f.kb.fire('compositionstart');
  f.kb.value = '\u200bn';
  f.kb.fire('input', { inputType: 'insertCompositionText', isComposing: true, data: 'n' });
  assert.deepEqual(f.taps, ['KeyA']);
});

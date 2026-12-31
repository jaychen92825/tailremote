import { localStore } from './api.js';
import { t } from './i18n.js';

// What the fingers do on the picture, for the input mode in use. Shown once
// when a mode is first used, and from More at any time.
const TOLD_KEY = 'tailremote.gesturesTold';
const toldKey = (mode) => (mode === 'touchscreen' ? TOLD_KEY : `${TOLD_KEY}.${mode}`);

const LISTS = {
  touchscreen: ['tap', 'swipe', 'hold', 'holdDrag', 'twoTap', 'pinchMac', 'three'],
  mouse: ['move', 'tapCursor', 'holdDrag', 'twoTapCursor', 'twoSwipe', 'pinch', 'three'],
  direct: ['tap', 'pan', 'holdDrag', 'twoTapHere', 'twoSwipe', 'pinch', 'three'],
};

/** [gesture, what it does] text keys. The Mac's own gestures need a Mac. */
export function gestureRows(mode, mac) {
  return (LISTS[mode] || LISTS.mouse)
    .filter((id) => mac || id !== 'three')
    .map((id) => (id === 'pinchMac' && !mac ? 'pinch' : id))
    .map((id) => ['gesture.' + id, 'gesture.' + id + '.does']);
}

export function installGestureCard({ viewer, getMode, isMac, closeOthers = () => {}, storage = localStore() }) {
  let card = null;

  function close() {
    card?.remove();
    card = null;
    document.removeEventListener('keydown', onKey, true);
  }
  function onKey(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  }
  function noteTold() {
    try { storage?.setItem(toldKey(getMode()), '1'); } catch {}
  }

  function open() {
    close();
    closeOthers();
    noteTold();
    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    card = el('div');
    card.id = 'gestureCard';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', t('gesture.title'));
    const box = el('div', 'gestureBox');
    box.append(el('h2', '', t('gesture.title')));
    const list = el('dl');
    for (const [name, does] of gestureRows(getMode(), isMac())) {
      list.append(el('dt', '', t(name)), el('dd', '', t(does)));
    }
    box.append(list);
    const done = el('button', 'gestureDone', t('gesture.ok'));
    done.type = 'button';
    done.onclick = close;
    box.append(done);
    card.append(box);
    // A tap beside the card closes it, and doesn't reach the Mac.
    card.addEventListener('click', (e) => { if (e.target === card) close(); });
    viewer.append(card);
    document.addEventListener('keydown', onKey, true);
    done.focus({ preventScroll: true });
  }

  return {
    open,
    close,
    get isOpen() { return Boolean(card); },
    /** The first time in this mode only. */
    openOnce() {
      let told = true;
      try { told = !storage || storage.getItem(toldKey(getMode())) === '1'; } catch {}
      if (told) return false;
      open();
      return true;
    },
  };
}

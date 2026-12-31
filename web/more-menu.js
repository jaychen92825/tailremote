// The More menu in the toolbar. Phones and tablets move their less used
// buttons into it (mobile-ui.js); on a computer it holds what the toolbar has
// no room for: the Mac's apps and windows, the microphone, and shortcuts. Its
// user can arrange that (toolbar-layout.js), so any of them may stand in the
// toolbar or on the picture instead.

import { noteDismissTap } from './dismiss-tap.js';
import { installHoldKey } from './hold-key.js';
import { onLanguageChange, t } from './i18n.js';
import { shortcutIconSvg } from './shortcut-settings.js';
import {
  readShortcuts, shortcutIcon, shortcutLabel, shortcutName, shortcutRepeats, shortcutSlides, writeShortcuts,
} from './shortcuts.js';
import { installToolbarLayout } from './toolbar-layout.js';

// How far the pointer moves on the held app switcher item for the next app.
const SLIDE_STEP = 34;

/**
 * Opens and closes the menu under its button: a choice, a tap elsewhere,
 * Escape or a panel that opens closes it. `onOpen` runs just before it shows,
 * `onClose` after it is gone. A tap on what `holds` says yes to keeps it open.
 */
export function installMorePopup({ wrap, button, menu, closePanel, onOpen = () => {}, onClose = () => {}, holds = () => false, getLink = () => null }) {
  // How the Mac is reached right now, above everything else.
  const link = document.createElement('p');
  link.className = 'moreLink';
  menu.prepend(link);
  let linkTimer = 0;
  const showLink = () => {
    const now = getLink();
    link.hidden = !now;
    if (!now) return;
    link.dataset.level = now.level;
    link.textContent = now.text;
  };
  const setOpen = (open) => {
    if (open === !menu.hidden) return;
    clearInterval(linkTimer);
    if (open) {
      onOpen();
      showLink();
      linkTimer = setInterval(showLink, 1000);
    }
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (!open) onClose();
  };
  const items = () => [...menu.querySelectorAll('button')].filter((b) => !b.disabled && b.getClientRects().length);
  button.onclick = (e) => {
    e.stopPropagation();
    const opening = menu.hidden;
    // One pop-up at a time: More closes an open panel (display, stream,
    // apps, update), and a panel opening closes More.
    if (opening) closePanel?.();
    setOpen(opening);
    // Opened with the keyboard: go on with the keyboard.
    if (opening && e.detail === 0) items()[0]?.focus();
  };
  globalThis.addEventListener?.('tailremote:panelopen', () => setOpen(false));
  // Close after a choice (the button still does its own thing) and on any
  // tap elsewhere.
  menu.addEventListener('click', () => setTimeout(() => setOpen(false), 0));
  document.addEventListener('pointerdown', (e) => {
    if (menu.hidden || wrap.contains(e.target) || holds(e.target)) return;
    noteDismissTap(e);
    setOpen(false);
  }, true);
  wrap.addEventListener('keydown', (e) => {
    if (menu.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // the toolbar would hide as well
      setOpen(false);
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const list = items();
    const at = list.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : at < 0 && step < 0 ? list.length - 1 : at + step;
    list[(next + list.length) % list.length]?.focus();
  });
  return { close: () => setOpen(false) };
}

/** The menu on a computer. `refresh` when it is known what is on the other end. */
export function installComputerMore({ input, getLink, getHost, isWatching = () => false, openApps, closePanel, restoreStageFocus, showToast = () => {} }) {
  const $ = (id) => document.getElementById(id);
  const toolbar = $('toolbar');
  const wrap = $('moreWrap');
  const button = $('moreButton');
  const menu = $('moreMenu');
  const appsButton = $('appsButton');
  for (const node of [wrap, appsButton, $('micButton')]) node.classList.remove('touch-only');
  // The menu as a whole is hidden while there is no Mac on the other end.
  wrap.hidden = true;
  const group = () => {
    const section = document.createElement('div');
    section.className = 'moreGroup';
    section.setAttribute('role', 'group');
    menu.append(section);
    return section;
  };

  const hint = document.createElement('p');
  hint.className = 'moreHint';
  hint.hidden = true;
  menu.append(hint);
  const main = group();
  // From More, that is the button the panel belongs to: the item itself is
  // gone by the time the panel shows.
  appsButton.onclick = () => openApps(menu.contains(appsButton) ? button : appsButton);

  const keys = group();
  const heading = document.createElement('div');
  heading.className = 'moreGroupLabel';
  const rows = document.createElement('div');
  rows.className = 'moreGroup';
  keys.append(heading, rows);

  const setup = group();
  const edit = item('edit');
  edit.onclick = () => openApps(button, 'shortcuts');
  const arrange = item('arrange');
  arrange.onclick = (e) => {
    e.stopPropagation(); // the menu stays: it is where buttons come from
    setArranging(true);
  };
  const disk = $('diskButton');
  const give = $('giveControlButton');
  const switchMac = $('switchMacButton');
  for (const node of [disk, give, switchMac]) node.setAttribute('role', 'menuitem');
  setup.append(edit, arrange, give, switchMac, disk);
  const done = document.createElement('button');
  done.id = 'arrangeDone';
  done.type = 'button';
  done.hidden = true;
  done.onclick = () => popup.close();
  button.after(done);

  function item(icon) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.innerHTML = shortcutIconSvg(icon);
    const label = document.createElement('span');
    label.className = 'btnLabel';
    b.append(label);
    return b;
  }
  const say = (node, text) => { node.querySelector('.btnLabel').textContent = text; };

  const popup = installMorePopup({
    wrap, button, menu, closePanel, getLink,
    holds: (target) => layout.holds(target),
    onClose: () => {
      setArranging(false);
      // Back to the picture, so what is typed next goes to the Mac.
      restoreStageFocus(wrap);
    },
  });

  const layout = installToolbarLayout({
    toolbar, before: $('unlockButton'), menu, main, rows,
    inBar: ['qualityButton', 'sound', 'uploadButton', 'pipButton'],
    inMenu: ['appsButton', 'micButton'],
    onOrder: (ids) => {
      const list = shortcuts();
      writeShortcuts(ids.map((id) => list.find((s) => s.id === id)));
    },
    onFull: () => showToast(t('toolbar.arrangeFull'), 4000),
    onDone: () => popup.close(),
    onUse: restoreStageFocus,
  });

  function setArranging(on) {
    if (on === layout.arranging) return;
    layout.setArranging(on);
    hint.hidden = !on;
    setup.hidden = on;
    button.hidden = on;
    done.hidden = !on;
    if (on) done.focus({ preventScroll: true });
  }

  const isMac = () => getHost()?.platform === 'macos';
  const shortcuts = () => readShortcuts({ platform: getHost()?.platform, touch: false });

  // A shortcut's button: a row in the menu with its keys at the end, or its
  // icon (its keys, if it has none) in the toolbar and on the picture.
  function shortcutButton(id, codes) {
    const icon = shortcutIcon(codes);
    const name = shortcutName(codes, t);
    const label = shortcutLabel(codes);
    const b = item(icon || 'key');
    b.dataset.shortcut = id;
    b.dataset.tip = name === label ? name : `${name} (${label})`;
    b.classList.add('toolKey');
    b.classList.toggle('asKeys', !icon);
    say(b, name);
    const side = document.createElement('span');
    side.className = 'moreKeys';
    side.textContent = label;
    side.classList.toggle('same', name === label);
    b.append(side);
    let slid = 0;
    // Down for as long as the mouse button is, like the buttons on a phone.
    installHoldKey(b, {
      press: () => {
        slid = 0;
        const release = input.chordPress(codes, { repeat: shortcutRepeats(codes) });
        return () => {
          release();
          if (menu.contains(b)) popup.close();
          else restoreStageFocus(b);
        };
      },
      onSlide: (dx) => {
        if (!shortcutSlides(codes)) return;
        const step = Math.trunc(dx / SLIDE_STEP);
        for (; slid < step; slid++) input.keyTap('ArrowRight');
        for (; slid > step; slid--) input.keyTap('ArrowLeft');
      },
    });
    return b;
  }

  // Made again only when its keys changed, or the language did.
  let made = new Map();
  function syncShortcuts() {
    const next = new Map();
    for (const { id, keys: codes } of isMac() ? shortcuts() : []) {
      const now = JSON.stringify([codes, shortcutName(codes, t)]);
      const old = made.get(id);
      next.set(id, old?.now === now ? old : { now, button: shortcutButton(id, codes) });
    }
    made = next;
    layout.setShortcuts(new Map([...made].map(([id, { button: b }]) => [id, b])));
  }

  function refresh() {
    heading.textContent = t('shortcut.title');
    keys.setAttribute('aria-label', t('shortcut.title'));
    hint.textContent = t('toolbar.arrangeHint');
    done.textContent = t('dock.done');
    say(edit, t('shortcut.edit'));
    say(arrange, t('dock.arrange'));
    // Everything in it is a Mac's.
    wrap.hidden = !isMac();
    keys.hidden = edit.hidden = arrange.hidden = isWatching();
    if (wrap.hidden) popup.close();
    layout.setPlatform(getHost()?.platform);
    syncShortcuts();
  }
  globalThis.addEventListener?.('tailremote:shortcuts', syncShortcuts);
  onLanguageChange(refresh);

  return { refresh };
}

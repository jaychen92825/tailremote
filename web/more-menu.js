// The More menu in the toolbar. Phones and tablets move their less used
// buttons into it (mobile-ui.js); on a computer it holds what the toolbar has
// no room for: the Mac's apps and windows, the microphone, and shortcuts.

import { noteDismissTap } from './dismiss-tap.js';
import { installHoldKey } from './hold-key.js';
import { t } from './i18n.js';
import { shortcutIconSvg } from './shortcut-settings.js';
import { readShortcuts, shortcutIcon, shortcutLabel, shortcutName, shortcutRepeats, shortcutSlides } from './shortcuts.js';

// How far the pointer moves on the held app switcher item for the next app.
const SLIDE_STEP = 34;

/**
 * Opens and closes the menu under its button: a choice, a tap elsewhere,
 * Escape or a panel that opens closes it. `onOpen` runs just before it shows,
 * `onClose` after it is gone.
 */
export function installMorePopup({ wrap, button, menu, closePanel, onOpen = () => {}, onClose = () => {} }) {
  const setOpen = (open) => {
    if (open === !menu.hidden) return;
    if (open) onOpen();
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
    if (menu.hidden || wrap.contains(e.target)) return;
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
export function installComputerMore({ input, getHost, openApps, closePanel, restoreStageFocus }) {
  const $ = (id) => document.getElementById(id);
  const wrap = $('moreWrap');
  const button = $('moreButton');
  const menu = $('moreMenu');
  // The menu as a whole is hidden while there is no Mac on the other end.
  const shown = (node) => {
    node.classList.remove('touch-only');
    node.hidden = false;
    return node;
  };
  shown(wrap).hidden = true;
  const group = () => {
    const section = document.createElement('div');
    section.className = 'moreGroup';
    section.setAttribute('role', 'group');
    menu.append(section);
    return section;
  };

  const main = group();
  for (const id of ['appsButton', 'micButton']) {
    const item = shown($(id));
    item.setAttribute('role', 'menuitem');
    main.append(item);
  }
  // From here on More is the button the panel belongs to: the item itself is
  // gone by the time the panel shows.
  $('appsButton').onclick = () => openApps(button);

  const keys = group();
  const heading = document.createElement('div');
  heading.className = 'moreGroupLabel';
  const rows = document.createElement('div');
  rows.className = 'moreGroup';
  const edit = item('edit', '');
  edit.onclick = () => openApps(button, 'shortcuts');
  keys.append(heading, rows, edit);

  function item(icon, name, detail = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.innerHTML = shortcutIconSvg(icon);
    const label = document.createElement('span');
    label.className = 'btnLabel';
    label.textContent = name;
    b.append(label);
    if (detail) {
      const side = document.createElement('span');
      side.className = 'moreKeys';
      side.textContent = detail;
      b.append(side);
    }
    return b;
  }

  const popup = installMorePopup({
    wrap, button, menu, closePanel,
    onOpen: syncShortcuts,
    // Back to the picture, so what is typed next goes to the Mac.
    onClose: () => restoreStageFocus(wrap),
  });

  let shownRows = '';
  function syncShortcuts() {
    const list = readShortcuts({ platform: getHost()?.platform, touch: false })
      .map(({ keys: codes }) => ({ codes, name: shortcutName(codes, t), label: shortcutLabel(codes) }));
    // Drawn again only when something changed (or the language did).
    const now = JSON.stringify([list, t('shortcut.title')]);
    if (now === shownRows) return;
    shownRows = now;
    heading.textContent = t('shortcut.title');
    keys.setAttribute('aria-label', t('shortcut.title'));
    edit.querySelector('.btnLabel').textContent = t('shortcut.edit');
    rows.replaceChildren(...list.map(({ codes, name, label }) => {
      const row = item(shortcutIcon(codes) || 'key', name, name === label ? '' : label);
      let slid = 0;
      // Down for as long as the mouse button is, like the buttons on a phone.
      installHoldKey(row, {
        press: () => {
          slid = 0;
          const release = input.chordPress(codes, { repeat: shortcutRepeats(codes) });
          return () => {
            release();
            popup.close();
          };
        },
        onSlide: (dx) => {
          if (!shortcutSlides(codes)) return;
          const step = Math.trunc(dx / SLIDE_STEP);
          for (; slid < step; slid++) input.keyTap('ArrowRight');
          for (; slid > step; slid--) input.keyTap('ArrowLeft');
        },
      });
      return row;
    }));
  }

  return {
    // Everything in it is a Mac's.
    refresh() {
      const mac = getHost()?.platform === 'macos';
      wrap.hidden = !mac;
      if (!mac) popup.close();
    },
  };
}

// The toolbar on a computer, arranged by its user: which buttons stand in it,
// in what order, and which wait in the More menu. Buttons are dragged between
// the two, or clicked to move across; a shortcut can stand in the toolbar this
// way. The ends stay: the pin and the displays on the left, More, Disconnect
// and Full screen on the right. (Phones and tablets: dock-layout.js.)
//
// Arranging lasts as long as the menu is open for it. What the window has no
// room for goes without its words first, then into More until there is room.

import { localStore } from './api.js';
import { dropIndex } from './dock-layout.js';

const STORAGE_KEY = 'tailremote.toolbarLayout';
// Less than this is a click, not a drag.
const DRAG_PX = 5;

const names = (list) => (Array.isArray(list) ? [...new Set(list.filter((id) => typeof id === 'string' && id))] : []);

export function readToolbarLayout(storage = localStore()) {
  let saved = null;
  try { saved = JSON.parse(storage?.getItem?.(STORAGE_KEY) || 'null'); } catch {}
  return { bar: names(saved?.bar), menu: names(saved?.menu) };
}

export function writeToolbarLayout({ bar, menu }, storage = localStore()) {
  try { storage?.setItem?.(STORAGE_KEY, JSON.stringify({ bar, menu })); } catch {}
}

/**
 * Where everything goes: `bar` and `menu` (its buttons) in order, and `keys`,
 * the shortcuts in the menu. `inBar` and `inMenu` say where a button is that
 * was never moved. Shortcuts always keep the order of their own list, which
 * Settings can change too; `saved.bar` says where among the others they are.
 */
export function placeButtons(saved, { inBar, inMenu, shortcuts }) {
  const buttons = [...inBar, ...inMenu];
  const places = saved.bar.filter((id) => buttons.includes(id) || shortcuts.includes(id));
  const queue = shortcuts.filter((id) => places.includes(id));
  const bar = places.map((id) => (shortcuts.includes(id) ? queue.shift() : id));
  const menu = saved.menu.filter((id) => buttons.includes(id) && !bar.includes(id));
  for (const id of inBar) if (!bar.includes(id) && !menu.includes(id)) bar.push(id);
  for (const id of inMenu) if (!bar.includes(id) && !menu.includes(id)) menu.push(id);
  return { bar, menu, keys: shortcuts.filter((id) => !bar.includes(id)) };
}

/** `id` taken from where it is and put at `index` in the toolbar or in its part of the menu. */
export function moveButton({ bar, menu, keys }, id, to, index, isShortcut) {
  const next = { bar: bar.filter((b) => b !== id), menu: menu.filter((b) => b !== id), keys: keys.filter((b) => b !== id) };
  next[to === 'bar' ? 'bar' : isShortcut ? 'keys' : 'menu'].splice(index, 0, id);
  return next;
}

/** The shortcut list in the order they now stand in, toolbar and menu each on their own. */
export function shortcutOrder(shortcuts, { bar, keys }) {
  const inBar = bar.filter((id) => shortcuts.includes(id));
  const has = new Set(inBar);
  const rest = [...keys];
  return shortcuts.map((id) => (has.has(id) ? inBar : rest).shift());
}

/**
 * `before`: the toolbar's node that the buttons stand in front of. `main` and
 * `rows`: the menu's parts for buttons and for shortcuts. `inBar`, `inMenu`:
 * the ids of the buttons, as they stand at first.
 */
export function installToolbarLayout({
  toolbar, before, menu, main, rows, inBar, inMenu, onOrder = () => {}, onFull = () => {}, onDone = () => {}, storage,
}) {
  const viewer = toolbar.parentElement;
  const buttons = new Map([...inBar, ...inMenu].map((id) => [id, document.getElementById(id)]));
  let shortcuts = new Map(); // id: its button
  let saved = readToolbarLayout(storage);
  let known = null; // the platform on the other end
  let mac = false; // only then is there a More menu
  let arranging = false;
  let drag = null;
  let spilled = []; // in the toolbar by choice, in More for want of room

  const node = (id) => buttons.get(id) || shortcuts.get(id);
  const nodes = (ids) => ids.map(node).filter(Boolean);
  const idOf = (target) => {
    for (const [id, button] of [...buttons, ...shortcuts]) if (button.contains(target)) return id;
    return null;
  };
  const inToolbar = (button) => button.parentNode === toolbar;
  const seen = (ids) => ids.filter((id) => node(id)?.offsetWidth > 0);
  const places = () => placeButtons(saved, { inBar, inMenu, shortcuts: [...shortcuts.keys()] });

  // Puts the nodes in this order, moving no more of them than it takes: one
  // that is moved loses the focus and a press on it.
  function line(parent, list, next = null) {
    for (const item of [...list].reverse()) {
      if (item.parentNode !== parent || item.nextElementSibling !== next) parent.insertBefore(item, next);
      next = item;
    }
  }

  function place({ bar, menu: items, keys }) {
    line(toolbar, nodes(bar.filter((id) => !spilled.includes(id))), before);
    line(main, nodes([...items, ...spilled.filter((id) => buttons.has(id))]));
    line(rows, nodes([...keys, ...spilled.filter((id) => shortcuts.has(id))]));
    for (const button of [...buttons.values(), ...shortcuts.values()]) {
      if (inToolbar(button)) button.removeAttribute('role');
      else button.setAttribute('role', 'menuitem');
    }
    for (const button of shortcuts.values()) button.title = inToolbar(button) ? button.dataset.tip : '';
    main.hidden = !main.children.length;
    rows.parentElement.hidden = !rows.children.length;
  }

  // Whether the last thing in the toolbar sticks out of it.
  function overflows() {
    const last = [...toolbar.children].reverse().find((item) => item.offsetWidth > 0);
    return Boolean(last) && last.offsetLeft + last.offsetWidth > toolbar.clientWidth - 3;
  }

  function render(at = places()) {
    const focused = document.activeElement;
    spilled = [];
    toolbar.classList.remove('tight');
    place(at);
    if (overflows()) {
      toolbar.classList.add('tight');
      const bar = seen(at.bar);
      while (bar.length && overflows()) {
        spilled.unshift(bar.pop());
        place(at);
      }
    }
    if (focused !== document.activeElement && idOf(focused)) focused.focus({ preventScroll: true });
  }

  // The window or a button's words changed.
  function refit() {
    if (drag || toolbar.querySelector('.held')) return;
    if (spilled.length || toolbar.classList.contains('tight') || overflows()) render();
  }
  if (globalThis.ResizeObserver) {
    const sizes = new ResizeObserver(refit);
    for (const item of [viewer, ...toolbar.children]) sizes.observe(item);
  }

  function settle(next) {
    saved = { bar: next.bar, menu: next.menu };
    writeToolbarLayout(saved, storage);
    const list = [...shortcuts.keys()];
    const order = shortcutOrder(list, next);
    if (order.some((id, i) => id !== list[i])) {
      shortcuts = new Map(order.map((id) => [id, shortcuts.get(id)]));
      onOrder(order);
    }
    render();
    if (spilled.length) onFull();
  }

  // To the other side: the end of the toolbar, or of its part of the menu.
  function moveAcross(id) {
    const now = places();
    const to = inToolbar(node(id)) ? 'menu' : 'bar';
    slide(() => settle(moveButton(now, id, to, 99, shortcuts.has(id))));
  }

  // The buttons that make room slide to their new places.
  function slide(change) {
    const all = [...buttons.values(), ...shortcuts.values()].filter((button) => button.offsetWidth > 0);
    const from = new Map(all.map((button) => [button, [button.parentNode, button.getBoundingClientRect()]]));
    change();
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    for (const [button, [parent, old]] of from) {
      if (button.parentNode !== parent || button.classList.contains('landing')) continue;
      const now = button.getBoundingClientRect();
      const dx = old.left - now.left, dy = old.top - now.top;
      if (Math.hypot(dx, dy) > 1) button.animate?.([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], { duration: 160, easing: 'ease-out' });
    }
  }

  function pickUp() {
    const button = node(drag.id);
    const ghost = button.cloneNode(true);
    // Only what shows of it now: a button has an icon for each of its states.
    [...button.children].forEach((part, i) => { if (getComputedStyle(part).display === 'none') ghost.children[i].dataset.off = ''; });
    ghost.removeAttribute('id');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.classList.add('toolbarGhost');
    viewer.append(ghost);
    button.classList.add('landing');
    toolbar.classList.add('dragging');
    Object.assign(drag, { ghost, start: places(), at: '', next: null });
  }

  function follow(x, y) {
    const view = viewer.getBoundingClientRect();
    const { ghost, id, start } = drag;
    // Under the pointer's tip, so the place it would land in stays in sight.
    ghost.style.translate = `${Math.round(x - view.left - ghost.offsetWidth / 2)}px ${Math.round(y - view.top + 16)}px`;
    // The toolbar and everything beside it, or the menu and everything below:
    // where they are laid out, not where they are sliding from.
    const bar = toolbar.getBoundingClientRect();
    const isShortcut = shortcuts.has(id);
    const to = y < bar.bottom + 6 ? 'bar' : 'menu';
    const list = start[to === 'bar' ? 'bar' : isShortcut ? 'keys' : 'menu'].filter((other) => other !== id);
    const others = seen(list).filter((other) => inToolbar(node(other)) === (to === 'bar'));
    const top = menu.getBoundingClientRect().top - menu.scrollTop;
    const i = to === 'bar'
      ? dropIndex(x, others.map((other) => bar.left + node(other).offsetLeft + node(other).offsetWidth / 2))
      : dropIndex(y, others.map((other) => top + node(other).offsetTop + node(other).offsetHeight / 2));
    const index = i < others.length ? list.indexOf(others[i]) : others.length ? list.indexOf(others[i - 1]) + 1 : 0;
    if (drag.at === to + index) return;
    drag.at = to + index;
    drag.next = moveButton(start, id, to, index, isShortcut);
    slide(() => render(drag.next));
  }

  function drop(keep) {
    if (!drag) return;
    const { id, pointer, ghost, next } = drag;
    drag = null;
    try { toolbar.releasePointerCapture(pointer); } catch {}
    if (!ghost) {
      if (keep) moveAcross(id);
      return;
    }
    ghost.remove();
    toolbar.classList.remove('dragging');
    node(id)?.classList.remove('landing');
    if (keep && next) settle(next);
    else render();
  }

  // While arranging, the buttons are moved, not used: these run before the
  // buttons' own handlers.
  toolbar.addEventListener('pointerdown', (e) => {
    if (!arranging) return;
    const id = idOf(e.target);
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    if (drag || e.button) return;
    drag = { id, pointer: e.pointerId, x: e.clientX, y: e.clientY, ghost: null };
    // By the toolbar, which stays where it is while the button moves.
    try { toolbar.setPointerCapture(e.pointerId); } catch {}
  }, true);
  toolbar.addEventListener('pointermove', (e) => {
    if (e.pointerId !== drag?.pointer) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_PX) return;
      pickUp();
    }
    follow(e.clientX, e.clientY);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    toolbar.addEventListener(type, (e) => {
      if (e.pointerId === drag?.pointer) drop(type === 'pointerup');
    });
  }
  toolbar.addEventListener('click', (e) => {
    if (!arranging) return;
    const id = idOf(e.target);
    if (!id && !menu.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    // From the keyboard; a mouse has had its turn in pointerup.
    if (!id || e.detail !== 0) return;
    moveAcross(id);
    node(id).focus({ preventScroll: true });
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!arranging) return;
    if (e.key === 'Escape') {
      if (drag?.ghost) drop(false);
      else onDone();
    } else {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      const id = step && idOf(document.activeElement);
      if (!id || drag || !inToolbar(node(id))) return;
      const now = places();
      const bar = seen(now.bar);
      const other = bar[bar.indexOf(id) + step];
      if (other) slide(() => settle(moveButton(now, id, 'bar', now.bar.indexOf(other), shortcuts.has(id))));
    }
    e.preventDefault();
    e.stopPropagation();
  }, true);

  return {
    get arranging() { return arranging; },
    /** The shortcuts, id to button, in the order of their list. */
    setShortcuts(list) {
      const same = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
      if (same([...list.keys()], [...shortcuts.keys()]) && same([...list.values()], [...shortcuts.values()])) return;
      for (const [id, button] of shortcuts) if (list.get(id) !== button) button.remove();
      // Its place goes with it: a new one may get the same id.
      if (mac) {
        const bar = saved.bar.filter((id) => buttons.has(id) || list.has(id));
        if (bar.length < saved.bar.length) writeToolbarLayout(saved = { ...saved, bar }, storage);
      }
      shortcuts = list;
      render();
    },
    /** `platform` of the computer on the other end, once it is known. */
    setPlatform(platform) {
      if (platform === known) return;
      known = platform;
      mac = platform === 'macos';
      saved = platform && !mac ? { bar: [], menu: [] } : readToolbarLayout(storage);
      for (const id of inMenu) buttons.get(id).hidden = !mac;
      render();
    },
    setArranging(on) {
      if (arranging === on) return;
      drop(false);
      arranging = on;
      toolbar.classList.toggle('arranging', on);
    },
  };
}

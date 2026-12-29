// The toolbar on a computer, arranged by its user: which buttons stand in it,
// in what order, which wait in the More menu, and which are kept on the
// picture, where they stay when the toolbar hides. Buttons are dragged between
// the three, or clicked to move between toolbar and menu. The toolbar's ends
// stay: the pin and the displays on the left, More, Disconnect and Full screen
// on the right. (Phones and tablets: dock-layout.js.)
//
// Arranging lasts as long as the menu is open for it. What the window has no
// room for goes without its words first, then into More until there is room.

import { localStore } from './api.js';
import { dropIndex } from './dock-layout.js';

const STORAGE_KEY = 'tailremote.toolbarLayout';
// Less than this is a click, not a drag.
const DRAG_PX = 5;
// On the picture: how far from the window's edges a button stays, and how near
// to an edge, or to the line another button is on, it is drawn to it.
const EDGE = 12;
const SNAP = 8;

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const names = (list) => (Array.isArray(list) ? [...new Set(list.filter((id) => typeof id === 'string' && id))] : []);

export function readToolbarLayout(storage = localStore()) {
  let saved = null;
  try { saved = JSON.parse(storage?.getItem?.(STORAGE_KEY) || 'null'); } catch {}
  const screen = {};
  for (const [id, at] of Object.entries(saved?.screen || {})) {
    if (Number.isFinite(at?.x) && Number.isFinite(at?.y)) screen[id] = { x: clamp01(at.x), y: clamp01(at.y) };
  }
  return { bar: names(saved?.bar), menu: names(saved?.menu), screen };
}

export function writeToolbarLayout({ bar, menu, screen }, storage = localStore()) {
  try { storage?.setItem?.(STORAGE_KEY, JSON.stringify({ bar, menu, screen })); } catch {}
}

/**
 * Where everything goes: `bar` and `menu` (its buttons) in order, `keys`, the
 * shortcuts in the menu, and `screen`, the places on the picture. `inBar` and `inMenu` say where a button is that
 * was never moved. Shortcuts always keep the order of their own list, which
 * Settings can change too; `saved.bar` says where among the others they are.
 */
export function placeButtons(saved, { inBar, inMenu, shortcuts }) {
  const buttons = [...inBar, ...inMenu];
  const screen = Object.fromEntries(Object.entries(saved.screen).filter(([id]) => buttons.includes(id) || shortcuts.includes(id)));
  const places = saved.bar.filter((id) => !screen[id] && (buttons.includes(id) || shortcuts.includes(id)));
  const queue = shortcuts.filter((id) => places.includes(id));
  const bar = places.map((id) => (shortcuts.includes(id) ? queue.shift() : id));
  const menu = saved.menu.filter((id) => !screen[id] && buttons.includes(id) && !bar.includes(id));
  const placed = (id) => screen[id] || bar.includes(id) || menu.includes(id);
  for (const id of inBar) if (!placed(id)) bar.push(id);
  for (const id of inMenu) if (!placed(id)) menu.push(id);
  return { bar, menu, keys: shortcuts.filter((id) => !screen[id] && !bar.includes(id)), screen };
}

/**
 * `id` taken from where it is and put `at` this index in the toolbar ('bar') or
 * in its part of the menu ('menu'), or `at` this place on the picture ('screen').
 */
export function moveButton({ bar, menu, keys, screen }, id, to, at, isShortcut) {
  const without = (list) => list.filter((b) => b !== id);
  const next = { bar: without(bar), menu: without(menu), keys: without(keys), screen: { ...screen } };
  delete next.screen[id];
  if (to === 'screen') next.screen[id] = at;
  else next[to === 'bar' ? 'bar' : isShortcut ? 'keys' : 'menu'].splice(at, 0, id);
  return next;
}

/** The shortcut list in the order they now stand in, toolbar and menu each on their own. */
export function shortcutOrder(shortcuts, { bar, keys }) {
  const inBar = bar.filter((id) => shortcuts.includes(id));
  const inMenu = [...keys];
  // Which of the two it was taken from, before any is.
  const queues = shortcuts.map((id) => (bar.includes(id) ? inBar : keys.includes(id) ? inMenu : [id]));
  return queues.map((queue) => queue.shift());
}

/**
 * A button's place on the picture for its middle at `x`, `y`: 0 to 1 of the way
 * from the left to the right edge and from top to bottom, so one at an edge or
 * in a corner is there in a window of any size. `others`: the places taken.
 */
export function screenPlace({ x, y }, view, size, others = []) {
  const along = (middle, whole, own, taken) => {
    const room = whole - own - 2 * EDGE;
    if (room <= 0) return 0;
    const at = clamp01((middle - own / 2 - EDGE) / room);
    return [0, 1, ...taken].find((line) => Math.abs(line - at) * room <= SNAP) ?? at;
  };
  return {
    x: along(x, view.width, size.width, others.map((other) => other.x)),
    y: along(y, view.height, size.height, others.map((other) => other.y)),
  };
}

/**
 * `before`: the toolbar's node that the buttons stand in front of. `main` and
 * `rows`: the menu's parts for buttons and for shortcuts. `inBar`, `inMenu`:
 * the ids of the buttons, as they stand at first. `onUse`: a button on the
 * picture was clicked.
 */
export function installToolbarLayout({
  toolbar, before, menu, main, rows, inBar, inMenu, onOrder = () => {}, onFull = () => {}, onDone = () => {},
  onUse = () => {}, storage,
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
  const onScreen = (button) => button.parentNode === viewer;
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

  // Puts a button at its place on the picture; without one, back in line.
  function float(button, at) {
    const side = (f) => (at ? `calc(${EDGE}px + (100% - ${2 * EDGE}px) * ${f})` : '');
    button.classList.toggle('screenButton', Boolean(at));
    button.style.left = side(at?.x);
    button.style.top = side(at?.y);
    button.style.transform = at ? `translate(${-100 * at.x}%, ${-100 * at.y}%)` : '';
  }

  function place({ bar, menu: items, keys, screen }) {
    line(toolbar, nodes(bar.filter((id) => !spilled.includes(id))), before);
    line(main, nodes([...items, ...spilled.filter((id) => buttons.has(id))]));
    line(rows, nodes([...keys, ...spilled.filter((id) => shortcuts.has(id))]));
    // Below the toolbar and its menu, where they meet.
    line(viewer, nodes(Object.keys(screen)), toolbar);
    for (const [id, button] of [...buttons, ...shortcuts]) {
      float(button, screen[id]);
      if (menu.contains(button)) button.setAttribute('role', 'menuitem');
      else button.removeAttribute('role');
    }
    for (const button of shortcuts.values()) button.title = menu.contains(button) ? '' : button.dataset.tip;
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
    saved = { bar: next.bar, menu: next.menu, screen: next.screen };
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

  // To the end of its part of the menu, or from there or the picture to the
  // end of the toolbar.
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
      if (button.parentNode !== parent || onScreen(button) || button.classList.contains('landing')) continue;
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
    // One that is on the picture stays under the pointer where it was taken.
    const box = button.getBoundingClientRect();
    const held = onScreen(button) ? { x: drag.x - box.left - box.width / 2, y: drag.y - box.top - box.height / 2 } : { x: 0, y: 0 };
    Object.assign(drag, { ghost, held, start: places(), at: '', next: null, zone: null });
  }

  // What the pointer is over. The toolbar gets narrower when its words go to
  // make room: it counts as wide as it has been since the pointer came.
  function zoneAt(x, y) {
    const over = (r) => r && x > r.left - 6 && x < r.right + 6 && y < r.bottom + 6;
    const bar = toolbar.getBoundingClientRect();
    if (over(bar) || over(drag.zone)) {
      const { left, right, bottom } = drag.zone || bar;
      drag.zone = { left: Math.min(left, bar.left), right: Math.max(right, bar.right), bottom };
      return 'bar';
    }
    drag.zone = null;
    const box = menu.getBoundingClientRect();
    return over(box) && y > box.top - 6 ? 'menu' : 'screen';
  }

  function follow(x, y) {
    const view = viewer.getBoundingClientRect();
    const { ghost, id, start, held } = drag;
    const isShortcut = shortcuts.has(id);
    const to = zoneAt(x, y);
    ghost.hidden = to === 'screen';
    if (to === 'screen') {
      // Here the button itself is what moves.
      const button = node(id);
      const put = (at) => { drag.next = moveButton(start, id, 'screen', at, isShortcut); };
      if (drag.at !== to) {
        drag.at = to;
        put({ x: 0, y: 0 });
        slide(() => render(drag.next));
      }
      const others = Object.entries(start.screen).filter(([other]) => other !== id).map(([, at]) => at);
      put(screenPlace({ x: x - view.left - held.x, y: y - view.top - held.y }, view,
        { width: button.offsetWidth, height: button.offsetHeight }, others));
      float(button, drag.next.screen[id]);
      return;
    }
    // Under the pointer's tip, so the place it would land in stays in sight.
    ghost.style.translate = `${Math.round(x - view.left - ghost.offsetWidth / 2)}px ${Math.round(y - view.top + 16)}px`;
    // Where the others are laid out, not where they are sliding from.
    const bar = toolbar.getBoundingClientRect();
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
      if (keep && !onScreen(node(id))) moveAcross(id);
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
  viewer.addEventListener('pointerdown', (e) => {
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
  viewer.addEventListener('click', (e) => {
    if (!arranging) {
      const used = node(idOf(e.target));
      if (used && onScreen(used)) setTimeout(() => onUse(used), 0);
      return;
    }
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
    /** Whether a press on this is part of arranging. */
    holds: (target) => arranging && (toolbar.contains(target) || Boolean(idOf(target))),
    /** The shortcuts, id to button, in the order of their list. */
    setShortcuts(list) {
      const same = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
      if (same([...list.keys()], [...shortcuts.keys()]) && same([...list.values()], [...shortcuts.values()])) return;
      for (const [id, button] of shortcuts) if (list.get(id) !== button) button.remove();
      // Its place goes with it: a new one may get the same id.
      if (mac) {
        const there = (id) => buttons.has(id) || list.has(id);
        const bar = saved.bar.filter(there);
        const screen = Object.fromEntries(Object.entries(saved.screen).filter(([id]) => there(id)));
        if (bar.length < saved.bar.length || Object.keys(screen).length < Object.keys(saved.screen).length) {
          writeToolbarLayout(saved = { ...saved, bar, screen }, storage);
        }
      }
      shortcuts = list;
      render();
    },
    /** `platform` of the computer on the other end, once it is known. */
    setPlatform(platform) {
      if (platform === known) return;
      known = platform;
      mac = platform === 'macos';
      saved = platform && !mac ? { bar: [], menu: [], screen: {} } : readToolbarLayout(storage);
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

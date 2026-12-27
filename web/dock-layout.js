// Touch screen mode: the keyboard, Apps and shortcut buttons live in a low
// bar at the bottom of the screen. The Mac's picture ends above the bar, so
// nothing is covered. The bar can be folded away (a small handle stays to
// open it again, and the picture takes the room back), and any button can be
// dragged out of the bar to stay on the screen where it is put, dragged back
// into the bar, or dragged sideways to another place in it. Arranging is a
// mode of its own (in the More menu), so dragging the keyboard button still
// drives the mouse and holding a shortcut still holds its keys.
//
// Shortcuts sit in a row that scrolls sideways when there are more than fit
// between the bar's left and right buttons. The keyboard and Apps buttons
// stay put beside that row while they come before or after all shortcuts;
// one that was put between shortcuts scrolls along with them.

import { localStore } from './api.js';

const STORAGE_KEY = 'tailremote.dockLayout';
const BUTTON_SIZE = 46;
// Arranging in a row that scrolls: a finger that stays this long picks the
// button up, one that moves sideways before scrolls the row.
const PICK_UP_MS = 160;

export function readDockLayout(storage = localStore()) {
  let saved = {};
  try { saved = JSON.parse(storage?.getItem?.(STORAGE_KEY) || '{}') || {}; } catch {}
  const floating = {};
  for (const [id, pos] of Object.entries(saved.floating || {})) {
    const x = Number(pos?.x), y = Number(pos?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) floating[id] = { x: clamp01(x), y: clamp01(y) };
  }
  const order = Array.isArray(saved.order) ? [...new Set(saved.order.filter((id) => typeof id === 'string' && id))] : [];
  return { collapsed: saved.collapsed === true, floating, order };
}

export function writeDockLayout(layout, storage = localStore()) {
  try {
    storage?.setItem?.(STORAGE_KEY, JSON.stringify({
      collapsed: Boolean(layout.collapsed), floating: layout.floating || {}, order: layout.order || [],
    }));
  } catch {}
}

const clamp01 = (n) => Math.max(0, Math.min(1, n));

// Where a dragged button lands. Dropped on the bar (or below its top edge):
// back in the bar (null). Anywhere else: on the screen, as the button's
// center in fractions of the viewer, kept fully on screen.
export function dropPlacement({ x, y, viewer, barTop, size = BUTTON_SIZE }) {
  if (!(viewer?.width > 0 && viewer?.height > 0)) return null;
  if (Number.isFinite(barTop) && y >= barTop - size / 4) return null;
  const half = size / 2;
  const cx = Math.max(half, Math.min(viewer.width - half, x - viewer.left));
  const cy = Math.max(half, Math.min(viewer.height - half, y - viewer.top));
  return { x: cx / viewer.width, y: cy / viewer.height };
}

// The bar's buttons from left to right. `saved` is the order they were last
// dragged into; it says where the fixed buttons are among the shortcuts. The
// shortcuts themselves keep the order of their own list (Settings can change
// that too); new ones follow the last shortcut.
export function dockOrder(saved, fixed, shortcuts) {
  const places = (saved || []).filter((id) => fixed.includes(id) || shortcuts.includes(id));
  const queue = [...shortcuts];
  const out = [];
  for (const id of fixed) if (!places.includes(id)) out.push(id);
  let last = -1; // where the last shortcut is
  for (const id of places) {
    if (fixed.includes(id)) out.push(id);
    else last = out.push(queue.shift()) - 1;
  }
  if (last < 0) return [...out, ...queue];
  out.splice(last + 1, 0, ...queue);
  return out;
}

// Which buttons of the bar stand beside the scrolling row, and which are in
// it: from the first shortcut to the last one.
export function dockRows(ids, isShortcut) {
  const first = ids.findIndex(isShortcut);
  if (first < 0) return { before: [...ids], row: [], after: [] };
  let last = ids.length - 1;
  while (!isShortcut(ids[last])) last--;
  return { before: ids.slice(0, first), row: ids.slice(first, last + 1), after: ids.slice(last + 1) };
}

// Where a button dropped at `x` goes among the others (their centers).
export function dropIndex(x, centers) {
  let i = 0;
  while (i < centers.length && x > centers[i]) i++;
  return i;
}

export function installDockLayout({
  viewer, bar, slots, keys = null, arrangeButton, doneButton, collapseButton, openButton, buttons, toolbar,
  onStripChange = () => {}, onOrder = () => {}, showToast = () => {}, t = (k) => k, storage,
}) {
  const fixed = buttons.filter(Boolean);
  let shortcuts = [];
  let managed = fixed;
  if (!viewer || !bar || !slots || !managed.length) return { setActive() {}, setKeyboardOpen() {}, setShortcuts() {}, scrolls: () => false };
  const homes = new Map(managed.map((b) => [b, { parent: b.parentNode, next: b.nextSibling }]));
  // The top toolbar joins the bar too (input mode, display, More), so the
  // screen has one place for controls; it folds away with the bar.
  const toolbarHome = toolbar ? { parent: toolbar.parentNode, next: toolbar.nextSibling } : null;
  const tools = bar.querySelector?.('.dockTools') || null;
  let layout = readDockLayout(storage);
  let active = false;
  let arranging = false;
  let strip = false;
  let drag = null;
  let shown = []; // the bar's buttons, left to right
  // Keeps the place open where a dragged button would land.
  const gap = globalThis.document?.createElement?.('span') || null;
  if (gap) gap.className = 'dockGap';
  const body = globalThis.document?.body;

  const setClass = (node, name, on) => node?.classList?.[on ? 'add' : 'remove'](name);

  function placeFloating(button, pos) {
    const rect = viewer.getBoundingClientRect();
    button.style.setProperty('--fx', `${Math.round(pos.x * rect.width - BUTTON_SIZE / 2)}px`);
    button.style.setProperty('--fy', `${Math.round(pos.y * rect.height - BUTTON_SIZE / 2)}px`);
  }

  const isShortcut = (button) => shortcuts.includes(button);
  const byId = (id) => managed.find((b) => b.id === id);
  // Every button's place, also of those that are on the screen now.
  const fullOrder = () => dockOrder(layout.order, fixed.map((b) => b.id), shortcuts.map((b) => b.id));

  // Puts the nodes in a row in this order, moving no more of them than it
  // takes: a button that is moved lets go of a finger on it, and the
  // shortcut row forgets how far it was scrolled.
  function order(row, wanted) {
    let next = null;
    for (const node of [...wanted].reverse()) {
      if (node.parentNode !== row || node.nextElementSibling !== next) row.insertBefore(node, next);
      next = node;
    }
  }

  // Lays out the bar's buttons; `at` keeps a gap open at that place.
  function fill(at = -1) {
    gap?.remove();
    const open = at >= 0 && gap ? at : -1;
    if (!keys) return order(slots, open < 0 ? shown : [...shown.slice(0, open), gap, ...shown.slice(open)]);
    const { before, row, after } = dockRows(shown, isShortcut);
    if (open >= 0) {
      // Next to the row, the gap is in it for a shortcut and beside it for
      // the keyboard or Apps button, as the button will be.
      const own = isShortcut(drag.button) ? 0 : 1;
      const end = before.length + row.length;
      if (open < before.length + own) before.splice(open, 0, gap);
      else if (open <= end - own) row.splice(open - before.length, 0, gap);
      else after.splice(open - end, 0, gap);
    }
    order(keys, row);
    order(slots, [...before, keys, ...after]);
  }

  // Whether the shortcuts need scrolling, and on which side more of them wait.
  function syncScroll() {
    if (!keys) return;
    const room = keys.scrollWidth - keys.clientWidth;
    const scrolls = active && room > 1;
    setClass(keys, 'scrolls', scrolls);
    setClass(keys, 'more-left', scrolls && keys.scrollLeft > 2);
    setClass(keys, 'more-right', scrolls && keys.scrollLeft < room - 2);
  }

  function render() {
    const collapsed = active && layout.collapsed;
    bar.hidden = !active || collapsed;
    if (arrangeButton) arrangeButton.hidden = !active;
    if (openButton) openButton.hidden = !active || !collapsed;
    for (const button of managed) {
      setClass(button, 'dock-managed', active);
      const pos = active ? layout.floating[button.id] : null;
      if (!active) {
        setClass(button, 'dock-in-bar', false);
        setClass(button, 'dock-floating', false);
        button.style.removeProperty('--fx');
        button.style.removeProperty('--fy');
        const home = homes.get(button);
        if (button.parentNode !== home.parent) home.parent.insertBefore(button, home.next?.parentNode === home.parent ? home.next : null);
      } else if (pos) {
        if (button.parentNode !== viewer) viewer.insertBefore(button, bar);
        setClass(button, 'dock-in-bar', false);
        setClass(button, 'dock-floating', true);
        placeFloating(button, pos);
      } else {
        setClass(button, 'dock-floating', false);
        setClass(button, 'dock-in-bar', true);
        button.style.removeProperty('--fx');
        button.style.removeProperty('--fy');
      }
    }
    if (active) {
      shown = fullOrder().map(byId).filter((button) => !layout.floating[button.id]);
      fill();
    }
    if (toolbar) {
      if (active && toolbar.parentNode !== bar) {
        bar.insertBefore(toolbar, tools);
      } else if (!active && toolbar.parentNode !== toolbarHome.parent) {
        toolbarHome.parent.insertBefore(toolbar, toolbarHome.next?.parentNode === toolbarHome.parent ? toolbarHome.next : null);
      }
    }
    if (!active || collapsed) setArranging(false);
    setClass(body, 'dock-active', active);
    const nextStrip = active && !collapsed;
    setClass(body, 'dock-strip', nextStrip);
    if (nextStrip !== strip) {
      strip = nextStrip;
      onStripChange(strip);
    }
    syncScroll();
  }

  function setArranging(on) {
    if (arranging === on) return;
    arranging = on;
    setClass(body, 'dock-arrange', on);
    arrangeButton?.setAttribute('aria-pressed', String(on));
    if (doneButton) doneButton.hidden = !on;
    if (collapseButton) collapseButton.hidden = on;
    if (on) showToast(t('dock.arrangeHint'), 5000);
  }

  function save() { writeDockLayout(layout, storage); }

  // (It sits in the More menu, which closes on the same click.)
  arrangeButton?.addEventListener('click', () => setArranging(!arranging));
  doneButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    setArranging(false);
  });
  collapseButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    layout = { ...layout, collapsed: true };
    save();
    render();
  });
  openButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    layout = { ...layout, collapsed: false };
    save();
    render();
  });

  keys?.addEventListener('scroll', syncScroll, { passive: true });
  if (keys && globalThis.ResizeObserver) new ResizeObserver(syncScroll).observe(keys);
  const scrolls = (button) => Boolean(keys && button.parentNode === keys && keys.classList.contains('scrolls'));

  // While arranging, the buttons are moved, not used: these run in the
  // capture phase on the viewer, before the buttons' own handlers.
  const managedFrom = (target) => managed.find((b) => b === target || b.contains?.(target));
  const barTop = () => (bar.hidden ? NaN : bar.getBoundingClientRect().top);
  const still = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  // Moves the gap; the buttons that make room slide to their new places.
  function openGap(at) {
    if (drag.at === at) return;
    const before = new Map(shown.map((b) => [b, b.getBoundingClientRect().left]));
    drag.at = at;
    if (gap) gap.style.width = `${drag.width}px`;
    fill(at);
    syncScroll();
    if (still()) return;
    for (const button of shown) {
      const dx = before.get(button) - button.getBoundingClientRect().left;
      if (Math.abs(dx) > 1) button.animate?.([{ translate: `${dx}px 0` }, { translate: '0 0' }], { duration: 160, easing: 'ease-out' });
    }
  }

  // Takes the button off its place: it follows the finger from here on.
  function pickUp() {
    const { button } = drag;
    const inBar = button.parentNode !== viewer;
    drag.moved = true;
    // Buttons are a little wider on the screen than in the bar.
    drag.width = Math.max(36, (button.offsetWidth || BUTTON_SIZE) - (inBar ? 0 : 10));
    shown = shown.filter((b) => b !== button);
    if (inBar) viewer.insertBefore(button, bar);
    setClass(button, 'dock-in-bar', false);
    setClass(button, 'dock-floating', true);
    setClass(button, 'dock-dragging', true);
  }

  function follow(x, y) {
    const rect = viewer.getBoundingClientRect();
    placeFloating(drag.button, { x: (x - rect.left) / rect.width, y: (y - rect.top) / rect.height });
    const over = !dropPlacement({ x, y, viewer: rect, barTop: barTop() });
    if (over) {
      // Where they are laid out, not where they are sliding from.
      const left = bar.getBoundingClientRect().left;
      const seen = shown.filter((b) => b.offsetWidth > 0);
      const i = dropIndex(x, seen.map((b) => left + b.offsetLeft + b.offsetWidth / 2 - (b.parentNode === keys ? keys.scrollLeft : 0)));
      openGap(i < seen.length ? shown.indexOf(seen[i]) : shown.length);
    } else {
      openGap(-1);
    }
    scrollAtEdge(over ? x : NaN, y);
  }

  // A button held at the edge of a row that scrolls brings up the rest.
  let edgeFrame = 0;
  function scrollAtEdge(x, y) {
    cancelAnimationFrame?.(edgeFrame);
    edgeFrame = 0;
    if (!keys || !Number.isFinite(x) || !keys.classList.contains('scrolls')) return;
    const r = keys.getBoundingClientRect();
    const speed = x < r.left + 24 ? -4 : x > r.right - 24 ? 4 : 0;
    if (!speed) return;
    const step = () => {
      const from = keys.scrollLeft;
      keys.scrollLeft += speed;
      if (drag && keys.scrollLeft !== from) follow(x, y);
    };
    edgeFrame = requestAnimationFrame(step);
  }

  viewer.addEventListener('pointerdown', (e) => {
    if (!arranging) return;
    const button = managedFrom(e.target);
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    if (drag) return;
    drag = { button, id: e.pointerId, moved: false, held: false, at: -1, width: 0, x: e.clientX, y: e.clientY, timer: 0 };
    if (e.pointerType !== 'mouse' && scrolls(button)) {
      const mine = drag;
      drag.timer = setTimeout(() => {
        if (drag !== mine) return;
        mine.timer = 0;
        mine.held = true;
        setClass(button, 'dock-picked', true);
        try { navigator.vibrate?.(8); } catch {}
      }, PICK_UP_MS);
    } else {
      drag.held = true;
    }
    try { button.setPointerCapture?.(e.pointerId); } catch {}
  }, true);
  viewer.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault();
    e.stopPropagation();
    if (!drag.moved) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) < 6) return;
      // Sideways at once in a row that scrolls: the browser scrolls it.
      if (!drag.held && Math.abs(dx) > Math.abs(dy)) {
        clearTimeout(drag.timer);
        return;
      }
      pickUp();
    }
    follow(e.clientX, e.clientY);
  }, true);
  // A button that is picked up moves alone: the row stays where it is.
  viewer.addEventListener('touchmove', (e) => {
    if (drag && (drag.held || drag.moved) && e.cancelable) e.preventDefault();
  }, { capture: true, passive: false });
  const finish = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    const { button, moved, at, timer } = drag;
    clearTimeout(timer);
    drag = null;
    scrollAtEdge(NaN);
    setClass(button, 'dock-dragging', false);
    setClass(button, 'dock-picked', false);
    try { button.releasePointerCapture?.(e.pointerId); } catch {}
    if (moved && e.type === 'pointerup') {
      const place = dropPlacement({ x: e.clientX, y: e.clientY, viewer: viewer.getBoundingClientRect(), barTop: barTop() });
      const floating = { ...layout.floating };
      let places = fullOrder();
      if (place) {
        floating[button.id] = place;
      } else {
        delete floating[button.id];
        // In front of the button after the gap, or behind the last one.
        places = places.filter((id) => id !== button.id);
        const next = at >= 0 ? shown[at] : null;
        const last = shown[shown.length - 1];
        places.splice(next ? places.indexOf(next.id) : last ? places.indexOf(last.id) + 1 : places.length, 0, button.id);
      }
      layout = { ...layout, floating, order: places };
      save();
      const ids = shortcuts.map((b) => b.id);
      shortcuts.sort((a, b) => places.indexOf(a.id) - places.indexOf(b.id));
      if (shortcuts.some((b, i) => b.id !== ids[i])) onOrder(shortcuts.map((b) => b.id));
    }
    render();
  };
  viewer.addEventListener('pointerup', finish, true);

  // Press and hold a button in the bar (or one kept on the screen) to see
  // its name above it; letting go then doesn't press it. Shortcuts are left
  // out: holding one holds its keys.
  const tip = globalThis.document?.createElement?.('div');
  if (tip) {
    tip.id = 'dockTip';
    tip.hidden = true;
    tip.setAttribute('role', 'tooltip');
    viewer.append(tip);
  }
  let tipTimer = 0;
  let tipFor = null;
  let swallowClick = false;
  const nameOf = (button) => button.getAttribute('aria-label') ||
    button.querySelector?.('.btnLabel')?.textContent?.trim() || button.title || '';
  const tipTarget = (target) => {
    const button = target?.closest?.('button');
    if (!button || shortcuts.includes(button) || button.closest?.('#moreMenu')) return null;
    if (bar.contains(button) || (managed.includes(button) && button.classList.contains('dock-floating'))) return button;
    return null;
  };
  const hideTip = () => {
    clearTimeout(tipTimer);
    tipFor = null;
    if (tip) tip.hidden = true;
  };
  viewer.addEventListener('pointerdown', (e) => {
    if (arranging || !active || !tip) return;
    const button = tipTarget(e.target);
    if (!button) return;
    swallowClick = false;
    tipFor = { button, id: e.pointerId, x: e.clientX, y: e.clientY };
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      if (!tipFor || tipFor.button !== button) return;
      const name = nameOf(button);
      if (!name) return;
      tip.textContent = name;
      tip.hidden = false;
      const view = viewer.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      const width = tip.offsetWidth || 0;
      const left = Math.max(8, Math.min(view.width - width - 8, rect.left - view.left + rect.width / 2 - width / 2));
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(rect.top - view.top - (tip.offsetHeight || 28) - 8)}px`;
      swallowClick = true;
      try { navigator.vibrate?.(8); } catch {}
    }, 500);
  }, true);
  viewer.addEventListener('pointermove', (e) => {
    if (tipFor && e.pointerId === tipFor.id && !swallowClick &&
        Math.hypot(e.clientX - tipFor.x, e.clientY - tipFor.y) > 10) hideTip();
  }, true);
  const endTip = (e) => {
    if (!tipFor || e.pointerId !== tipFor.id) return;
    clearTimeout(tipTimer);
    tipFor = null;
    if (tip && !tip.hidden) setTimeout(() => { if (!tipFor) tip.hidden = true; }, 900);
  };
  viewer.addEventListener('pointerup', endTip, true);
  viewer.addEventListener('pointercancel', (e) => { endTip(e); swallowClick = false; }, true);
  viewer.addEventListener('click', (e) => {
    if (swallowClick && tipTarget(e.target)) {
      swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  viewer.addEventListener('pointercancel', finish, true);
  viewer.addEventListener('click', (e) => {
    if (arranging && managedFrom(e.target)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  globalThis.addEventListener?.('resize', () => { if (active) render(); });

  return {
    // Whether a button sits in the shortcut row while that has to scroll.
    scrolls,
    // The shortcut buttons, in order. One that is gone leaves the screen, and
    // its place on it is forgotten.
    setShortcuts(list) {
      const gone = shortcuts.filter((b) => !list.includes(b));
      const floating = { ...layout.floating };
      let changed = false;
      for (const button of gone) {
        button.remove();
        if (floating[button.id]) { delete floating[button.id]; changed = true; }
      }
      if (changed) {
        layout = { ...layout, floating };
        save();
      }
      const more = shortcuts.length > 0 && list.some((b) => !shortcuts.includes(b));
      shortcuts = [...list];
      managed = [...fixed, ...shortcuts];
      for (const button of shortcuts) {
        if (homes.has(button)) continue;
        homes.set(button, { parent: viewer, next: null });
        if (!button.parentNode) viewer.append(button);
      }
      render();
      // A button just added is at the end of the row: show it.
      if (more && keys) keys.scrollLeft = keys.scrollWidth;
    },
    setActive(on) {
      if (active === on) return;
      active = on;
      render();
      // Once: tell how to see what a button is.
      if (on) {
        let told = false;
        try { told = storage?.getItem?.('tailremote.dockTipTold') === '1' || globalThis.localStorage?.getItem('tailremote.dockTipTold') === '1'; } catch {}
        if (!told) {
          showToast(t('dock.holdForName'), 5000);
          try { (storage || globalThis.localStorage)?.setItem('tailremote.dockTipTold', '1'); } catch {}
        }
      }
    },
    setKeyboardOpen(open) {
      // The keyboard and the key bar take the bottom: the bar goes away with
      // its room (not just its buttons), so no empty black strip is left.
      setClass(body, 'dock-kb', open);
      setClass(bar, 'dock-hidden', open);
      if (openButton) setClass(openButton, 'dock-hidden', open);
      if (open) setArranging(false);
    },
  };
}

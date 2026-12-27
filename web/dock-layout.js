// Touch screen mode: the keyboard, Apps and shortcut buttons live in a low
// bar at the bottom of the screen. The Mac's picture ends above the bar, so
// nothing is covered. The bar can be folded away (a small handle stays to
// open it again, and the picture takes the room back), and any button can be
// dragged out of the bar to stay on the screen where it is put, or dragged
// back into the bar. Arranging is a mode of its own (the move button in the
// bar), so dragging the keyboard button still drives the mouse and holding
// a shortcut still holds its keys.
//
// Shortcuts sit in a row of their own next to the keyboard and Apps buttons.
// When there are more than fit between the bar's left and right buttons, that
// row scrolls sideways.

import { localStore } from './api.js';

const STORAGE_KEY = 'tailremote.dockLayout';
const BUTTON_SIZE = 46;

export function readDockLayout(storage = localStore()) {
  let saved = {};
  try { saved = JSON.parse(storage?.getItem?.(STORAGE_KEY) || '{}') || {}; } catch {}
  const floating = {};
  for (const [id, pos] of Object.entries(saved.floating || {})) {
    const x = Number(pos?.x), y = Number(pos?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) floating[id] = { x: clamp01(x), y: clamp01(y) };
  }
  return { collapsed: saved.collapsed === true, floating };
}

export function writeDockLayout(layout, storage = localStore()) {
  try {
    storage?.setItem?.(STORAGE_KEY, JSON.stringify({ collapsed: Boolean(layout.collapsed), floating: layout.floating || {} }));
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

export function installDockLayout({
  viewer, bar, slots, keys = null, arrangeButton, doneButton, collapseButton, openButton, buttons, toolbar,
  onStripChange = () => {}, showToast = () => {}, t = (k) => k, storage,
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
  const body = globalThis.document?.body;

  const setClass = (node, name, on) => node?.classList?.[on ? 'add' : 'remove'](name);

  function placeFloating(button, pos) {
    const rect = viewer.getBoundingClientRect();
    button.style.setProperty('--fx', `${Math.round(pos.x * rect.width - BUTTON_SIZE / 2)}px`);
    button.style.setProperty('--fy', `${Math.round(pos.y * rect.height - BUTTON_SIZE / 2)}px`);
  }

  // Puts a row's buttons in their usual order (also after one is dragged out
  // and back). A row already in order is left alone: moving a button lets go
  // of a finger on it.
  function order(row, wanted) {
    const now = [...row.children].filter((node) => wanted.includes(node));
    if (now.length === wanted.length && now.every((node, i) => node === wanted[i])) return;
    const end = row === slots && keys?.parentNode === slots ? keys : null;
    for (const button of wanted) row.insertBefore(button, end);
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
      const inBar = (button) => !layout.floating[button.id];
      order(slots, fixed.filter(inBar));
      if (keys) order(keys, shortcuts.filter(inBar));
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
  viewer.addEventListener('pointerdown', (e) => {
    if (!arranging) return;
    const button = managedFrom(e.target);
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    drag = { button, id: e.pointerId, moved: false, x: e.clientX, y: e.clientY, scrolls: scrolls(button) };
    try { button.setPointerCapture?.(e.pointerId); } catch {}
  }, true);
  viewer.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault();
    e.stopPropagation();
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    // Sideways in a row that scrolls: scrolling it, not taking a button out.
    if (!drag.moved && drag.scrolls && Math.abs(dx) > Math.abs(dy)) return;
    drag.moved = true;
    const rect = viewer.getBoundingClientRect();
    const { button } = drag;
    if (button.parentNode !== viewer) viewer.insertBefore(button, bar);
    setClass(button, 'dock-in-bar', false);
    setClass(button, 'dock-floating', true);
    setClass(button, 'dock-dragging', true);
    placeFloating(button, { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height });
  }, true);
  const finish = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    const { button, moved } = drag;
    drag = null;
    setClass(button, 'dock-dragging', false);
    try { button.releasePointerCapture?.(e.pointerId); } catch {}
    if (moved && e.type === 'pointerup') {
      const barTop = bar.hidden ? NaN : bar.getBoundingClientRect().top;
      const place = dropPlacement({ x: e.clientX, y: e.clientY, viewer: viewer.getBoundingClientRect(), barTop });
      const floating = { ...layout.floating };
      if (place) floating[button.id] = place;
      else delete floating[button.id];
      layout = { ...layout, floating };
      save();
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

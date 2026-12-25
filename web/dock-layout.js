// Touch screen mode: the keyboard, Apps and hold-key buttons live in a low
// bar at the bottom of the screen. The Mac's picture ends above the bar, so
// nothing is covered. The bar can be folded away (a small handle stays to
// open it again, and the picture takes the room back), and any button can be
// dragged out of the bar to stay on the screen where it is put, or dragged
// back into the bar. Arranging is a mode of its own (the move button in the
// bar), so dragging the keyboard button still drives the mouse and holding
// the hold key still holds the key.

const STORAGE_KEY = 'tailremote.dockLayout';
const BUTTON_SIZE = 46;

export function readDockLayout(storage = globalThis.localStorage) {
  let saved = {};
  try { saved = JSON.parse(storage?.getItem?.(STORAGE_KEY) || '{}') || {}; } catch {}
  const floating = {};
  for (const [id, pos] of Object.entries(saved.floating || {})) {
    const x = Number(pos?.x), y = Number(pos?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) floating[id] = { x: clamp01(x), y: clamp01(y) };
  }
  return { collapsed: saved.collapsed === true, floating };
}

export function writeDockLayout(layout, storage = globalThis.localStorage) {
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
  viewer, bar, slots, arrangeButton, doneButton, collapseButton, openButton, buttons, toolbar,
  onStripChange = () => {}, showToast = () => {}, t = (k) => k, storage,
}) {
  const managed = buttons.filter(Boolean);
  if (!viewer || !bar || !slots || !managed.length) return { setActive() {}, setKeyboardOpen() {} };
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
        if (button.parentNode !== slots) slots.append(button);
        setClass(button, 'dock-floating', false);
        setClass(button, 'dock-in-bar', true);
        button.style.removeProperty('--fx');
        button.style.removeProperty('--fy');
      }
    }
    // Keep the bar's buttons in their usual order (keyboard, Apps, hold key),
    // also after one is dragged out and back.
    for (const button of managed) if (button.parentNode === slots) slots.append(button);
    if (toolbar) {
      if (active && toolbar.parentNode !== bar) {
        bar.insertBefore(toolbar, tools);
      } else if (!active && toolbar.parentNode !== toolbarHome.parent) {
        toolbarHome.parent.insertBefore(toolbar, toolbarHome.next?.parentNode === toolbarHome.parent ? toolbarHome.next : null);
      }
    }
    if (!active || collapsed) setArranging(false);
    const nextStrip = active && !collapsed;
    setClass(body, 'dock-strip', nextStrip);
    if (nextStrip !== strip) {
      strip = nextStrip;
      onStripChange(strip);
    }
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

  // While arranging, the buttons are moved, not used: these run in the
  // capture phase on the viewer, before the buttons' own handlers.
  const managedFrom = (target) => managed.find((b) => b === target || b.contains?.(target));
  viewer.addEventListener('pointerdown', (e) => {
    if (!arranging) return;
    const button = managedFrom(e.target);
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    drag = { button, id: e.pointerId, moved: false, x: e.clientX, y: e.clientY };
    try { button.setPointerCapture?.(e.pointerId); } catch {}
  }, true);
  viewer.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault();
    e.stopPropagation();
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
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
  viewer.addEventListener('pointercancel', finish, true);
  viewer.addEventListener('click', (e) => {
    if (arranging && managedFrom(e.target)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  globalThis.addEventListener?.('resize', () => { if (active) render(); });

  return {
    setActive(on) {
      if (active === on) return;
      active = on;
      render();
    },
    setKeyboardOpen(open) {
      setClass(bar, 'dock-hidden', open);
      if (openButton) setClass(openButton, 'dock-hidden', open);
      if (open) setArranging(false);
    },
  };
}

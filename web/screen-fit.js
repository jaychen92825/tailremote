// On a computer, the Mac's virtual display takes the shape of what shows it:
// always in full screen, and in the window too when that was chosen (Scale:
// Fill window). So the picture reaches every edge without being stretched or
// cut. A physical display keeps its size.

const SETTLE_MS = 500; // a window being dragged, or sliding into full screen

/** How much of the area stays empty beside the picture, in CSS pixels. */
export function emptyBeside(display, area) {
  if (!(display?.width > 0 && display?.height > 0 && area?.width > 0 && area?.height > 0)) return 0;
  const scale = Math.min(area.width / display.width, area.height / display.height);
  return Math.max(area.width - display.width * scale, area.height - display.height * scale);
}

/**
 * `follows`: the window's size was chosen for the display. `target(hiDPI)`: the
 * mode for the area there is now, `current(display)` the display's own in the
 * same units. `resize(mode)` answers with the display as it became, or nothing
 * if the Mac kept the old mode.
 */
export function createScreenFit({ isFull, follows, canResize, getDisplay, getArea, target, current, resize,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = 0;
  let busy = false;
  let again = false;
  let before = null; // the mode to go back to after full screen, and the one set for it

  const same = (a, b) => a.width === b.width && a.height === b.height;

  async function fit() {
    if (busy) { again = true; return; }
    const display = getDisplay();
    if (!display?.isVirtual || !canResize()) return;
    if (before && before.id !== display.id) before = null;
    const full = isFull();
    const now = current(display);
    let next = null;
    if (full || follows()) {
      // In full screen a size with the same shape was chosen for its text size.
      const wanted = target(now.hiDPI);
      if (!same(wanted, now) && (!full || emptyBeside(display, getArea()) > 2)) next = wanted;
    } else if (before) {
      // Changed by hand meanwhile: that stays.
      if (same(before.set, now)) next = before.mode;
      before = null;
    }
    if (!next) return;
    busy = true;
    try {
      const updated = await resize(next);
      if (!updated) return;
      if (full && !follows()) before = { id: display.id, mode: before?.mode ?? now, set: current(updated) };
    } finally {
      busy = false;
      if (again) { again = false; schedule(); }
    }
  }

  function schedule(delay = SETTLE_MS) {
    clearTimer(timer);
    timer = setTimer(fit, delay);
  }
  return { fit, schedule, forget: () => { before = null; } };
}

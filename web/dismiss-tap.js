// A tap outside an open menu or panel closes it, and does nothing else: the
// finger lands on the remote picture, and without this the same tap would
// also click whatever is under it on the Mac.

const WINDOW_MS = 150; // pointerdown and touchstart are the same touch
let dismissedAt = -Infinity;

/** Call from the pointerdown that closed a menu or panel. */
export function noteDismissTap(event, now = performance.now()) {
  if (event?.pointerType === 'touch') dismissedAt = now;
}

/** True once, for the touchstart that belongs to that pointerdown. */
export function takeDismissTap(now = performance.now()) {
  const taken = now - dismissedAt < WINDOW_MS;
  dismissedAt = -Infinity;
  return taken;
}

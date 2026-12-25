// The phone's back gesture (Android's back swipe or button, the edge swipe in
// mobile browsers) used to leave the page at once and with it the connection,
// so one stray swipe at the edge ended the session. While connected, the page
// keeps one extra history entry: the first back only shows a note, a second
// one within a moment leaves.
//
// Browsers skip history entries made without a tap by the user, so the entry
// is added on a tap, and again on the first tap after the note has gone.

export const BACK_AGAIN_MS = 2500;
const MARK = 'trBackGuard';

export function createBackGuard({
  isActive,
  onFirstBack,
  history = globalThis.history,
  location = globalThis.location,
  now = () => performance.now(),
}) {
  // A page loaded again on top of its old entry (a reload) still has it.
  let armed = Boolean(history.state?.[MARK]);
  let openUntil = 0;

  return {
    /** On a tap: adds the entry when there is a session to protect. */
    arm() {
      if (armed || !isActive() || now() < openUntil) return;
      armed = true;
      history.pushState({ [MARK]: true }, '', location.href);
    },
    /** On popstate: true when this back was only the guard's own entry. */
    onPopState(event) {
      if (event.state?.[MARK]) { // forward again, onto the entry
        armed = true;
        return true;
      }
      if (!armed) return false;
      armed = false;
      if (!isActive()) {
        // Nothing to protect any more: go where the person meant to go.
        history.back();
        return true;
      }
      openUntil = now() + BACK_AGAIN_MS;
      onFirstBack();
      return true;
    },
  };
}

/**
 * Whether the page needs it. Not in an app on the iPhone or iPad home screen:
 * there is no back gesture there, and an extra entry would add one.
 */
export function needsBackGuard(touchViewer, nav = globalThis.navigator) {
  if (!touchViewer) return false;
  let standalone = nav?.standalone === true;
  try { standalone ||= globalThis.top?.navigator?.standalone === true; } catch {}
  return !standalone;
}

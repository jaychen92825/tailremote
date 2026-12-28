// Stops the picture while nobody looks at it, and keeps the connection: the
// Mac then captures and encodes nothing, and hardly anything is sent. Sound,
// microphone, clipboard and files go on.
//
// Two reasons to sleep:
// - The page is in the background. The Mac counts the seconds itself
//   (`video-sleep:15`), since a phone freezes such a page before they are over.
// - The page is in front, but nothing was touched for a while (a setting). It
//   can't be told from the browser whether another window covers this one.
// Not while the mini window shows the picture, and not for want of input while
// the Mac plays sound (watching a film).
//
// The last picture stays on show. Until a new one has arrived nothing is
// passed on to the Mac: it would hit whatever is there by now.
import { readStorage, writeStorage } from './api.js';
import { getLanguage, t } from './i18n.js';
import { inPip } from './pip.js';

export const SLEEP_CHOICES = [0, 5, 10, 30]; // minutes; 0: only in the background
const DEFAULT_MINUTES = 10;
const KEY = 'tailremote.sleepAfter';
const HIDDEN_SECONDS = 15;
const TICK_MS = 5000;
// The Mac has to have been silent this long, so a quiet scene of a film is no
// reason to pause it.
const SILENT_MS = 60_000;
// Over one tick, about -64 dB; silence is 0.
const SOUND_ENERGY = 2e-6;
// The browser reports moves of a mouse that lies still when something under it
// changes, as the note does by coming up.
const MOVED_PX = 6;

export function readSleepAfter() {
  const raw = readStorage('localStorage', KEY);
  const value = raw === null || raw === '' ? NaN : Number(raw);
  return SLEEP_CHOICES.includes(value) ? value : DEFAULT_MINUTES;
}

export function writeSleepAfter(minutes) {
  writeStorage('localStorage', KEY, String(minutes));
}

/** All sound received so far, as energy (see totalAudioEnergy in WebRTC statistics). */
export async function readSoundEnergy(pc) {
  try {
    for (const report of (await pc.getStats()).values()) {
      if (report.type === 'inbound-rtp' && report.kind === 'audio') return Number(report.totalAudioEnergy) || 0;
    }
  } catch {}
  return 0;
}

export function createPictureSleep({
  getSession,
  video,
  // The Mac knows the messages, and there is a picture to pause.
  supported,
  hasPicture,
  audible,
  isPicture,
  readFrames,
  watchPicture,
  beforeSleep,
  onChange,
  minutes = readSleepAfter,
  soundEnergy = readSoundEnergy,
  doc = document,
  win = window,
  now = () => Date.now(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  // Asleep from `due` on, for as long as this is set.
  let sleep = null; // { session, due }
  let waking = null; // { session, quiet }
  let lastActivity = now();
  let sound = null; // { session, energy, heardAt }
  let mouse = null;
  let told = 'awake';
  const swallowed = new Set();
  const heldBack = new Set();

  const state = () => {
    const session = getSession();
    if (waking?.session === session && session) return 'waking';
    return sleep && sleep.session === session && now() >= sleep.due ? 'asleep' : 'awake';
  };
  const holding = () => state() !== 'awake';
  const tell = () => {
    const next = state();
    if (next === told) return;
    told = next;
    onChange?.(next, { since: sleep?.due ?? null, quiet: Boolean(waking?.quiet) });
  };
  const ready = () => {
    const session = getSession();
    return Boolean(supported() && session?.pc?.connectionState === 'connected' && session.isInputHealthy?.() && hasPicture());
  };

  function start(seconds) {
    const session = getSession();
    if (!session?.sendRaw(seconds ? `video-sleep:${seconds}` : 'video-sleep')) return;
    waking = null;
    sleep = { session, due: now() + seconds * 1000 };
    tell();
  }

  function wake({ quiet = false } = {}) {
    if (!sleep) return;
    const { session, due } = sleep;
    sleep = null;
    if (session !== getSession()) {
      tell();
      return;
    }
    // Counted before the Mac hears of it, or the new picture could be in it.
    const before = readFrames(session);
    session.sendRaw('video-wake');
    // The Mac started counting after this page did: it hasn't stopped yet.
    if (now() < due) return;
    waking = { session, quiet };
    tell();
    watchPicture?.(session);
    void untilPicture(waking, before);
  }

  // How long to wait at most is not decided here: watchPicture connects anew
  // when nothing comes, and then there is another session.
  async function untilPicture(mine, before) {
    const first = await before;
    const started = now();
    let asked = 0;
    while (waking === mine && mine.session === getSession()) {
      const frames = await readFrames(mine.session);
      if (first === null || frames === null ? now() - started > 800 : frames > first) break;
      // The Mac hadn't stopped after all, and its screen stands still.
      if (now() - started > 1000 * (asked + 1)) {
        asked += 1;
        mine.session.sendRaw('request-keyframe');
      }
      await wait(50);
    }
    if (waking !== mine) return;
    // Decoded; on show with the next frame or two.
    await wait(40);
    if (waking !== mine) return;
    waking = null;
    lastActivity = now();
    tell();
  }

  function activity() {
    lastActivity = now();
    if (doc.visibilityState === 'visible') wake();
  }

  async function tick() {
    // A new connection starts with its picture on.
    if (sleep && sleep.session !== getSession()) sleep = null;
    if (waking && waking.session !== getSession()) waking = null;
    tell();
    if (sleep || waking || !ready() || inPip(video, doc)) return;
    if (doc.visibilityState !== 'visible') {
      start(HIDDEN_SECONDS);
      return;
    }
    const limit = minutes() * 60_000;
    const idle = () => now() - lastActivity;
    if (!limit || idle() < limit - SILENT_MS) {
      sound = null;
      return;
    }
    if (audible()) {
      const session = getSession();
      const energy = await soundEnergy(session.pc);
      if (sound?.session !== session || energy - sound.energy > SOUND_ENERGY) sound = { session, energy, heardAt: now() };
      sound.energy = energy;
      if (now() - sound.heardAt < SILENT_MS - TICK_MS) return;
      // Things may have changed while the statistics were read.
      if (session !== getSession() || sleep || waking || !ready() || doc.visibilityState !== 'visible' || inPip(video, doc)) return;
    }
    if (idle() < limit) return;
    beforeSleep?.();
    start(0);
  }

  const onVisibility = () => {
    if (doc.visibilityState === 'visible') {
      lastActivity = now();
      wake({ quiet: true });
    } else {
      waking = null;
      if (!sleep && ready() && !inPip(video, doc)) start(HIDDEN_SECONDS);
      tell();
    }
  };
  const onMiniWindow = () => {
    if (inPip(video, doc)) {
      wake({ quiet: true });
    } else if (doc.visibilityState !== 'visible' && !sleep && ready()) {
      start(HIDDEN_SECONDS);
    }
  };
  const onMove = (event) => {
    const { screenX: x, screenY: y } = event;
    if (mouse && Math.hypot(x - mouse.x, y - mouse.y) < MOVED_PX) return;
    const known = mouse !== null;
    mouse = { x, y };
    if (known || !holding()) activity();
  };
  const onKeyDown = (event) => {
    const keep = holding() && isPicture(event.target);
    activity();
    if (!keep) return;
    swallowed.add(event.code);
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onKeyUp = (event) => {
    if (!swallowed.delete(event.code)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  doc.addEventListener('visibilitychange', onVisibility);
  for (const name of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) {
    video.addEventListener(name, onMiniWindow);
  }
  win.addEventListener('pointermove', onMove, { capture: true, passive: true });
  for (const name of ['pointerdown', 'wheel']) {
    win.addEventListener(name, activity, { capture: true, passive: true });
  }
  // The window itself, not something in it that is given the focus.
  win.addEventListener('focus', (event) => { if (event.target === win) activity(); });
  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keyup', onKeyUp, true);
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();

  return {
    get state() { return state(); },
    tick,
    /**
     * Whether an input may go to the Mac. Not while the picture is an old one,
     * and what was held back then doesn't end there either.
     */
    allow(event) {
      const press = event?.type === 'pointer' ? 'button' + (event.button || 0) : event?.type === 'key' ? event.code : null;
      if (press && event.action === 'up') return !heldBack.delete(press);
      if (!holding()) {
        if (press && event.action === 'down') heldBack.delete(press);
        return true;
      }
      if (press && event.action === 'down') heldBack.add(press);
      return event?.type === 'pointer' && event.action === 'move' && !event.buttons;
    },
  };
}

/** The note over the paused picture. It also takes the click that wakes it. */
export function createSleepNote({ parent, before, touchViewer }) {
  const note = document.createElement('div');
  note.id = 'sleepNote';
  note.hidden = true;
  note.setAttribute('role', 'status');
  const title = document.createElement('p');
  title.className = 'sleepTitle';
  const hint = document.createElement('p');
  const since = document.createElement('p');
  since.className = 'sleepSince';
  note.append(title, hint, since);
  parent.insertBefore(note, before);
  note.addEventListener('contextmenu', (event) => event.preventDefault());
  let later = 0;
  return {
    element: note,
    show(state, { since: at, quiet } = {}) {
      clearTimeout(later);
      if (state === 'awake') {
        note.hidden = true;
        return;
      }
      if (state === 'asleep') {
        title.textContent = t('sleep.title');
        hint.textContent = t(touchViewer ? 'sleep.hintTouch' : 'sleep.hint');
        const time = new Date(at).toLocaleTimeString(getLanguage(), { hour: 'numeric', minute: '2-digit' });
        since.textContent = t('sleep.since', { time });
      } else {
        // Usually over before one could read it.
        later = setTimeout(() => {
          note.classList.remove('quiet');
          title.textContent = t('sleep.waking');
          hint.textContent = since.textContent = '';
        }, 400);
      }
      note.classList.toggle('quiet', state === 'waking' && Boolean(quiet));
      note.hidden = false;
    },
  };
}

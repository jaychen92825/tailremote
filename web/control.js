// Who operates the Mac when several devices are connected to it (ControlDesk
// on the Mac decides): one does, the others watch and can ask for it. The Mac
// says who over the session's data channel, `control:{…}`; a host that never
// says anything lets everybody operate, as before.
import { t } from './i18n.js';

// How long a new connection waits for the Mac to say who operates.
const HEAR_MS = 3000;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

export function createControl({
  parent,
  before,
  giveButton,
  getSession,
  showToast,
  restoreFocus = () => {},
  // (watching): this device only watches from now on, or operates again.
  onChange = () => {},
  now = () => performance.now(),
}) {
  let state = null; // what the Mac said last
  let until = 0; // when the one who asked gets it
  let choosing = false; // whom to hand over to
  let ticking = 0;
  let hearing = 0;

  const note = el('div');
  note.id = 'controlNote';
  note.setAttribute('role', 'status');
  note.hidden = true;
  const text = el('span');
  // Read out once, not every second.
  const count = el('span', 'controlCount');
  count.setAttribute('aria-hidden', 'true');
  const words = el('div', 'controlWords');
  words.append(text, count);
  const buttons = el('div', 'controlButtons');
  note.append(words, buttons);
  parent.insertBefore(note, before);

  const watching = () => state?.operates === false;
  const say = (word) => getSession()?.sendRaw('control-' + word);
  const named = (name) => name || t('control.someone');

  let shown = '';
  function show(key, said, actions = []) {
    text.textContent = said;
    if (key === shown) return;
    // The buttons stay as they are while only the seconds change: one that is
    // being pressed must not go.
    shown = key;
    note.hidden = !key;
    buttons.replaceChildren(...actions.map(([label, run, primary]) => {
      const button = el('button', primary ? 'primary' : '', label);
      button.type = 'button';
      button.onpointerdown = (event) => event.preventDefault();
      button.onclick = (event) => {
        event.stopPropagation();
        run();
        restoreFocus();
      };
      return button;
    }));
  }

  function render() {
    const asking = state?.asking;
    const left = Math.max(0, Math.ceil((until - now()) / 1000));
    clearTimeout(ticking);
    if (asking && left > 0) ticking = setTimeout(render, 250);
    count.textContent = asking ? t('control.seconds', { n: left }) : '';
    const others = state?.operates ? state.others || [] : [];
    if (giveButton) {
      giveButton.hidden = !others.length;
      const label = others.length === 1 ? t('control.giveTo', { name: named(others[0].name) }) : t('control.give');
      giveButton.querySelector('.btnLabel').textContent = label;
      giveButton.setAttribute('aria-label', label);
    }
    if (!others.length) choosing = false;
    if (watching()) {
      if (asking) show('asked', t('control.asked'), [[t('control.cancel'), () => say('cancel')]]);
      else if (typeof state.by === 'string') show('watching', t('control.watching', { name: named(state.by) }), [[t('control.ask'), () => say('ask'), true]]);
      else show('free', t('control.free'), [[t('control.take'), () => say('ask'), true]]);
    } else if (asking) {
      show('wanted', t('control.wanted', { name: named(asking.name) }), [
        [t('control.no'), () => say('no')],
        [t('control.yes'), () => say('yes'), true],
      ]);
    } else if (choosing) {
      show('choose:' + others.map((o) => o.id).join(), t('control.choose'), [
        ...others.map((o) => [named(o.name), () => give(o)]),
        [t('control.cancel'), () => { choosing = false; render(); }],
      ]);
    } else show('', '');
  }

  function give(other) {
    choosing = false;
    say('give:' + other.id);
    render();
  }

  function apply(next) {
    const was = watching();
    const known = new Set((state?.others || []).map((o) => o.id));
    const operated = state?.operates === true;
    state = next;
    until = next?.asking ? now() + next.asking.ms : 0;
    // The room the buttons and the picture's own pointer take is styled with this.
    document.body.classList.toggle('watching', watching());
    render();
    if (was !== watching()) {
      if (was) showToast(t('control.yours'), 4000);
      onChange(watching());
    } else if (operated && next?.operates) {
      const joined = (next.others || []).find((o) => !known.has(o.id));
      if (joined) showToast(t('control.joined', { name: named(joined.name) }), 4000);
    }
  }

  if (giveButton) {
    giveButton.onclick = () => {
      const others = state?.others || [];
      if (others.length === 1) return give(others[0]);
      choosing = others.length > 1;
      render();
    };
  }

  return {
    get watching() { return watching(); },
    /** A connection opened: the Mac may have said it before anybody could hear. */
    opened(session) {
      session.sendRaw('control-hello');
      clearTimeout(hearing);
      hearing = setTimeout(() => { if (getSession() === session && state) apply(null); }, HEAR_MS);
    },
    /** Disconnected for good. */
    reset() {
      clearTimeout(hearing);
      state = null;
      document.body.classList.remove('watching');
      render();
    },
    /** Whether a message from the Mac was about this. */
    receive(message) {
      if (typeof message !== 'string' || !message.startsWith('control:')) return false;
      const said = message.slice('control:'.length);
      if (said === 'declined' || said === 'busy') {
        showToast(t('control.' + said), 5000);
        return true;
      }
      clearTimeout(hearing);
      try { apply(JSON.parse(said)); } catch {}
      return true;
    },
    /** Whether an input may go to the Mac. What is tried while watching points at the note. */
    allow(event) {
      if (!watching()) return true;
      if (event?.action === 'down' && !event.repeat) {
        note.classList.remove('nudged');
        void note.offsetWidth;
        note.classList.add('nudged');
      }
      return false;
    },
    refresh: () => {
      shown = '';
      render();
    },
  };
}

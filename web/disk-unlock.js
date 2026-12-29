// Helping another Mac past its disk password (see DiskUnlock.swift on the Mac).
// After a restart a Mac with FileVault answers nobody but SSH. This page keeps
// a card of each Mac it was connected to: who it is and where it lives at
// home. Connected to another Mac of the same home, it sends that one the card
// and the password typed here, and the Mac passes the password on.
//
// The cards are in this browser's storage for the address of the page, so
// Macs know of each other here only where they share it: on the remote page.

import { api } from './api.js';
import { t } from './i18n.js';

const CARDS = 'tailremote.diskCards';
/** Set by the remote page when somebody there asks to unlock a Mac. */
export const WANTED = 'tailremote.diskUnlockFor';

export function readCards(storage = globalThis.localStorage) {
  try {
    const cards = JSON.parse(storage.getItem(CARDS) || '{}');
    return cards && typeof cards === 'object' && !Array.isArray(cards) ? cards : {};
  } catch { return {}; }
}

/** Keeps a Mac's card; without one (Remote Login was turned off, say) the old one goes. */
export function keepCard(id, card, storage = globalThis.localStorage) {
  if (!id) return;
  const cards = readCards(storage);
  if (card) cards[id] = card;
  else delete cards[id];
  try { storage.setItem(CARDS, JSON.stringify(cards)); } catch {}
}

export function otherMacs(id, storage = globalThis.localStorage) {
  return Object.entries(readCards(storage)).filter(([key, card]) => key !== id && card?.name).map(([key, card]) => ({ id: key, card }));
}

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function installDiskUnlock({ button, viewer, getHost, restoreFocus = () => {}, checkEvery = 3000, checks = 30 }) {
  let own = null;
  let asked = false;
  let note = null;
  let sheet = null;

  const others = () => (own ? otherMacs(own) : []);
  const look = (card, thorough) => api('/api/disk-unlock/look', 'POST', { card, thorough }, { timeoutMs: 45_000 }).then((r) => r.state);

  /** With the first picture of a Mac: keep its card, and see whether another one waits. */
  async function connected() {
    if (asked || getHost()?.platform !== 'macos' || getHost().loginWindow) return;
    asked = true;
    try {
      const { id, card } = await api('/api/disk-unlock');
      own = id;
      keepCard(id, card);
    } catch {
      return; // a Mac app from before this
    }
    const macs = others();
    button.hidden = !macs.length;
    let wanted = null;
    try {
      wanted = sessionStorage.getItem(WANTED);
      sessionStorage.removeItem(WANTED);
    } catch {}
    const asking = macs.find((mac) => mac.id === wanted);
    if (asking) return open(asking);
    for (const mac of macs) {
      if (await look(mac.card, false).catch(() => '') === 'locked' && !sheet) return tell(mac);
    }
  }

  function tell(mac) {
    note?.remove();
    note = el('div');
    note.id = 'diskNote';
    note.setAttribute('role', 'status');
    const yes = el('button', 'primary', t('disk.enter'));
    const no = el('button', '', t('disk.later'));
    yes.type = no.type = 'button';
    yes.onclick = () => open(mac);
    no.onclick = () => { note.remove(); restoreFocus(); };
    note.append(el('span', '', t('disk.waiting', { name: mac.card.name })), no, yes);
    viewer.append(note);
  }

  function open(mac) {
    note?.remove();
    sheet?.close();
    const names = { name: mac?.card.name, user: mac?.card.user, helper: getHost()?.name };
    const back = el('div', 'unlockSheetBack');
    const form = el('form', 'unlockSheet');
    form.setAttribute('role', 'dialog');
    form.setAttribute('aria-modal', 'true');
    const title = el('div', 'unlockSheetTitle', mac ? t('disk.title', names) : t('disk.button'));
    const text = el('div', 'unlockSheetText');
    text.setAttribute('role', 'status');
    const list = el('div', 'unlockSheetList');
    const field = el('input');
    field.type = 'password';
    field.autocomplete = 'off';
    field.placeholder = t('disk.password');
    field.setAttribute('aria-label', t('disk.password'));
    const row = el('div', 'unlockSheetRow');
    const cancel = el('button', '', t('unlock.cancel'));
    cancel.type = 'button';
    const go = el('button', 'primary');
    go.type = 'submit';
    row.append(cancel, go);
    form.append(title, text, list, field, row);
    back.append(form);
    document.body.append(back);
    const me = sheet = { close: () => { field.value = ''; back.remove(); if (sheet === me) sheet = null; restoreFocus(); } };
    const here = () => sheet === me;
    cancel.onclick = me.close;
    back.onclick = (e) => { if (e.target === back && !field.value) me.close(); };
    form.onkeydown = (e) => { if (e.key === 'Escape') me.close(); };

    let next = null;
    /** What it says, and what the button on the right does (nothing: no button). */
    const show = (words, action = null, run = null, { ask = false } = {}) => {
      if (!here()) return;
      text.textContent = words;
      field.hidden = !ask;
      go.hidden = !action;
      go.textContent = action || '';
      cancel.textContent = t(action || !run ? 'unlock.cancel' : 'disk.close');
      next = run;
      if (ask) field.focus();
    };
    const ending = (words) => show(words, null, me.close);
    const askFor = (words) => show(words, t('disk.action'), send, { ask: true });
    form.onsubmit = (e) => { e.preventDefault(); next?.(); };

    function answer(state) {
      if (state === 'locked') askFor(t('disk.text', names));
      else if (state === 'running') ending(t('disk.running', names));
      else show(t(state === 'unrecognized' ? 'disk.unrecognized' : 'disk.missing', names), t('disk.again'), find);
    }
    async function find() {
      show(t('disk.looking', names));
      try { answer(await look(mac.card, true)); } catch (error) { show(error.message, t('disk.again'), find); }
    }
    async function send() {
      const password = field.value;
      if (!password) return;
      field.value = '';
      show(t('disk.sending', names));
      try {
        const { state } = await api('/api/disk-unlock', 'POST', { card: mac.card, password }, { timeoutMs: 58_000 });
        if (state === 'wrong-password') return askFor(t('disk.wrong'));
        if (state !== 'sent') return answer(state);
      } catch (error) {
        return askFor(error.message);
      }
      ending(t('disk.opening', names));
      // It hangs up, opens the disk and starts everything else.
      let last = 'locked';
      for (let i = 0; i < checks && here(); i += 1) {
        await pause(checkEvery);
        last = await look(mac.card, false).catch(() => last);
        if (last === 'running') return ending(t(mac.card.loginWindow ? 'disk.done' : 'disk.doneNoLogin', names));
      }
      if (last === 'locked') askFor(t('disk.failed'));
      else ending(t('disk.unsure', names));
    }

    if (mac) { find(); return; }
    show('');
    text.hidden = true;
    for (const one of others()) {
      const pick = el('button', '', one.card.name);
      pick.type = 'button';
      pick.onclick = () => open(one);
      list.append(pick);
    }
  }

  button.onclick = () => {
    const macs = others();
    open(macs.length === 1 ? macs[0] : null);
  };
  return { connected };
}

// What the remote page looks like: the Mac on the screen, the words under it,
// the buttons, and the sheets. app.js decides what to show and when.
import { $, tr } from './remote.js';

/**
 * A laptop with the face from the app's icon on its screen. The CSS shows it
 * asleep, waking, awake or stuck (data-face on it or an element around it),
 * and `--lit` (0 to 1) is how much of the screen is lit.
 */
export function macDrawing(id) {
  return `<svg class="mac" viewBox="0 0 320 200" aria-hidden="true">
<defs><linearGradient id="${id}-lit" x2=".85" y2="1"><stop stop-color="#39c8f4"/><stop offset="1" stop-color="#0071e1"/></linearGradient>
<clipPath id="${id}-glass"><rect x="41" y="13" width="238" height="154" rx="7"/></clipPath></defs>
<rect class="lid" x="33" y="5" width="254" height="173" rx="15"/>
<g clip-path="url(#${id}-glass)"><rect class="glass" x="41" y="13" width="238" height="154"/>
<rect class="light" x="41" y="13" width="238" height="154" fill="url(#${id}-lit)"/></g>
<path class="notch" d="M141 12h38v5q0 5-5 5h-28q-5 0-5-5Z"/>
<g class="face"><path class="open" d="M130 78v11M190 78v11"/><path class="shut" d="M121 83q9 7 18 0M181 83q9 7 18 0"/>
<path class="smile" d="M137 108q23 21 46 0"/><path class="rest" d="M147 113q13 8 26 0"/><path class="flat" d="M145 115h30"/></g>
<path class="base" d="M6 178h308v5q0 11-14 11H20q-14 0-14-11Z"/><path class="groove" d="M132 178.7h56q0 6-8 6h-40q-8 0-8-6Z"/></svg>`;
}

/** The real steps on both devices, for a phone without a paired Mac. */
export function pairingSteps() {
  return [
    tr('On the Mac, click the TailRemote icon in the menu bar.', '在 Mac 上，点菜单栏里的 TailRemote 图标。'),
    tr('Choose Remote Access Without Tailscale, then Pair a Phone.', '选「免 Tailscale 远程访问」，再选「配对手机」。'),
    tr('Scan the code with this phone\'s camera, then click Allow on the Mac.', '用这台手机的相机扫码，然后在 Mac 上点「允许」。'),
  ];
}

export function fillSteps(list) {
  list.replaceChildren(...pairingSteps().map((text) => {
    const item = document.createElement('li');
    const words = document.createElement('span');
    words.textContent = text;
    item.append(words);
    return item;
  }));
  return list;
}

/** "Today 22:01", "Yesterday 09:15", "12 December": when a Mac was last used. */
export function whenText(time, now = Date.now(), language = navigator.language) {
  const day = (t) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((day(now) - day(time)) / 86_400_000);
  const clock = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit' }).format(time);
  if (days === 0) return tr(`today ${clock}`, `今天 ${clock}`);
  if (days === 1) return tr(`yesterday ${clock}`, `昨天 ${clock}`);
  const sameYear = new Date(time).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(language, { day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) }).format(time);
}

export function macNote(mac) {
  if (mac.needsRepair) return tr('Needs pairing again', '需要重新配对');
  if (mac.lastConnected) return tr(`Last connected ${whenText(mac.lastConnected)}`, `上次连接：${whenText(mac.lastConnected)}`);
  return tr('Paired and ready', '已配对，可以连接');
}

function button(id, action) {
  const b = $(id);
  b.hidden = !action;
  b.textContent = action?.label || '';
  b.onclick = action ? () => action.run() : null;
}

/**
 * One screen: `view` is "mac" (one Mac, large), "list" or "guide";
 * primary/secondary are { label, run }.
 */
export function show({ view = 'mac', face = 'asleep', lit = 0, title = '', text = '', primary = null, secondary = null, back = null }) {
  const home = $('home');
  if (!$('machine').firstChild) $('machine').innerHTML = macDrawing('hero');
  home.dataset.view = view;
  home.dataset.face = face;
  home.style.setProperty('--lit', String(lit));
  $('title').textContent = title;
  // Only when it changes: this line is read out by screen readers.
  if ($('status').textContent !== text) $('status').textContent = text;
  $('macs').hidden = view !== 'list';
  $('guide').hidden = view !== 'guide';
  if (view === 'guide') fillSteps($('guide'));
  $('back').hidden = !back;
  $('back').onclick = back;
  $('logo').hidden = Boolean(back);
  button('primary', primary);
  button('secondary', secondary);
}

export function showMacs(macs, { open, manage }) {
  $('macs').replaceChildren(...macs.map((mac, i) => {
    const item = document.createElement('li');
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'macRow';
    row.innerHTML = macDrawing('mac' + i) + '<span><strong></strong><small></small></span>';
    row.querySelector('strong').textContent = mac.name;
    row.querySelector('small').textContent = macNote(mac);
    row.onclick = () => open(mac);
    const more = $('more').cloneNode(true);
    more.removeAttribute('id');
    more.setAttribute('aria-label', tr(`Options for ${mac.name}`, `${mac.name} 的选项`));
    more.onclick = () => manage(mac);
    item.append(row, more);
    return item;
  }));
}

/** Opens the sheet with a title and nodes; a tap outside or Back closes it. */
export function openSheet(title, ...nodes) {
  const sheet = $('sheet');
  $('sheetTitle').textContent = title;
  $('sheetBody').replaceChildren(...nodes);
  if (!sheet.open) sheet.showModal();
}

export function closeSheet() { if ($('sheet').open) $('sheet').close(); }

export function closeOnOutsideTap(dialog) {
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientY < box.top || event.clientX < box.left || event.clientX > box.right) dialog.close();
  });
}

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function menuItem(label, run, className = '') {
  const item = el('button', 'menuItem ' + className, label);
  item.type = 'button';
  item.onclick = run;
  return item;
}

export function sheetButtons(...actions) {
  const row = el('div', 'sheetButtons');
  row.append(...actions.map(({ label, run, className = '' }) => {
    const b = el('button', 'quiet ' + className, label);
    b.type = 'button';
    b.onclick = run;
    return b;
  }));
  return row;
}

/** The path the picture takes, in words, once it shows. */
export function pathText(info) {
  if (!info) return '';
  const how = {
    LAN: tr('Direct, same network', '同一网络直连'),
    'Direct P2P': tr('Direct over the internet', '公网直连'),
    Relay: tr('Relayed', '经中转连接'),
    Tailscale: tr('Direct over Tailscale', '经 Tailscale 直连'),
  }[info.kind] || info.kind;
  return info.rttMs == null ? how : tr(`${how}, ${info.rttMs} ms`, `${how}，延迟 ${info.rttMs} ms`);
}

let badgeTimer = 0;
export function showPath(info) {
  const text = pathText(info);
  if (!text) return;
  $('badge').textContent = text;
  $('badge').hidden = false;
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(hidePath, 3500);
}

export function hidePath() {
  clearTimeout(badgeTimer);
  $('badge').hidden = true;
}

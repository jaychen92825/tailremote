// App manager: running apps with their windows, and all installed apps.
// Choosing a window brings it onto the display being viewed; choosing an app
// opens it there. On a phone or tablet the window also fills that display; on
// a computer it keeps its size.
//
// The idea follows Snug's App library (https://github.com/zephyr4123/snug,
// MIT License). It is built here in the web viewer instead of being drawn
// on the remote display. No Snug code is copied.
import { api } from './api.js';
import { clipboardSyncEnabled, setClipboardSyncEnabled } from './clipboard-data.js';
import { t } from './i18n.js';
import { el } from './panel-stream.js';
import { readFitPrefs, TEXT_SIZES, writeFitPrefs } from './touch-fit.js';
import { mouseLensEnabled, setMouseLensEnabled } from './mouse-lens.js';
import { renderShortcutSettings } from './shortcut-settings.js';

const norm = (s) => String(s || '').toLocaleLowerCase();
// The host adds a "pinyin" field ("beiwanglu bwl") for Chinese names, so a
// search can use full pinyin or initials.
const hit = (item, field, q) =>
  norm(item[field]).includes(q) ||
  norm(item.pinyin).split(' ').some((key) => key && key.includes(q.replace(/\s+/g, '')));

// Where a window is relative to the display being viewed.
export function windowPlace(win, displayId) {
  if (win.minimized) return 'minimized';
  if (win.otherSpace) return 'otherSpace';
  if (win.display && win.display === displayId) return 'here';
  return 'elsewhere';
}

// On a computer a window that is on this display already only comes to the
// front (out of the Dock or another desktop too): its place is the user's.
export function keepsPlace(win, displayId, touch) {
  return !touch && Boolean(displayId) && win.display === displayId;
}

// Keeps apps whose name or bundle id matches, and apps with a matching
// window title (only those windows). Empty query keeps everything.
export function filterRunning(apps, query) {
  const q = norm(query).trim();
  if (!q) return apps;
  const out = [];
  for (const app of apps) {
    const appHit = hit(app, 'name', q) || norm(app.bundleID).includes(q);
    const windows = appHit ? app.windows : (app.windows || []).filter((w) => hit(w, 'title', q));
    if (appHit || windows.length) out.push({ ...app, windows });
  }
  return out;
}

// Apps with windows come first and get a card each; apps with no window
// (running in the background) are only counted, and listed on request.
export function splitRunning(apps) {
  const withWindows = [];
  const background = [];
  for (const app of apps || []) ((app.windows || []).length ? withWindows : background).push(app);
  return { withWindows, background };
}

export function filterInstalled(apps, query) {
  const q = norm(query).trim();
  if (!q) return apps;
  return apps.filter((app) => hit(app, 'name', q) || norm(app.bundleID).includes(q));
}

function iconImg(bundleID) {
  const img = el('img', null, 'appIcon');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  if (bundleID) img.src = '/api/apps/icon?bundle=' + encodeURIComponent(bundleID);
  img.onerror = () => { img.style.visibility = 'hidden'; };
  return img;
}

// Small line icons (16-point grid, drawn with the current text colour).
const ICONS = {
  // Bring the window to the front: a window coming forward over another.
  switch: '<rect x="1.75" y="1.75" width="8.5" height="7" rx="1.2" opacity=".55"/><rect x="5.75" y="6.25" width="8.5" height="7" rx="1.2"/>',
  // Move the window here: an arrow into a phone.
  moveHere: '<rect x="8.25" y="3" width="6" height="10.5" rx="1.4"/><path d="M1.5 8.25h5.25M4.75 6l2.25 2.25-2.25 2.25"/>',
  // Put the window back where it was.
  restore: '<path d="M5.25 3.75 2.5 6.5l2.75 2.75"/><path d="M2.5 6.5h7.25a3.5 3.5 0 0 1 0 7H7"/>',
  // Open the app on this screen.
  open: '<path d="M9.5 2.5h4v4M13.5 2.5 8 8"/><path d="M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>',
  picture: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><circle cx="5.75" cy="6.5" r="1.15"/><path d="m2.5 12 3.75-3.5 2.5 2.25 2-1.75 2.75 2.5"/>',
  black: '<rect x="2" y="3" width="12" height="10" rx="1.4" fill="currentColor"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  mic: '<rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25"/><path d="M3.5 7.75a4.5 4.5 0 0 0 9 0M8 12.25v2"/>',
  running: '<rect x="1.75" y="3" width="9" height="7.5" rx="1.2"/><path d="M5.25 13h8a1 1 0 0 0 1-1V6.5"/>',
  all: '<rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/>',
  settings: '<circle cx="8" cy="8" r="2.1"/><path d="M8 1.75v1.7M8 12.55v1.7M14.25 8h-1.7M3.45 8h-1.7M12.42 3.58l-1.2 1.2M4.78 11.22l-1.2 1.2M12.42 12.42l-1.2-1.2M4.78 4.78l-1.2-1.2"/>',
};

export function iconSvg(name) {
  return '<svg class="appActionIcon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
}

// Shows a button's name on a long press, since phones have no tooltips.
let showHint = () => {};
function addHint(b, label) {
  let timer = 0;
  let shown = false;
  b.addEventListener('pointerdown', () => {
    shown = false;
    clearTimeout(timer);
    timer = setTimeout(() => { shown = true; showHint(label); }, 500);
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(type, () => clearTimeout(timer));
  b.addEventListener('click', (e) => {
    if (!shown) return;
    shown = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
}

// An action: an icon with its name for screen readers and as a tooltip, or
// an icon and the text when `withText` (where an icon alone could mislead).
function actionButton(label, onClick, primary = false, icon = '', withText = false) {
  const b = el('button', null, primary ? 'appAction primary' : 'appAction');
  b.type = 'button';
  if (icon) {
    b.classList.add(withText ? 'withIcon' : 'iconOnly');
    b.innerHTML = iconSvg(icon);
    if (withText) b.append(el('span', label));
    b.setAttribute('aria-label', label);
    b.title = label;
    addHint(b, label);
  } else {
    b.textContent = label;
  }
  b.onclick = (e) => {
    e.stopPropagation();
    onClick(b);
  };
  return b;
}

// Shrinks a picture the user picked to at most `maxSide` pixels on its long
// side and returns it as base64 JPEG (no data: prefix).
export async function pictureToJpegBase64(file, maxSide = 2560) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  if (!blob) throw new Error('Could not read the picture.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Renders into `content`. Returns a dispose function.
export function renderAppManager(content, { getDisplay, getPrefs, onDone, showToast, start = '', touchViewer = true }) {
  const controller = new AbortController();
  showHint = (label) => showToast?.(label, 1500);
  const active = () => !controller.signal.aborted && box.isConnected;
  let tab = start === 'shortcuts' ? 'settings' : 'running';
  const shortcutEditor = { open: false, id: '', mods: [], key: '' };
  // Explanations opened in Settings; they stay open when it is drawn again.
  const openHints = new Set();
  let query = '';
  let running = null;
  let installed = null;
  let follow = null;
  let virtualId = null;
  let autoMain = false;
  let backgroundHold = null;
  let blankHost = null;
  let away = null; // stay awake, lock afterwards, silent meanwhile; null from an older Mac app
  let mic = null;
  let error = '';
  let busy = false;
  // Apps that were asked to quit and are still running after a few seconds:
  // most likely waiting on a question on the Mac (save changes?).
  const quitWaiting = new Set();
  let showBackground = false;

  const box = el('div', null, 'appManager');
  const tabs = el('div', null, 'segmented appTabs');
  tabs.setAttribute('role', 'tablist');
  const tabButtons = [['running', t('apps.running')], ['all', t('apps.all')], ['settings', t('apps.settings')]].map(([value, label]) => {
    // Icon and a short name: the three tabs are hard to tell apart by icon alone.
    const b = el('button', null, 'appTab');
    b.innerHTML = iconSvg(value);
    b.append(el('span', label));
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.onclick = () => {
      tab = value;
      search.hidden = value === 'settings';
      render();
      // Let the new tab's list slide in.
      list.classList.remove('tabIn');
      void list.offsetWidth;
      list.classList.add('tabIn');
      setTimeout(() => list.classList.remove('tabIn'), 400);
      if (value === 'all' && !installed) loadInstalled();
    };
    b.dataset.tab = value;
    return b;
  });
  tabs.append(...tabButtons);
  const search = el('input', null, 'appSearch');
  search.type = 'search';
  search.placeholder = t('apps.search');
  search.setAttribute('aria-label', t('apps.search'));
  search.hidden = tab === 'settings';
  search.oninput = () => {
    query = search.value;
    render();
  };
  const list = el('div', null, 'appList');
  // The tabs and a small round × sit at the bottom, where the thumb is; the
  // list gets the rest of the panel.
  const foot = el('div', null, 'appManagerHead appManagerFoot');
  const close = el('button', null, 'appClose');
  close.innerHTML = iconSvg('close');
  close.type = 'button';
  close.setAttribute('aria-label', t('apps.close'));
  close.title = t('apps.close');
  close.onclick = () => onDone?.();
  foot.append(tabs, close);
  box.append(search, list, foot);
  content.append(box);

  const displayId = () => getDisplay()?.id;
  // On phones and tablets a moved window takes the whole screen, whatever the
  // input mode. A computer has room for windows as they are.
  const fill = () => touchViewer;
  // Larger text in terminals and code editors on a phone (two Command-plus
  // steps, as Snug does); tablets keep the app's size. The host undoes it on
  // Put back and only sends it to apps where Command-plus means text size.
  const fontSteps = () => (Math.min(screen.width, screen.height) < 600 ? 2 : 0);

  async function act(button, fn, closeAfter = true) {
    if (busy) return;
    busy = true;
    box.classList.add('busy');
    if (button) button.disabled = true;
    try {
      await fn();
      if (!active()) return;
      if (closeAfter) onDone?.();
      else render();
    } catch (err) {
      if (!active()) return;
      showToast?.(err.message || String(err), 6000);
      await loadRunning();
    } finally {
      busy = false;
      box.classList.remove('busy');
      if (button) button.disabled = false;
    }
  }

  const moveHere = (app, win) => (b) => act(b, () => (keepsPlace(win, displayId(), touchViewer)
    ? api('/api/windows/focus', 'POST', { pid: app.pid, window: win.id })
    : api('/api/windows/move', 'POST', { pid: app.pid, window: win.id, display: displayId(), fill: fill(), fontSteps: fontSteps() })));
  // × on an app: a first tap arms it (it turns red), a second within three
  // seconds asks the app to quit the normal way (it shows its own dialog if
  // there is unsaved work).
  function quitButton(app) {
    const b = el('button', null, 'appQuit');
    b.type = 'button';
    b.innerHTML = iconSvg('close');
    b.setAttribute('aria-label', t('apps.quit', { name: app.name }));
    b.title = t('apps.quit', { name: app.name });
    let armed = 0;
    b.onclick = (e) => {
      e.stopPropagation();
      if (!armed) {
        b.classList.add('armed');
        showToast?.(t('apps.quitConfirm', { name: app.name }), 3000);
        armed = setTimeout(() => { armed = 0; b.classList.remove('armed'); }, 3000);
        return;
      }
      clearTimeout(armed);
      armed = 0;
      b.classList.remove('armed');
      let requested = null; // null: not sent (busy, or it failed and act said why)
      act(b, async () => {
        const result = await api('/api/apps/quit', 'POST', { pid: app.pid });
        requested = result?.requested !== false;
      }, false).then(() => {
        if (!active() || requested === null) return;
        if (!requested) {
          showToast?.(t('apps.quitRefused', { name: app.name }), 4000);
          return;
        }
        quitWaiting.delete(app.pid);
        showToast?.(t('apps.quitting', { name: app.name }), 2500);
        watchQuit(app);
      });
    };
    return b;
  }

  // After a quit request: look for up to about five seconds whether the app
  // is gone. Gone: say so. Still there: it is most likely asking something on
  // the Mac (save changes?), so say that, and mark it in the list until it
  // goes away. The list is not blocked meanwhile.
  async function watchQuit(app) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!active()) return;
      let apps;
      try {
        apps = (await api('/api/windows')).apps || [];
      } catch {
        continue;
      }
      if (!apps.some((a) => a.pid === app.pid)) {
        quitWaiting.delete(app.pid);
        showToast?.(t('apps.quitDone', { name: app.name }), 2500);
        await loadRunning();
        return;
      }
    }
    if (!active()) return;
    quitWaiting.add(app.pid);
    showToast?.(t('apps.quitWaiting', { name: app.name }), 6000);
    await loadRunning();
  }
  const openHere = (bundleID) => (b) => act(b, () =>
    api('/api/apps/open', 'POST', { bundleID, display: displayId(), fill: fill(), fontSteps: fontSteps() }));

  function placeLabel(place) {
    if (place === 'here') return t('apps.thisScreen');
    if (place === 'minimized') return t('apps.minimized');
    if (place === 'otherSpace') return t('apps.otherSpace');
    return t('apps.elsewhere');
  }

  function renderRunning() {
    const { withWindows, background } = splitRunning(filterRunning(running || [], query));
    if (!withWindows.length && !background.length) {
      list.append(el('div', t('apps.empty'), 'appEmpty'));
      return;
    }
    for (const app of withWindows) {
      const card = el('div', null, 'appCard');
      const head = el('div', null, 'appHead');
      head.append(iconImg(app.bundleID), el('span', app.name, 'appName'));
      if (quitWaiting.has(app.pid)) head.append(el('span', t('apps.quitPending'), 'appMeta appWaiting'));
      else if (app.responding === false) head.append(el('span', t('apps.notResponding'), 'appMeta'));
      head.append(quitButton(app));
      card.append(head);
      const windows = app.windows || [];
      // A tap on a window is the whole thing: it comes to this screen if it
      // is elsewhere, comes to the front and is sized to fill the screen.
      // No separate Switch or Move buttons.
      if (!windows.length) {
        const row = el('button', null, 'winRow winTap');
        row.type = 'button';
        row.append(el('span', t('apps.noWindows'), 'winTitle muted'));
        if (app.bundleID) row.onclick = () => openHere(app.bundleID)(row);
        else row.disabled = true;
        card.append(row);
      }
      for (const win of windows) {
        const place = windowPlace(win, displayId());
        const row = el('button', null, 'winRow winTap');
        row.type = 'button';
        const text = el('div', null, 'winText');
        text.append(el('span', win.title || t('apps.untitled'), 'winTitle'), el('span', placeLabel(place), 'winPlace'));
        row.append(text);
        if (!touchViewer) row.title = win.title || '';
        // On a phone, moving onto the screen it is already on just fills it
        // and brings it to the front.
        row.onclick = () => moveHere(app, win)(row);
        card.append(row);
      }
      list.append(card);
    }
    if (background.length) {
      // A search shows them right away; otherwise one line until tapped.
      const open = showBackground || Boolean(query.trim());
      const toggle = el('button', null, 'appBackgroundToggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.append(el('span', t('apps.background', { count: background.length })), el('span', open ? '▴' : '▾', 'appMeta'));
      toggle.onclick = () => {
        showBackground = !showBackground;
        render();
      };
      list.append(toggle);
      if (open) {
        const grid = el('div', null, 'appGrid compact');
        for (const app of background) {
          const tile = el('button', null, 'appTile running');
          tile.type = 'button';
          tile.title = t('apps.noWindows');
          tile.append(iconImg(app.bundleID), el('span', app.name, 'appTileName'));
          if (app.bundleID) tile.onclick = () => openHere(app.bundleID)(tile);
          else tile.disabled = true;
          grid.append(tile);
        }
        list.append(grid);
      }
    }
  }

  function renderInstalled() {
    const apps = filterInstalled(installed || [], query);
    if (!apps.length) {
      list.append(el('div', t('apps.empty'), 'appEmpty'));
      return;
    }
    const grid = el('div', null, 'appGrid');
    for (const app of apps) {
      const tile = el('button', null, 'appTile');
      tile.type = 'button';
      tile.append(iconImg(app.bundleID), el('span', app.name, 'appTileName'));
      if (app.running) tile.classList.add('running');
      tile.onclick = () => openHere(app.bundleID)(tile);
      grid.append(tile);
    }
    list.append(grid);
  }

  function render() {
    if (!active()) return;
    for (const b of tabButtons) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    list.replaceChildren();
    if (error) {
      list.append(el('div', error, 'appEmpty'));
      return;
    }
    const data = tab === 'all' ? installed : running;
    if (!data) {
      list.append(el('div', t('apps.loading'), 'appEmpty'));
      return;
    }
    if (tab === 'running') renderRunning();
    else if (tab === 'all') renderInstalled();
    else renderSettings();
  }

  // Settings that used to sit under the running list, where they covered it
  // on a phone.
  function renderSettings() {
    const footer = el('div', null, 'appSettings');
    list.append(footer);
    renderShortcutSettings(footer, { editor: shortcutEditor, redraw: render, showToast, touch: touchViewer });
    // One switch; what it does opens under it (a phone has no tooltips).
    // `notice`: the hint says that something is missing, so it shows by itself.
    const option = (parent, { id, label, hint, checked, onChange, notice = false }) => {
      const row = el('div', null, 'appOption');
      const line = el('label', null, 'appFollow');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = Boolean(checked);
      check.onchange = () => onChange(check.checked);
      line.append(check, el('span', label));
      row.append(line);
      if (hint && notice) {
        const text = el('p', hint, 'appOptionHint notice');
        text.id = 'appHint-' + id;
        check.setAttribute('aria-describedby', text.id);
        row.append(text);
      } else if (hint) {
        const text = el('p', hint, 'appOptionHint');
        text.id = 'appHint-' + id;
        const info = el('button', null, 'appOptionInfo');
        info.type = 'button';
        info.innerHTML = '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 7.4v3.4M8 5.1v.1"/></svg>';
        info.setAttribute('aria-label', t('apps.about', { name: label }));
        info.setAttribute('aria-controls', text.id);
        const show = (on) => {
          text.hidden = !on;
          info.setAttribute('aria-expanded', String(on));
        };
        info.onclick = () => {
          if (openHints.has(id)) openHints.delete(id); else openHints.add(id);
          show(openHints.has(id));
        };
        show(openHints.has(id));
        row.append(info, text);
      }
      parent.append(row);
      return check;
    };
    const group = (title) => {
      const section = el('section', null, 'appSettingsGroup');
      section.append(el('h3', title));
      footer.append(section);
      return section;
    };

    // Size of what's on the virtual display, whether it stays put, and the
    // magnifier: only a phone or tablet has these.
    if (touchViewer) {
      const view = group(t('apps.group.view'));
      const fitPrefs = readFitPrefs();
      const changeFit = (next) => {
        writeFitPrefs({ ...readFitPrefs(), ...next });
        globalThis.dispatchEvent?.(new Event('tailremote:fitprefs'));
        render();
      };
      const sizeRow = el('div', null, 'appTextSize');
      sizeRow.append(el('span', t('apps.textSize')));
      const sizes = el('div', null, 'segmented');
      for (const key of Object.keys(TEXT_SIZES)) {
        const b = el('button', t('apps.textSize.' + key));
        b.type = 'button';
        b.setAttribute('aria-pressed', String(fitPrefs.text === key));
        b.onclick = () => changeFit({ text: key });
        sizes.append(b);
      }
      sizeRow.append(sizes);
      view.append(sizeRow);
      option(view, {
        id: 'lockSize', label: t('apps.lockSize'), hint: t('apps.lockSizeHint'),
        checked: fitPrefs.lock, onChange: (lock) => changeFit({ lock }),
      });
      // Magnifier next to the pointer in mouse mode.
      option(view, {
        id: 'lens', label: t('lens.setting'), hint: t('lens.hint'),
        checked: mouseLensEnabled(), onChange: setMouseLensEnabled,
      });
    }
    // The rest is the Mac's side: not known before it has answered.
    if (running) {
      const mac = group(t('apps.group.mac'));
      const follows = option(mac, {
        id: 'follow', label: t('apps.follow'), hint: t('apps.followHint'),
        checked: follow && follow === displayId(),
        onChange: () => act(null, async () => {
          const result = await api('/api/windows/follow', 'POST', { enabled: follows.checked, display: displayId(), fill: fill(), fontSteps: fontSteps() });
          follow = result.follow ?? null;
        }, false),
      });
      if (virtualId && virtualId === displayId()) {
        option(mac, {
          id: 'autoMain', label: t('apps.autoMain'), hint: t('apps.autoMainHint'), checked: autoMain,
          onChange: (enabled) => act(null, async () => {
            const result = await api('/api/main-display/auto', 'POST', { enabled });
            autoMain = Boolean(result.enabled);
          }, false),
        });
      }
      if (blankHost) {
        option(mac, {
          id: 'blankHost', label: t('apps.blankHost'), checked: blankHost.enabled,
          hint: t(blankHost.keyboard ? 'apps.blankHostHintKeyboard' : 'apps.blankHostHint'),
          onChange: (enabled) => act(null, async () => {
            blankHost = await api('/api/host-blank', 'POST', { enabled });
          }, false),
        });
        if (blankHost.enabled) {
          const picker = el('input');
          picker.type = 'file';
          picker.accept = 'image/*';
          picker.hidden = true;
          picker.onchange = () => {
            const file = picker.files?.[0];
            if (!file) return;
            act(null, async () => {
              const image = await pictureToJpegBase64(file);
              blankHost = await api('/api/host-blank/picture', 'POST', { image });
            }, false);
          };
          const buttons = el('div', null, 'appOptionButtons');
          buttons.append(picker, actionButton(t(blankHost.picture ? 'apps.blankPictureChange' : 'apps.blankPicturePick'), () => picker.click(), false, 'picture', true));
          if (blankHost.picture) {
            buttons.append(actionButton(t('apps.blankPictureClear'), (b) => act(b, async () => {
              blankHost = await api('/api/host-blank/picture', 'POST', { image: null });
            }, false), false, 'black', true));
          }
          mac.append(buttons);
        }
      }
      // The same three switches as in the Mac's window and menu.
      if (away) {
        const awayGroup = group(t('apps.group.away'));
        const awaySwitch = (key, name, missing) => option(awayGroup, {
          id: key, label: t(name), hint: t(away[key] && missing ? missing : name + 'Hint'), checked: away[key], notice: Boolean(away[key] && missing),
          onChange: (enabled) => act(null, async () => {
            away = await api('/api/away', 'POST', { [key]: enabled });
          }, false),
        });
        awaySwitch('stayAwake', 'apps.stayAwake', !away.onPower && 'apps.stayAwakeBattery');
        awaySwitch('lockAfter', 'apps.lockAfter', !away.canUnlock && 'apps.lockAfterNoKey');
        awaySwitch('mute', 'apps.muteMac', !away.canMute && 'apps.muteMacCant');
      }
      const link = group(t('apps.group.link'));
      // This device's clipboard and the Mac's follow each other (on by default).
      option(link, {
        id: 'clipboard', label: t('apps.clipboardSync'), hint: t('apps.clipboardSyncHint'),
        checked: clipboardSyncEnabled(), onChange: setClipboardSyncEnabled,
      });
      // Keep the Mac's layout while this phone is in the background.
      if (touchViewer && backgroundHold) {
        option(link, {
          id: 'hold', label: t('apps.backgroundHold'), hint: t('apps.backgroundHoldHint'), checked: backgroundHold.enabled,
          onChange: (enabled) => act(null, async () => {
            backgroundHold = await api('/api/background-hold', 'POST', { enabled });
          }, false),
        });
        if (backgroundHold.enabled) {
          const row = el('div', null, 'appTextSize');
          row.append(el('span', t('apps.backgroundHoldFor')));
          const select = el('select', null, 'menuSelect');
          select.setAttribute('aria-label', t('apps.backgroundHoldFor'));
          for (const minutes of backgroundHold.choices || [1, 3, 5, 10, 30]) {
            const option = el('option', t('apps.backgroundHoldMinutes', { n: minutes }));
            option.value = String(minutes);
            option.selected = minutes === backgroundHold.minutes;
            select.append(option);
          }
          select.onchange = () => act(null, async () => {
            backgroundHold = await api('/api/background-hold', 'POST', { minutes: Number(select.value) });
          }, false);
          row.append(select);
          link.append(row);
        }
      }
    }
    // TailRemote Microphone, the Mac audio plug-in behind the remote microphone.
    if (mic?.bundled) {
      const sound = group(t('mic.settingsLabel'));
      const row = el('div', null, 'appTextSize');
      const state = mic.needsUpdate ? 'mic.stateUpdate' : (mic.installed ? (mic.ready ? 'mic.stateOn' : 'mic.stateLoading') : 'mic.stateOff');
      row.append(el('span', t(state)));
      const install = !mic.installed || mic.needsUpdate;
      const button = actionButton(t(install ? 'mic.install' : 'mic.uninstall'), (b) => act(b, async () => {
        showToast?.(t('mic.passwordOnMac'), 8000);
        mic = await api(install ? '/api/mic/install' : '/api/mic/uninstall', 'POST');
      }, false), false, install ? 'mic' : 'close', true);
      row.append(button);
      sound.append(row);
      if (mic.installed) {
        option(sound, {
          id: 'mic', label: t('mic.autoDefault'), hint: t('mic.autoDefaultHint'), checked: mic.autoDefault !== false,
          onChange: (enabled) => act(null, async () => {
            mic = await api('/api/mic/auto-default', 'POST', { enabled });
          }, false),
        });
      }
    }
  }

  let shownWindows = '';
  let touching = false;
  // `quiet` (the refresh every few seconds) leaves the list alone when nothing
  // changed, and while a finger is on it or a close button waits for its
  // second tap: rebuilding it then would swallow the tap.
  async function loadRunning(quiet = false) {
    try {
      const result = await api('/api/windows');
      if (!active()) return;
      const now = JSON.stringify(result);
      if (quiet && !error && (now === shownWindows || touching || busy || list.querySelector('.armed'))) return;
      // Nor while keys are being picked: drawing it again closes the key menu.
      if (quiet && shortcutEditor.open) return;
      shownWindows = now;
      running = result.apps || [];
      // An app that was waiting and has since quit: drop the mark.
      for (const pid of quitWaiting) if (!running.some((a) => a.pid === pid)) quitWaiting.delete(pid);
      follow = result.follow ?? null;
      virtualId = result.virtualDisplay ?? null;
      autoMain = Boolean(result.autoMainDisplay?.enabled);
      blankHost = result.blankHost ?? null;
      away = result.away ?? null;
      backgroundHold = result.backgroundHold ?? null;
      if (!quiet || !mic) mic = await api('/api/mic').catch(() => null);
      error = '';
    } catch (err) {
      if (!active()) return;
      // One missed refresh is no reason to take the list away.
      if (quiet && running) return;
      error = err.status === 403 ? t('apps.needsAccess') : (err.message || String(err));
    }
    render();
  }

  async function loadInstalled() {
    try {
      // The first time, the Mac looks through its app folders.
      const result = await api('/api/apps', 'GET', undefined, { timeoutMs: 30_000 });
      if (!active()) return;
      installed = result.apps || [];
    } catch (err) {
      if (!active()) return;
      error = err.message || String(err);
    }
    render();
  }

  list.addEventListener('pointerdown', () => { touching = true; });
  for (const type of ['pointerup', 'pointercancel']) {
    // After the click that follows.
    document.addEventListener(type, () => setTimeout(() => { touching = false; }, 0), { signal: controller.signal });
  }
  render();
  loadRunning();
  // With a keyboard at hand, type right away what to look for.
  if (!touchViewer && !search.hidden) search.focus();
  // Keep the running list fresh while it is open.
  const timer = setInterval(() => {
    if (!busy && tab === 'running' && document.visibilityState === 'visible') loadRunning(true);
  }, 3000);
  controller.signal.addEventListener('abort', () => clearInterval(timer));
  return () => controller.abort();
}

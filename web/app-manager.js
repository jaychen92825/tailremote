// App manager for small screens: running apps with their windows, and all
// installed apps, laid out for a phone or tablet. Tapping a window moves it
// onto the display being viewed; tapping an app opens it there.
//
// The idea follows Snug's App library (https://github.com/zephyr4123/snug,
// MIT License). It is built here in the web viewer instead of being drawn
// on the remote display. No Snug code is copied.
import { api } from './api.js';
import { t } from './i18n.js';
import { el } from './panel-stream.js';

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

function actionButton(label, onClick, primary = false) {
  const b = el('button', label, primary ? 'appAction primary' : 'appAction');
  b.type = 'button';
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
export function renderAppManager(content, { getDisplay, getPrefs, onDone, showToast }) {
  const controller = new AbortController();
  const active = () => !controller.signal.aborted && box.isConnected;
  let tab = 'running';
  let query = '';
  let running = null;
  let installed = null;
  let follow = null;
  let virtualId = null;
  let autoMain = false;
  let blankHost = null;
  let error = '';
  let busy = false;
  let showBackground = false;

  const box = el('div', null, 'appManager');
  const tabs = el('div', null, 'segmented appTabs');
  tabs.setAttribute('role', 'tablist');
  const tabButtons = [['running', t('apps.running')], ['all', t('apps.all')], ['settings', t('apps.settings')]].map(([value, label]) => {
    const b = el('button', label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.onclick = () => {
      tab = value;
      search.hidden = value === 'settings';
      render();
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
  search.oninput = () => {
    query = search.value;
    render();
  };
  const list = el('div', null, 'appList');
  // Two ways to close: an × in the top-right corner, and a button at the
  // bottom where the thumb is.
  const head = el('div', null, 'appManagerHead');
  const closeTop = el('button', '×', 'appClose');
  closeTop.type = 'button';
  closeTop.setAttribute('aria-label', t('apps.close'));
  closeTop.title = t('apps.close');
  closeTop.onclick = () => onDone?.();
  head.append(tabs, closeTop);
  const closeBottom = el('button', t('apps.close'), 'appCloseBottom');
  closeBottom.type = 'button';
  closeBottom.onclick = () => onDone?.();
  box.append(head, search, list, closeBottom);
  content.append(box);

  const displayId = () => getDisplay()?.id;
  // The panel only exists on phones and tablets: a moved window takes the
  // whole screen there, whatever the input mode.
  const fill = () => true;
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
      showToast?.(err.message || String(err));
      await loadRunning();
    } finally {
      busy = false;
      box.classList.remove('busy');
      if (button) button.disabled = false;
    }
  }

  const moveHere = (app, win) => (b) => act(b, () =>
    api('/api/windows/move', 'POST', { pid: app.pid, window: win.id, display: displayId(), fill: fill(), fontSteps: fontSteps() }));
  const focus = (app, win) => (b) => act(b, () =>
    api('/api/windows/focus', 'POST', { pid: app.pid, window: win.id }));
  const putBack = (app, win) => (b) => act(b, () =>
    api('/api/windows/restore', 'POST', { pid: app.pid, window: win.id }));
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
      if (app.responding === false) head.append(el('span', t('apps.notResponding'), 'appMeta'));
      card.append(head);
      const windows = app.windows || [];
      if (!windows.length) {
        const row = el('div', null, 'winRow');
        row.append(el('span', t('apps.noWindows'), 'winTitle muted'));
        if (app.bundleID) row.append(actionButton(t('apps.open'), openHere(app.bundleID), true));
        card.append(row);
      }
      for (const win of windows) {
        const place = windowPlace(win, displayId());
        const row = el('div', null, 'winRow');
        const text = el('div', null, 'winText');
        text.append(el('span', win.title || t('apps.untitled'), 'winTitle'), el('span', placeLabel(place), 'winPlace'));
        row.append(text);
        if (place === 'here') row.append(actionButton(t('apps.switch'), focus(app, win)));
        else row.append(actionButton(t('apps.moveHere'), moveHere(app, win), true));
        if (win.placed) row.append(actionButton(t('apps.restore'), putBack(app, win)));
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
    if ((running || []).some((a) => (a.windows || []).some((w) => w.placed))) {
      const row = el('div', null, 'appListActions');
      row.append(actionButton(t('apps.restoreAll'), (b) => act(b, () =>
        api('/api/windows/restore', 'POST', { display: displayId() }))));
      list.append(row);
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
    if (running) {
      const label = el('label', null, 'appFollow');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = Boolean(follow && follow === displayId());
      check.onchange = () => act(null, async () => {
        const result = await api('/api/windows/follow', 'POST', { enabled: check.checked, display: displayId(), fill: fill(), fontSteps: fontSteps() });
        follow = result.follow ?? null;
      }, false);
      label.append(check, el('span', t('apps.follow')));
      footer.append(label);
    }
    if (running && virtualId && virtualId === displayId()) {
      const label = el('label', null, 'appFollow');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = autoMain;
      check.onchange = () => act(null, async () => {
        const result = await api('/api/main-display/auto', 'POST', { enabled: check.checked });
        autoMain = Boolean(result.enabled);
      }, false);
      label.title = t('apps.autoMainHint');
      label.append(check, el('span', t('apps.autoMain')));
      footer.append(label);
    }
    if (running && blankHost) {
      const label = el('label', null, 'appFollow');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = Boolean(blankHost.enabled);
      check.onchange = () => act(null, async () => {
        blankHost = await api('/api/host-blank', 'POST', { enabled: check.checked });
      }, false);
      label.title = t(blankHost.keyboard ? 'apps.blankHostHintKeyboard' : 'apps.blankHostHint');
      label.append(check, el('span', t('apps.blankHost')));
      footer.append(label);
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
        footer.append(picker, actionButton(t(blankHost.picture ? 'apps.blankPictureChange' : 'apps.blankPicturePick'), () => picker.click()));
        if (blankHost.picture) {
          footer.append(actionButton(t('apps.blankPictureClear'), (b) => act(b, async () => {
            blankHost = await api('/api/host-blank/picture', 'POST', { image: null });
          }, false)));
        }
      }
    }
    if (!footer.childElementCount) footer.append(el('div', t('apps.empty'), 'appEmpty'));
  }

  async function loadRunning() {
    try {
      const result = await api('/api/windows');
      if (!active()) return;
      running = result.apps || [];
      follow = result.follow ?? null;
      virtualId = result.virtualDisplay ?? null;
      autoMain = Boolean(result.autoMainDisplay?.enabled);
      blankHost = result.blankHost ?? null;
      error = '';
    } catch (err) {
      if (!active()) return;
      error = err.status === 403 ? t('apps.needsAccess') : (err.message || String(err));
    }
    render();
  }

  async function loadInstalled() {
    try {
      const result = await api('/api/apps');
      if (!active()) return;
      installed = result.apps || [];
    } catch (err) {
      if (!active()) return;
      error = err.message || String(err);
    }
    render();
  }

  render();
  loadRunning();
  // Keep the running list fresh while it is open.
  const timer = setInterval(() => {
    if (!busy && tab === 'running' && document.visibilityState === 'visible') loadRunning();
  }, 3000);
  controller.signal.addEventListener('abort', () => clearInterval(timer));
  return () => controller.abort();
}

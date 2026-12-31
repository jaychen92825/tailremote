import { api } from './api.js';
import { noteDismissTap } from './dismiss-tap.js';
import { displayModeControls, getDisplayModeVersion, resolveOfferMaxSize, viewerMatchTarget, windowsDisplayModes } from './display-mode.js';
import { localizeError, onLanguageChange, t } from './i18n.js';
import { el, formatNetworkPath, renderStreamPanel, segmentedField } from './panel-stream.js';
import { renderAppManager } from './app-manager.js';

export { formatNetworkPath };

const $ = (id) => document.getElementById(id);

function formatDisplayMeta(d) {
  const scaleText = Number((d.pixelWidth / d.width).toFixed(2)) + '×';
  return `${d.width} × ${d.height} · ${scaleText}`;
}

function rowIconSvg(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

export function installPanels({
  panel,
  toolbar,
  zoom,
  setView,
  touchViewer,
  input,
  getHost,
  setHost,
  getDisplay,
  setDisplay,
  getPrefs,
  getSwapCtrlCmd,
  setSwapCtrlCmd,
  getCurrent,
  save,
  streamMode,
  selectDisplay,
  beginSelection,
  getSelectionGeneration,
  isSelectionCurrent,
  connect,
  load,
  refreshBadges,
  refreshHud,
  subscribeRtcStats,
  getLatestRtcStats,
  getPerfSummary,
  scheduleHide,
  clearHideTimer,
  onHostUpdate,
  showToast,
  restoreStageFocus,
}) {
  const content = $('panelContent');
  let activeTrigger = null;
  let disposeStream = null;
  let streamUpdates = Promise.resolve();
  let disposeModes = () => {};
  let syncDataSaverUi = null;
  let syncOpenDisplayPanel = null;
  let creatingVirtualDisplay = false;

  let update = null;
  const updateButton = $('updateButton');
  const busyUpdate = () => ['downloading', 'verifying', 'installing'].includes(update?.state);

  function refreshUpdate(next) {
    update = next;
    const state = update?.state || 'available';
    updateButton.hidden = !update || !(update.available || ['available', 'downloading', 'verifying', 'installing', 'error'].includes(state));
    updateButton.dataset.state = state;
    const pct = Math.round(Math.min(1, Math.max(0, Number(update?.progress) || 0)) * 100);
    updateButton.style.setProperty('--update-progress', state === 'downloading' ? pct : 30);
    updateButton.title = t('update.buttonTitle', { version: update?.available || '' });
    if (panel.open && activeTrigger === updateButton) {
      if (update) renderUpdate();
      else closePanel();
    }
  }

  function renderUpdate() {
    if (!update) return;
    content.replaceChildren();
    const card = el('div', null, 'updateCard');
    const header = el('div', null, 'updateHeader');
    header.append(el('span', t('update.panelTitle'), 'updateTitle'),
      el('span', update.available ? `v${update.available}` : '', 'updateVersion'));
    card.append(header);
    if (update.notes) card.append(el('div', update.notes, 'updateNotes'));
    if (busyUpdate()) {
      const wrap = el('div', null, 'updateProgressWrap');
      const track = el('div', null, 'updateProgressTrack');
      const fill = el('div', null, 'updateProgressFill');
      const pct = Math.round(Math.min(1, Math.max(0, Number(update.progress) || 0)) * 100);
      if (update.state === 'downloading') fill.style.transform = `scaleX(${pct / 100})`;
      else fill.classList.add('indeterminate');
      track.append(fill);
      wrap.append(track, el('div', t('update.' + update.state, { version: update.available, pct }), 'updateStatus'));
      card.append(wrap);
    }
    if (update.state === 'error') card.append(el('div', update.error ? localizeError(update.error) : t('update.failed'), 'updateError'));
    if (!busyUpdate()) {
      const button = el('button', t('update.action'), 'updatePrimary');
      button.onclick = async () => {
        button.disabled = true;
        try {
          const result = await api('/api/update/install', 'POST');
          onHostUpdate(result.update);
          if (result?.ok && result.update?.state === 'available') closePanel();
        } catch (error) {
          onHostUpdate({ ...update, state: 'error', error: error.detail || error.message });
        }
      };
      card.append(button);
    }
    content.append(card);
  }

  updateButton.onclick = () => {
    if (update && openPanel(t('update.panelTitle'), updateButton)) renderUpdate();
  };

  const appsButton = $('appsButton');
  // Opened from More on a computer, or from the Apps button next to the
  // keyboard button at the bottom; `start` 'shortcuts' goes to those in Settings.
  function openApps(trigger = appsButton, start = '') {
    if (!openPanel(t('apps.title'), trigger, 'apps')) return;
    // The panel calls disposeModes() whenever it closes or switches content.
    disposeModes = renderAppManager(content, {
      getDisplay,
      getPrefs,
      showToast,
      start,
      touchViewer,
      onDone: () => closePanel(),
    });
  }

  // Closing plays a short shrink-and-fade (the same curves as the mouse
  // buttons) before the dialog goes; a new open during it cancels it.
  let closingTimer = 0;
  const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  function closePanel() {
    if (!panel.open || panel.classList.contains('closing')) return;
    disposeModes();
    if (reducedMotion()) {
      panel.close();
      return;
    }
    panel.classList.add('closing');
    closingTimer = setTimeout(() => {
      closingTimer = 0;
      panel.classList.remove('closing');
      if (panel.open) panel.close();
    }, 190);
  }
  function cancelClosing() {
    if (!closingTimer) return;
    clearTimeout(closingTimer);
    closingTimer = 0;
    panel.classList.remove('closing');
    panel.close();
  }

  function openPanel(title, trigger, kind = '') {
    if (!getPrefs() || !getDisplay()) return false;
    if (closingTimer) {
      // A tap on the same button while it closes just lets it close.
      if (activeTrigger === trigger) return false;
      cancelClosing();
    }
    if (panel.open && activeTrigger === trigger) {
      closePanel();
      return false;
    }
    if (activeTrigger) activeTrigger.setAttribute('aria-expanded', 'false');
    disposeStream?.();
    disposeStream = null;
    input.releaseAll();
    disposeModes();
    syncDataSaverUi = null;
    syncOpenDisplayPanel = null;
    content.replaceChildren();
    if (kind) panel.dataset.kind = kind;
    else delete panel.dataset.kind;
    panel.setAttribute('aria-label', title);
    activeTrigger = trigger || null;
    if (activeTrigger) activeTrigger.setAttribute('aria-expanded', 'true');
    if (!panel.open) panel.show();
    globalThis.dispatchEvent?.(new Event('tailremote:panelopen'));
    clearHideTimer();
    return true;
  }

  panel.addEventListener('close', () => {
    if (panel.open) return;
    delete panel.dataset.kind;
    disposeModes();
    syncDataSaverUi = null;
    syncOpenDisplayPanel = null;
    disposeStream?.();
    disposeStream = null;
    const trigger = activeTrigger;
    if (activeTrigger) {
      activeTrigger.setAttribute('aria-expanded', 'false');
      activeTrigger = null;
    }
    restoreStageFocus?.(panel);
    if (trigger) restoreStageFocus?.(trigger);
    scheduleHide();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!panel.open) return;
    if (panel.contains(e.target) || toolbar.contains(e.target)) return;
    // A button at the bottom or on the picture opens and closes the panel itself.
    if (e.target.closest?.('#dockApps, .screenButton')) return;
    // Showing the toolbar over an open panel keeps the panel (the app
    // manager moves down to make room).
    if (e.target.closest?.('#revealBar')) return;
    noteDismissTap(e);
    closePanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.open) {
      e.preventDefault();
      closePanel();
    }
  });

  async function openDisplayPanel(trigger = $('displayButton')) {
    if (!openPanel(t('toolbar.display'), trigger, 'display')) return;
    const listBox = el('div', null, 'displaySection');
    content.append(listBox);

    const hostSnapshot = getHost();
    const clearDisplayError = () => listBox.querySelectorAll('.displayError').forEach((n) => n.remove());
    const showDisplayError = (msg) => {
      clearDisplayError();
      listBox.append(el('p', msg, 'sub displayError'));
    };

    const renderDisplayList = (hostData) => {
      const nodes = [];
      const activeDisplay = getDisplay();
      for (const d of hostData.displays || []) {
        const isCurrent = d.id === activeDisplay?.id;
        const row = el('div', null, 'displayRow' + (isCurrent ? ' active' : ''));
        const main = el('button', null, 'displayRowMain');
        main.type = 'button';
        main.disabled = isCurrent;
        if (isCurrent) main.setAttribute('aria-current', 'true');
        const info = el('span', null, 'rowInfo');
        info.append(
          el('span', d.name, 'rowTitle'),
          el('span', formatDisplayMeta(d), 'rowMeta'),
        );
        // The same icon as the display button: built-in, external or virtual.
        const kind = d.isVirtual ? 'Virtual' : (d.builtIn ? 'Builtin' : 'External');
        const kindIcon = $('displayButton')?.querySelector?.('.disp' + kind + 'Icon')?.cloneNode?.(true);
        if (kindIcon) {
          kindIcon.setAttribute('class', 'rowKindIcon');
          main.append(kindIcon);
        }
        main.append(info);
        main.onclick = () => {
          if (d.id === getDisplay()?.id) return;
          closePanel();
          selectDisplay(d, true);
        };

        const actions = el('div', null, 'displayRowActions');
        if (d.isVirtual) {
          const remove = el('button', null, 'rowIconBtn danger');
          remove.type = 'button';
          remove.title = t('panel.removeVirtual');
          remove.setAttribute('aria-label', t('panel.removeVirtual'));
          const cross = rowIconSvg('M4.5 4.5l7 7M11.5 4.5l-7 7');
          remove.append(cross);
          // The windows on it move to another screen: a first tap asks.
          let armed = 0;
          const disarm = () => {
            clearTimeout(armed);
            armed = 0;
            remove.classList.remove('armed');
            remove.replaceChildren(cross);
          };
          remove.onclick = async () => {
            clearDisplayError();
            if (!armed) {
              armed = setTimeout(disarm, 3000);
              remove.classList.add('armed');
              remove.replaceChildren(t('panel.removeSure'));
              return;
            }
            disarm();
            remove.disabled = true;
            const removalGeneration = getSelectionGeneration();
            try {
              await api('/api/displays/' + encodeURIComponent(d.id), 'DELETE');
              if (!isSelectionCurrent(removalGeneration)) return;
              closePanel();
              if (getDisplay()?.id === d.id) {
                const refreshed = await api('/api/status');
                if (!isSelectionCurrent(removalGeneration)) return;
                setHost(refreshed);
                const fallback = refreshed.displays.find((item) => item.primary) || refreshed.displays[0];
                if (fallback) await selectDisplay(fallback, true);
                else {
                  history.replaceState(null, '', '/' + location.search);
                  await load();
                }
              }
            } catch (error) {
              remove.disabled = false;
              showDisplayError(error.message);
            }
          };
          actions.append(remove);
        }

        const link = el('a', null, 'rowIconBtn');
        link.href = '/display/' + encodeURIComponent(d.id);
        link.target = '_blank';
        link.rel = 'noopener';
        link.title = t('panel.openNewTab');
        link.setAttribute('aria-label', t('panel.openNamedNewTab', { name: d.name }));
        link.append(rowIconSvg('M5.5 4.5h6v6M11.5 4.5l-7 7'));
        actions.append(link);
        row.append(main, actions);
        nodes.push(row);
      }

      if (hostData.virtualDisplays !== false && !(hostData.displays || []).some((d) => d.isVirtual)) {
        const add = el('button', t('panel.addVirtualRow'), 'addVirtualRow');
        add.type = 'button';
        add.title = t('panel.addVirtualTitle');
        add.disabled = creatingVirtualDisplay;
        add.onclick = async () => {
          if (creatingVirtualDisplay) return;
          clearDisplayError();
          creatingVirtualDisplay = true;
          add.disabled = true;
          const creationGeneration = beginSelection();
          closePanel();
          const driverHintTimer =
            hostData.platform === 'windows' && showToast
              ? setTimeout(() => {
                  if (isSelectionCurrent(creationGeneration)) showToast(t('panel.addingVirtualDriver'), 8000);
                }, 1000)
              : null;
          try {
            const created = await api('/api/displays', 'POST', viewerMatchTarget(hostData.platform, { virtual: true }));
            if (!isSelectionCurrent(creationGeneration)) return;
            await selectDisplay(created, true, creationGeneration);
          } catch (error) {
            if (!isSelectionCurrent(creationGeneration)) return;
            if (showToast) showToast(error.message, 5000);
            else showDisplayError(error.message);
          } finally {
            creatingVirtualDisplay = false;
            if (driverHintTimer) clearTimeout(driverHintTimer);
            const activeAdd = content.querySelector('.addVirtualRow');
            if (activeAdd) activeAdd.disabled = false;
          }
        };
        nodes.push(add);
      }
      listBox.replaceChildren(...nodes);
    };

    // Render cached displays immediately on open.
    renderDisplayList(hostSnapshot);

    const showModes =
      hostSnapshot.displayModes !== false &&
      (hostSnapshot.platform !== 'linux' || Boolean(getDisplay()?.isVirtual));
    let modeHost = null;
    const geometryChanged = (a, b) =>
      !a || !b || a.width !== b.width || a.height !== b.height || a.pixelWidth !== b.pixelWidth || a.pixelHeight !== b.pixelHeight;
    const renderModeControls = (hostData) => {
      if (!modeHost || !showModes) return;
      disposeModes();
      modeHost.replaceChildren();
      const generation = getSelectionGeneration();
      const modeChanged = (updated, applied) => {
        const prevDisplay = getDisplay();
        if (!isSelectionCurrent(generation) || prevDisplay?.id !== updated.id) return;
        const resized = geometryChanged(prevDisplay, updated);
        const currentHost = getHost();
        if (currentHost?.displays) {
          setHost({
            ...currentHost,
            displays: currentHost.displays.map((d) => (d.id === updated.id ? updated : d)),
          });
        }
        setDisplay(updated);
        // A size picked by hand: the window no longer decides it.
        const picked = applied && getPrefs()?.view === 'window' && (prevDisplay.width !== updated.width || prevDisplay.height !== updated.height);
        if (picked) {
          setView('fit');
          scaleRow?.select('fit');
        }
        refreshBadges();
        if (!touchViewer && getPrefs() && (applied || resized)) zoom.setViewMode(getPrefs().view);
        if (listBox.isConnected) {
          const activeMeta = listBox.querySelector('.displayRow.active .rowMeta');
          if (activeMeta) activeMeta.textContent = formatDisplayMeta(updated);
        } else if (applied) {
          syncOpenDisplayPanel?.(updated);
        }
        const connState = getCurrent()?.pc?.connectionState;
        if (applied && (updated.reconnectRequired || !getCurrent()?.id || connState === 'failed' || connState === 'disconnected' || connState === 'closed')) return connect();
      };
      if (hostData.platform === 'windows') {
        disposeModes = windowsDisplayModes(modeHost, getDisplay(), modeChanged, () => getCurrent()?.id);
      } else {
        disposeModes = displayModeControls(modeHost, getDisplay().id, modeChanged, hostData);
      }
    };
    syncOpenDisplayPanel = (updated) => {
      if (!listBox.isConnected || getDisplay()?.id !== updated.id) return;
      const activeMeta = listBox.querySelector('.displayRow.active .rowMeta');
      if (activeMeta) activeMeta.textContent = formatDisplayMeta(updated);
      if (!modeHost?.querySelector('fieldset:disabled')) renderModeControls(getHost());
    };
    let scaleRow = null;
    if (!touchViewer || showModes) {
      content.append(el('div', null, 'panelDivider'));

      const controlsBox = el('div', null, 'controlsSection');
      content.append(controlsBox);
      if (!touchViewer) {
        scaleRow = segmentedField(
          controlsBox,
          t('panel.scale'),
          [
            ['fit', t('panel.fit')],
            // Only a virtual display can take the window's shape.
            ...(getDisplay()?.isVirtual && hostSnapshot.platform !== 'linux' ? [['window', t('panel.fillWindow')]] : []),
            ['actual', t('panel.actual')],
          ],
          zoom.viewMode,
          (mode) => {
            const prefs = getPrefs();
            if (!prefs || (prefs.view === mode && zoom.viewMode === mode)) return;
            setView(mode);
          },
        );
      }
      if (showModes) {
        modeHost = el('div', null, 'modeHost');
        controlsBox.append(modeHost);
        renderModeControls(hostSnapshot);
      }
    }
    const generation = getSelectionGeneration();
    const listSignature = (h) =>
      JSON.stringify([
        h.virtualDisplays !== false,
        (h.displays || []).map((d) => [d.id, d.name, d.width, d.height, d.pixelWidth, d.pixelHeight, Boolean(d.isVirtual), Boolean(d.canRestore)]),
      ]);
    const initialSignature = listSignature(hostSnapshot);

    const statusVersion = getDisplayModeVersion();
    let latestHost;
    try {
      latestHost = await api('/api/status');
      if (!isSelectionCurrent(generation) || !listBox.isConnected) return;
      if (statusVersion !== getDisplayModeVersion() || modeHost?.querySelector('fieldset:disabled')) return;
      setHost(latestHost);
    } catch (error) {
      if (listBox.isConnected) listBox.append(el('p', error.message, 'sub'));
      return;
    }
    const prevDisplay = getDisplay();
    if (!prevDisplay) return;
    const latestDisplay = (latestHost.displays || []).find((d) => d.id === prevDisplay.id);
    const resized = Boolean(latestDisplay && geometryChanged(prevDisplay, latestDisplay));
    const displayChanged =
      resized ||
      (latestDisplay &&
        (Boolean(latestDisplay.canRestore) !== Boolean(prevDisplay.canRestore) ||
          Boolean(latestDisplay.isVirtual) !== Boolean(prevDisplay.isVirtual)));
    if (displayChanged) {
      setDisplay(latestDisplay);
      refreshBadges();
      if (!touchViewer && resized && getPrefs()) zoom.setViewMode(getPrefs().view);
    }
    if (listSignature(latestHost) !== initialSignature) {
      renderDisplayList(latestHost);
    }
    if (displayChanged) {
      renderModeControls(latestHost);
    }
  }
  $('displayButton').onclick = () => openDisplayPanel($('displayButton'));

  function preference(key, value) {
    const prefs = getPrefs();
    if (prefs[key] === value) return;
    prefs[key] = value;
    save();
    refreshBadges();
    connect();
  }

  function updateLiveStream(payload, onSuccess) {
    const session = getCurrent();
    streamUpdates = streamUpdates.then(async () => {
      if (getCurrent() !== session) return;
      await applyLiveStream(payload, onSuccess);
    });
  }

  async function applyLiveStream(payload, onSuccess) {
    const current = getCurrent();
    if (current?.id) {
      try {
        const sizeChanged = payload.updateMaxSize &&
          ((current.offerMaxSize?.maxWidth ?? 0) !== payload.maxWidth ||
           (current.offerMaxSize?.maxHeight ?? 0) !== payload.maxHeight);
        const res = await api('/api/sessions/' + encodeURIComponent(current.id) + '/stream', 'POST', payload);
        if (!sizeChanged || res?.maxSizeApplied === true) {
          if (getCurrent() === current) onSuccess?.(current);
          return;
        }
      } catch {
      }
    }
    if (current !== getCurrent()) return;
    connect();
  }

  function setDataSaver(enabled) {
    const currentPrefs = getPrefs();
    if (!currentPrefs) return;
    currentPrefs.dataSaver = Boolean(enabled);
    const mode = streamMode(currentPrefs);
    currentPrefs.fps = mode.fps;
    save();
    refreshBadges();
    syncDataSaverUi?.(currentPrefs.dataSaver);
    const nextMaxSize = resolveOfferMaxSize(touchViewer, getDisplay(), currentPrefs.dataSaver);
    updateLiveStream({
      fps: mode.fps,
      updateBitrate: true,
      maxBitrateMbps: mode.maxBitrateMbps,
      updateMaxSize: true,
      maxWidth: nextMaxSize?.maxWidth ?? 0,
      maxHeight: nextMaxSize?.maxHeight ?? 0,
    }, (session) => {
      session.offerMaxSize = nextMaxSize;
      session.fps = mode.fps;
    });
  }

  $('qualityButton').onclick = () => {
    if (!openPanel(t('toolbar.stream'), $('qualityButton'))) return;
    const streamPanel = renderStreamPanel({
      panel,
      content,
      touchViewer,
      input,
      getHost,
      getDisplay,
      getPrefs,
      getSwapCtrlCmd,
      setSwapCtrlCmd,
      getCurrent,
      save,
      preference,
      setDataSaver,
      refreshHud,
      subscribeRtcStats,
      getLatestRtcStats,
      getPerfSummary,
      closePanel,
      showToast,
    });
    syncDataSaverUi = streamPanel.syncDataSaverUi;
    disposeStream = streamPanel.dispose;
  };

  return { closePanel, openApps, openDisplayPanel, refreshUpdate, setDataSaver };
}

export function initConnectionAuth({ showConnection, getHost, load }) {
  const authForm = $('authForm');
  const connection = $('connection');
  const syncAuthViewport = () => {
    const vv = window.visualViewport;
    if (!vv || connection.hidden || (authForm.hidden && $('unlockForm').hidden)) {
      connection.style.removeProperty('--auth-lift');
      return;
    }
    const card = connection.querySelector('.connectionCard').getBoundingClientRect();
    const currentLift = parseFloat(connection.style.getPropertyValue('--auth-lift')) || 0;
    const top = vv.offsetTop + Math.max(8, (vv.height - card.height) / 2);
    const lift = top - card.top + currentLift;
    connection.style.setProperty('--auth-lift', lift + 'px');
  };
  window.addEventListener('resize', syncAuthViewport);
  window.visualViewport?.addEventListener('resize', syncAuthViewport);
  window.visualViewport?.addEventListener('scroll', syncAuthViewport);
  new MutationObserver(syncAuthViewport).observe(connection, {
    attributes: true, attributeFilter: ['hidden'], subtree: true,
  });
  const authCells = [...authForm.querySelectorAll('.authCode input')];
  let authPending = false;
  let authComposing = false;
  let legacyToken = '';
  const authReady = () => authForm.classList.toggle('pending', authPending);
  const canSubmitAuth = () => !authPending && (Boolean(legacyToken) || authCells.every(cell => cell.value));
  const editAuth = () => {
    legacyToken = '';
    authForm.classList.remove('invalid');
    $('authError').hidden = true;
    for (const cell of authCells) cell.removeAttribute('aria-invalid');
  };
  const fillAuth = (text, index) => {
    editAuth();
    const raw = text.trim();
    if (/^[a-f0-9]{7,}$/i.test(raw)) legacyToken = raw;
    const code = raw.replace(/[\s-]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length >= 6) index = 0;
    const chars = code.slice(0, 6 - index);
    for (let i = 0; i < chars.length; i++) authCells[index + i].value = chars[i];
    if (!chars.length) authCells[index].value = '';
    authCells[Math.min(index + chars.length, 5)].focus();
    authReady();
    if (canSubmitAuth()) authForm.requestSubmit();
  };
  authCells.forEach((cell, index) => {
    cell.onfocus = () => cell.select();
    cell.addEventListener('compositionstart', () => { authComposing = true; });
    cell.addEventListener('compositionend', () => { authComposing = false; fillAuth(cell.value, index); });
    cell.oninput = event => {
      if (!authComposing && !event.isComposing) fillAuth(event.data || cell.value, index);
    };
    cell.onpaste = event => {
      event.preventDefault();
      fillAuth(event.clipboardData.getData('text'), index);
    };
    cell.onkeydown = event => {
      if (authComposing || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Backspace') {
        event.preventDefault();
        editAuth();
        const target = cell.value ? index : Math.max(index - 1, 0);
        authCells[target].value = '';
        authCells[target].focus();
        authReady();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        authCells[Math.max(0, Math.min(5, index + (event.key === 'ArrowLeft' ? -1 : 1)))].focus();
      }
    };
  });
  // `problem`: why the last try failed, true when the code was wrong. A code
  // that wasn't the reason (too many tries, no network) stays to be sent again.
  const showAuth = (problem = null) => {
    const wrong = problem === true || problem?.status === 401 || problem?.status === 400;
    showConnection(t('conn.authPlaceholder'));
    if (!problem || wrong) {
      authForm.reset();
      legacyToken = '';
    }
    authForm.hidden = false;
    // A wrong code shows in the red cells; anything else has to be said.
    const why = !problem || wrong ? '' : t(problem.status === 429 ? 'unlock.limited' : 'conn.lost');
    $('authError').textContent = why;
    $('authError').hidden = !why;
    authForm.classList.toggle('invalid', wrong);
    for (const cell of authCells) cell.setAttribute('aria-invalid', String(wrong));
    authReady();
    if (!problem || wrong) setTimeout(() => authCells[0].focus(), 0);
  };
  onLanguageChange(() => {
    if (!authForm.hidden) $('connectionTitle').textContent = t('conn.authPlaceholder');
    if (!$('unlockForm').hidden) $('connectionTitle').textContent = t('unlock.title');
  });
  authForm.onsubmit = async (event) => {
    event.preventDefault();
    if (authPending || (!legacyToken && !authCells.every(cell => cell.value))) return;
    const token = legacyToken || authCells.map(cell => cell.value).join('');
    authPending = true;
    authReady();
    try {
      await api('/api/auth', 'POST', { token });
      authForm.reset();
      legacyToken = '';
      showConnection(t('conn.connecting'));
      await load();
    } catch (error) {
      showAuth(error);
    } finally {
      authPending = false;
      authReady();
    }
  };

  const unlockForm = $('unlockForm');
  const unlockInput = $('unlockInput');
  const showLocked = (canUnlock = getHost()?.canUnlock) => {
    if (!canUnlock) { showConnection(t('conn.sessionLocked'), true); return; }
    showConnection(t('unlock.title'));
    unlockForm.classList.remove('invalid');
    unlockInput.removeAttribute('aria-invalid');
    $('unlockError').hidden = true;
    $('unlockSubmit').disabled = false;
    unlockForm.hidden = false;
    setTimeout(() => unlockInput.focus(), 0);
  };
  unlockInput.oninput = () => {
    unlockForm.classList.remove('invalid');
    unlockInput.removeAttribute('aria-invalid');
    $('unlockError').hidden = true;
  };
  unlockForm.onsubmit = async event => {
    event.preventDefault();
    if ($('unlockSubmit').disabled) return;
    const password = unlockInput.value;
    unlockInput.value = '';
    if (!password) return;
    $('unlockSubmit').disabled = true;
    $('unlockError').hidden = true;
    try {
      await api('/api/unlock', 'POST', { password });
      showConnection(t('conn.connecting'));
      await load();
    } catch (error) {
      if (error.authRequired) showAuth();
      else {
        unlockForm.classList.remove('invalid');
        void unlockForm.offsetWidth;
        unlockForm.classList.add('invalid');
        unlockInput.setAttribute('aria-invalid', 'true');
        const showMsg = error.status === 429 || error.code === 'unlock-rate-limited';
        $('unlockError').textContent = showMsg ? error.message : '';
        $('unlockError').hidden = !showMsg;
        unlockInput.focus();
      }
    } finally {
      $('unlockSubmit').disabled = false;
    }
  };
  return { showAuth, showLocked };
}

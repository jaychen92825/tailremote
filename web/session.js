import { codecName, createHevcFallbackTracker, createJitterBufferController, hasMain10HEVC, shouldPreferHdr, setViewerOffer, sortVideoCodecs, supportsEfficientHEVC } from './codec.js';
import { api, getClientId } from './api.js';
import { resolveOfferMaxSize } from './display-mode.js';
import { t } from './i18n.js';
import { inPip } from './pip.js';
import { inputSender } from './input.js';
import { decodeHostMessage } from './input-sender.js';
import {
  $, resetRemoteCursor, resolveSlowConnectActions, setTouchCursorShape, syncHdrComposition,
} from './overlay.js';
import { createPresentationWatchdog, createVideoPlaybackController } from './presentation-watchdog.js';
import { readInboundVideoDiag, summarizeRtcStats } from './rtc-stats.js';

// Longer than the Mac needs to put screens and windows back.
const DISCONNECT_TIMEOUT_MS = 8000;

// Remote access without Tailscale (native P2P): the viewer runs inside the
// remote bootstrap page, which lends its public STUN servers so this session
// can find a direct path too, and the relay when the page itself had to use
// it. Everywhere else: no ICE servers, as before.
export function remoteIceServers() {
  try {
    const servers = window.parent !== window && window.parent.__trRemoteIceServers;
    if (Array.isArray(servers)) {
      return servers.filter((s) => {
        const urls = [].concat(s?.urls ?? []);
        return urls.length && urls.every((u) => typeof u === 'string' && /^(stun|turns?):/.test(u));
      });
    }
  } catch {}
  return [];
}

// Done when gathering completes, or a short moment after the first public
// (STUN) address: on mobile data gathering often only "completes" once a
// slow STUN server times out, and one public address is enough. Where only
// the relay works, `type` "relay" waits for the address there instead.
function waitForIceGathering(pc, timeoutMs, type = 'srflx', afterPublicMs = 250) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let settle = 0;
    const finish = () => {
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCandidate);
      clearTimeout(timer);
      clearTimeout(settle);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === 'complete') finish(); };
    const startSettle = () => { if (!settle) settle = setTimeout(finish, afterPublicMs); };
    const wanted = (text) => (text || '').includes(` typ ${type} `);
    const onCandidate = (e) => { if (wanted(e.candidate?.candidate)) startSettle(); };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCandidate);
    // Candidates that arrived before this was called are in the description.
    if (wanted(pc.localDescription?.sdp)) startSettle();
  });
}

const AUTO_RECONNECT_DELAYS = [250, 500, 1000, 2000, 3500, 5000];
const AUTO_RECONNECT_STEADY_DELAY_MS = 5000;
// The Mac answers an offer in a second or two; without a limit, an offer sent
// into a dead link kept "Connecting" on screen for up to a minute.
const OFFER_TIMEOUT_MS = 12_000;
const AUTO_RECONNECT_MAX_MS = 120000;
const ALLOWED_CURSOR_SHAPES = new Set([
  'default', 'none', 'text', 'pointer', 'ew-resize', 'ns-resize', 'nwse-resize',
  'nesw-resize', 'move', 'wait', 'progress', 'crosshair', 'not-allowed', 'grab', 'grabbing',
  'zoom-in', 'zoom-out', 'context-menu', 'copy', 'alias', 'col-resize', 'row-resize',
]);

export function initSession({
  touchViewer,
  getHost,
  getDisplay,
  getPrefs,
  getOfferFps,
  refreshSound,
  scheduleHide,
  onFirstFrame,
  onVideoPlaying,
  onDisplayChange,
  onSessionReady,
  onDisplayGone,
  getInput,
  getTransfer,
  getControl,
  getOverlay,
  isPictureAsleep = () => false,
  overlay,
}) {
  const ov = () => overlay || getOverlay?.();
  const video = $('screen');
  const stage = $('stage');
  const panel = $('panel');
  let current = null;
  let lastIceState = 'none';
  let lastConnState = 'none';
  let lastRtcStats = null;
  let version = 0;
  let connectOverlayTimer;
  let autoReconnectTimer = null;
  let disconnectTimer = null;
  let lastID = null;
  let autoReconnectAttempts = 0;
  let autoReconnectStartedAt = 0;
  let pendingReconnect = false;
  let suppressAutoReconnect = false;
  let startupRecoveryAttempts = 0;
  let hevcAutoFallback = false;
  const hevcTracker = createHevcFallbackTracker();
  let foregroundWatchdog = null;
  let pauseResumeTimer = null;
  let pauseResumeAttempts = 0;
  const recordRtcStats = (stats, pc = current?.pc) => {
    const summary = summarizeRtcStats(stats);
    if (summary && (!current || current.pc === pc)) lastRtcStats = summary;
    return summary;
  };
  const snapshotRtcStats = async (pc = current?.pc, timeoutMs = 250) => {
    if (!pc || pc.connectionState === 'closed') return lastRtcStats;
    let timer;
    try {
      const stats = await Promise.race([
        pc.getStats(),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
      ]);
      return (stats ? recordRtcStats(stats, pc) : null) || lastRtcStats;
    } catch {
      return lastRtcStats;
    } finally {
      clearTimeout(timer);
    }
  };
  const readSessionVideoDiag = (pc) => readInboundVideoDiag(pc, recordRtcStats);

  const clearConnectOverlay = () => clearTimeout(connectOverlayTimer);
  const setSuppressAutoReconnect = (value) => { suppressAutoReconnect = value; };
  const resetStartupRecovery = () => {
    startupRecoveryAttempts = 0;
    hevcTracker.reset();
  };
  const resetHevcAutoFallback = () => {
    hevcAutoFallback = false;
    hevcTracker.reset();
  };

  function clearAutoReconnect(resetAttempts = false) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
    pendingReconnect = false;
    if (resetAttempts) {
      autoReconnectAttempts = 0;
      autoReconnectStartedAt = 0;
    }
  }

  function scheduleAutoReconnect(fallbackMessage) {
    if (ov()?.hostUpdating || suppressAutoReconnect || !getDisplay()) return false;
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
    if (document.visibilityState !== 'visible') {
      pendingReconnect = true;
      return true;
    }
    const now = Date.now();
    if (!autoReconnectStartedAt) autoReconnectStartedAt = now;
    const delay = autoReconnectAttempts < AUTO_RECONNECT_DELAYS.length
      ? AUTO_RECONNECT_DELAYS[autoReconnectAttempts]
      : AUTO_RECONNECT_STEADY_DELAY_MS;
    if (autoReconnectAttempts > 0 && (now - autoReconnectStartedAt) + delay > AUTO_RECONNECT_MAX_MS) {
      clearAutoReconnect(true);
      ov()?.showConnection(t('conn.lost'), true, {
        context: 'Web Viewer reconnect',
        error: fallbackMessage || 'Auto-reconnect exhausted',
      });
      return false;
    }
    autoReconnectAttempts++;
    const host = getHost();
    ov()?.showConnection(host?.name ? t('conn.connectingTo', { name: host.name }) : t('conn.connecting'), false);
    autoReconnectTimer = setTimeout(() => {
      autoReconnectTimer = null;
      if (!ov()?.hostUpdating && !suppressAutoReconnect && getDisplay()) connect();
    }, delay);
    return true;
  }

  function clearFirstFrameWatchdog(session, resetAttempts = false) {
    if (session?.firstFrameTimer) {
      clearTimeout(session.firstFrameTimer);
      session.firstFrameTimer = null;
    }
    if (resetAttempts) {
      startupRecoveryAttempts = 0;
      hevcTracker.reset();
    }
  }

  // replace: this connection makes way for a new one (a reconnect). The Mac
  // then keeps everything as it is for a while instead of starting to put its
  // screen, cover and windows back.
  function retire(session, { pageExit = false, deleteRemote = true, replace = false } = {}) {
    if (!session) return;
    const id = session.id;
    if (id) lastID = id;
    session.id = null;
    session.stopInputRecovery?.();
    session.stopJb?.();
    session.stopPresentationWatchdog?.();
    clearFirstFrameWatchdog(session, false);
    session.sendInput?.cancelPending?.();
    if (session === current) {
      syncHdrComposition(null);
      ov()?.resetHud();
      ov()?.clearPlaybackResume?.();
      clearTimeout(pauseResumeTimer);
      pauseResumeTimer = null;
      pauseResumeAttempts = 0;
      getInput().releaseAll();
      getTransfer?.()?.resetSession?.();
    }
    session.pc.close();
    if (deleteRemote && id) {
      const path = '/api/sessions/' + encodeURIComponent(id) + (replace ? '?reason=replace' : '');
      fetch(path, { method: 'DELETE', keepalive: pageExit }).catch(() => {});
    }
  }

  function stopSession({ deleteRemote = true, replace = false } = {}) {
    ov()?.clearSlowConnect();
    ov()?.clearPlaybackResume?.();
    clearAutoReconnect(true);
    clearFirstFrameWatchdog(current, true);
    clearTimeout(foregroundWatchdog);
    foregroundWatchdog = null;
    clearTimeout(pauseResumeTimer);
    pauseResumeTimer = null;
    pauseResumeAttempts = 0;
    ++version;
    clearTimeout(connectOverlayTimer);
    retire(current, { deleteRemote, replace });
    current = null;
    getControl?.()?.reset();
    resetRemoteCursor();
    video.srcObject = null;
    $('sound').disabled = true;
  }
  const retireOnPageHide = () => {
    ++version;
    retire(current, { pageExit: true });
    current = null;
    resetRemoteCursor();
  };

  const tabId = Math.random().toString(36).slice(2);
  const tabChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('tailremote.sessions') : null;
  // On the remote page all Macs share one address, and their displays have the
  // same names: another tab with another Mac is none of this one's business.
  const mac = new URLSearchParams(location.search).get('mac') || '';
  const claimTab = (displayId) => tabChannel?.postMessage({ type: 'claim', tabId, displayId, mac });
  if (tabChannel) {
    tabChannel.onmessage = ({ data }) => {
      if (!data || data.type !== 'claim' || data.tabId === tabId || (data.mac || '') !== mac) return;
      const display = getDisplay();
      if (!display || data.displayId !== display.id || !current) return;
      suppressAutoReconnect = true;
      stopSession();
      ov()?.showConnection(t('conn.activeOtherTab'), true);
    };
  }

  /**
   * The Disconnect button: tells the Mac this viewer is done, so it gives the
   * screen back now (main display, cover, display modes, windows moved here)
   * instead of after the grace periods for a dropped connection. Inside the
   * remote (native P2P) page it also asks that page to close the direct link.
   */
  let leaving = false;
  async function disconnect() {
    if (leaving) return false;
    leaving = true;
    try {
      return await leave();
    } finally {
      leaving = false;
    }
  }

  const tellRemotePage = (message) => {
    try {
      if (window.parent !== window) window.parent.postMessage(message, location.origin);
    } catch {}
  };

  async function leave() {
    // Pressed while reconnecting, there is no session right now, but the Mac
    // is still covered and waiting for this page to come back (up to three
    // minutes): the last session's ID tells it that nobody will.
    const sessionID = current?.id || lastID;
    lastID = null;
    suppressAutoReconnect = true;
    clearAutoReconnect(true);
    let told = false;
    let others = 0;
    // The Mac answers once everything is put back, which takes a moment, and
    // over a dead link not at all: say at once that the button did something,
    // and let the remote page know that a link that ends now stays ended.
    document.body.classList.add('disconnected');
    ov()?.showConnection(t('conn.disconnecting'));
    getTransfer?.()?.stopFiles();
    tellRemotePage({ type: 'tr-disconnecting' });
    if (sessionID) {
      try {
        others = (await api('/api/sessions/' + encodeURIComponent(sessionID) + '/disconnect', 'POST', {}, { timeoutMs: DISCONNECT_TIMEOUT_MS })).viewers || 0;
        told = true;
      } catch {}
    }
    // An older Mac without the route still gets the plain session delete.
    stopSession({ deleteRemote: !told });
    ov()?.showConnection(t(others ? 'conn.disconnectedOthers' : told || !sessionID ? 'conn.disconnected' : 'conn.disconnectedUntold'), true);
    tellRemotePage({ type: 'tr-disconnect', told });
    return told;
  }

  const viewerHdr = window.matchMedia?.('(dynamic-range: high)');
  const localCodecs = typeof RTCRtpReceiver !== 'undefined'
    ? RTCRtpReceiver.getCapabilities?.('video')?.codecs || [] : [];
  let main10 = hasMain10HEVC(localCodecs);
  function videoPreferences() {
    const prefs = getPrefs();
    const display = getDisplay();
    const host = getHost();
    if (!prefs || !display || !host) return null;
    const effectiveCodec = hevcAutoFallback && prefs.codec === 'auto' ? 'H264' : prefs.codec;
    const preferHdr = shouldPreferHdr(prefs.dataSaver, display, host.codecs,
      effectiveCodec, viewerHdr?.matches, main10);
    return { effectiveCodec, preferHdr };
  }

  function hdrChanged() {
    if (!current) return false;
    const next = videoPreferences();
    return next !== null && current.preferHdr !== next.preferHdr;
  }

  function onHdrChange() {
    if (ov()?.hostUpdating || suppressAutoReconnect || !hdrChanged()) return;
    if (document.visibilityState !== 'visible') {
      pendingReconnect = true;
      return;
    }
    connect();
  }
  if (viewerHdr?.addEventListener) viewerHdr.addEventListener('change', onHdrChange);
  else viewerHdr?.addListener?.(onHdrChange);

  async function connect(switchDirection = false) {
    suppressAutoReconnect = false;
    document.body.classList.remove('disconnected');
    clearAutoReconnect(false);
    const generation = ++version;
    const hadPicture = Boolean(video.srcObject && video.videoWidth > 0 && $('connection').hidden);
    clearTimeout(connectOverlayTimer);
    retire(current, { replace: true });
    current = null;
    lastRtcStats = null;
    resetRemoteCursor();
    if (!hadPicture) video.srcObject = null;
    $('sound').disabled = true;
    const host = getHost();
    const display = getDisplay();
    const prefs = getPrefs();
    if (!host || !display || !prefs) return;
    if (typeof window.RTCPeerConnection !== 'function') {
      suppressAutoReconnect = true;
      clearAutoReconnect(true);
      ov()?.showConnection(t('conn.noWebRTC'), true, {
        context: 'WebRTC support',
        error: 'RTCPeerConnection unavailable',
      });
      return;
    }
    claimTab(display.id);
    if (hadPicture) {
      connectOverlayTimer = setTimeout(() => {
        if (generation === version) ov()?.showConnection(t('conn.connectingTo', { name: host.name }));
      }, 1500);
    } else if (ov()?.completedUpdateVersion) {
      ov().showConnection(t('update.reconnectingTitle', { version: ov().completedUpdateVersion }));
      $('connectionSub').textContent = t('update.reconnectingSub');
      $('connectionSub').hidden = false;
    } else {
      ov()?.showConnection(t('conn.connectingTo', { name: host.name }));
    }
    try {
      const preferences = videoPreferences();
      if (!preferences) return;
      const { effectiveCodec, preferHdr } = preferences;
      const pc = new RTCPeerConnection({ iceServers: remoteIceServers() });
      const channel = pc.createDataChannel('input');
      channel.binaryType = 'arraybuffer';
      let inputFailed = false;
      const mouseChannel = pc.createDataChannel('mouse', { ordered: false, maxRetransmits: 0 });
      let micChannel = null;
      const session = {
        pc,
        // Read by the detailed stats HUD (send queue backlog).
        channels: [channel, mouseChannel],
        isInputHealthy: () => !inputFailed && channel.readyState === 'open',
        sendInput: inputSender(channel, mouseChannel),
        sendRaw: (text) => {
          if (channel.readyState !== 'open') return false;
          channel.send(text);
          return true;
        },
        // Remote microphone blocks go on a channel of their own, opened when
        // the microphone is first used: on the mouse channel they kept its
        // buffer from emptying, and pointer moves wait for that. Dropped
        // rather than queued when the link is slow, so the delay stays small.
        sendMic: (bytes) => {
          if (current !== session) return false;
          micChannel ??= pc.createDataChannel('mic', { ordered: false, maxRetransmits: 0 });
          if (micChannel.readyState !== 'open' || micChannel.bufferedAmount > 32768) return false;
          micChannel.send(bytes);
          return true;
        },
        audio: prefs.audio,
        preferHdr,
        id: null,
        offerMaxSize: null,
      };
      current = session;
      const recoverInput = () => {
        if (current !== session) return;
        inputFailed = true;
        snapshotRtcStats(pc);
        scheduleAutoReconnect(t('conn.lost'));
      };
      channel.onclose = channel.onerror = recoverInput;
      channel.addEventListener('open', () => {
        if (current !== session) return;
        getControl?.()?.opened(session);
        getTransfer?.()?.lookForFiles();
      }, { once: true });
      session.stopInputRecovery = () => { channel.onclose = channel.onerror = null; };
      ov()?.startSlowConnectDiag(session);
      const onDisplayConfigChanged = onDisplayChange(session);
      const directionSwitched = (reason = t('conn.directionSwitched')) => {
        if (current !== session) return;
        suppressAutoReconnect = true;
        stopSession({ deleteRemote: false });
        ov()?.showConnection(reason, true);
      };
      channel.onmessage = async ({ data }) => {
        if (session !== current) return;
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          const msg = decodeHostMessage(data);
          if (!msg || current !== session) return;
          if (msg.type === 'host-update-state') {
            ov()?.receiveHostUpdate(msg.update);
            return;
          }
          if (msg.type === 'sas-result') {
            if (msg.ok === false) getTransfer?.()?.showToast(t('sas.requiresUnlock'), 5000);
            return;
          }
          if (msg.type === 'cursor-embedded') {
            stage.classList.toggle('cursor-embedded', !!msg.embedded);
            return;
          }
          if (msg.type === 'cursor-shape' && typeof msg.cursor === 'string') {
            const valid = ALLOWED_CURSOR_SHAPES.has(msg.cursor);
            const nextCursor = valid ? msg.cursor : 'default';
            stage.style.cursor = valid ? msg.cursor : '';
            setTouchCursorShape(nextCursor);
            return;
          }
          await getTransfer().handleRemoteMessage(msg);
          return;
        }
        // Four were too many, and nobody looked at this one.
        if (data === 'control:full') { directionSwitched(t('control.dropped')); return; }
        if (getControl?.()?.receive(data)) return;
        if (data === 'files-offer') {
          getTransfer?.()?.lookForFiles();
          return;
        }
        if (data === 'display-configuration-changed') {
          await onDisplayConfigChanged();
          return;
        }
        if (data === 'session-locked') { stopSession(); ov()?.showLocked(); return; }
        if (data === 'direction-switched' || data === 'session-replaced') directionSwitched(data === 'session-replaced' ? t('conn.replaced') : t('conn.directionSwitched'));
        // Someone at the Mac took it back (Control-Option-Command-Escape): stay
        // disconnected until a Reconnect here.
        if (data === 'local-takeover') directionSwitched(t('conn.localTakeover'));
      };
      const stream = new MediaStream();
      let firstFrameReady = false;
      const isStreamReady = () => video.srcObject === stream && video.videoWidth > 0 && video.readyState >= 2;
      const markFirstFrameReady = () => {
        if (firstFrameReady) return;
        firstFrameReady = true;
        clearFirstFrameWatchdog(session, true);
        const acknowledge = () => session.sendRaw('video-ready');
        if (channel.readyState === 'open') acknowledge();
        else channel.addEventListener('open', acknowledge, { once: true });
      };
      session.onFirstFrame = () => {
        if (video.srcObject === stream && video.videoWidth > 0) markFirstFrameReady();
      };
      const canRunFirstFrameWatchdog = () =>
        current === session &&
        !firstFrameReady &&
        !playback.isBlocked() &&
        document.visibilityState === 'visible' &&
        !ov()?.hostUpdating &&
        !suppressAutoReconnect;
      const scheduleFirstFrameWatchdog = () => {
        if (session.firstFrameTimer || !canRunFirstFrameWatchdog()) return;
        session.firstFrameTimer = setTimeout(async () => {
          session.firstFrameTimer = null;
          if (!canRunFirstFrameWatchdog()) return;
          if (isStreamReady()) {
            markFirstFrameReady();
            ensureVideoPlaying();
            return;
          }
          const diagBefore = await readSessionVideoDiag(pc);
          if (!canRunFirstFrameWatchdog()) return;
          const keyframeRequested = (!diagBefore || !diagBefore.framesDecoded) &&
            Boolean(session.sendRaw('request-keyframe'));
          if (!keyframeRequested && (!diagBefore || !diagBefore.framesDecoded) && channel.readyState !== 'open') {
            channel.addEventListener('open', () => {
              if (current === session && !firstFrameReady) session.sendRaw('request-keyframe');
            }, { once: true });
          }
          ensureVideoPlaying();
          const retryWaitMs = 2500 + startupRecoveryAttempts * 2000;
          session.firstFrameTimer = setTimeout(async () => {
            session.firstFrameTimer = null;
            if (!canRunFirstFrameWatchdog()) return;
            if (isStreamReady()) {
              markFirstFrameReady();
              ensureVideoPlaying();
              return;
            }
            const diagAfter = await readSessionVideoDiag(pc);
            if (!canRunFirstFrameWatchdog()) return;
            const hostCodecs = Array.isArray(getHost()?.codecs) ? getHost().codecs : [];
            const hostSupportsH264 = hostCodecs.length === 0 || hostCodecs.includes('H264');
            if (hevcTracker.record({
              diagBefore,
              diagAfter,
              keyframeRequested,
              codecPref: getPrefs()?.codec,
              hostSupportsH264,
              alreadyFellBack: hevcAutoFallback,
              streamReady: isStreamReady(),
            })) {
              hevcAutoFallback = true;
              hevcTracker.reset();
              startupRecoveryAttempts = 0;
              clearAutoReconnect(false);
              const transfer = getTransfer?.();
              if (transfer && !transfer.hasActionToast?.()) {
                transfer.showToast(t('net.switchedH264'), 6000);
              }
              connect();
              return;
            }
            if (!diagAfter || !diagAfter.framesDecoded || !isStreamReady()) {
              if (startupRecoveryAttempts < 2) {
                startupRecoveryAttempts++;
                clearAutoReconnect(false);
                connect();
              } else {
                stopSession();
                ov()?.showConnection(t('conn.lost'), true, {
                  context: 'WebRTC video stream',
                  error: 'No video frames decoded after recovery retries',
                });
                const prefsNow = getPrefs();
                if (prefsNow) {
                  const actions = resolveSlowConnectActions({
                    ice: 'connected',
                    pkts: diagAfter?.packetsReceived || 0,
                    decoded: diagAfter?.framesDecoded ?? 0,
                    codecMime: diagAfter?.codec || '',
                    codecPref: prefsNow.codec,
                    dataSaver: prefsNow.dataSaver,
                    canH264: hostSupportsH264,
                  });
                  $('dataSaverButton').hidden = !actions.showDataSaver;
                  $('fallbackH264Button').hidden = !actions.showFallbackH264;
                  if (actions.showFallbackH264 || actions.showDataSaver) $('reconnect').hidden = true;
                }
              }
            } else {
              ensureVideoPlaying();
            }
          }, retryWaitMs);
        }, 1500);
      };
      session.armFirstFrameWatchdog = scheduleFirstFrameWatchdog;
      video.onloadeddata = () => {
        if (current !== session || video.srcObject !== stream || !video.videoWidth) return;
        clearTimeout(connectOverlayTimer);
        video.onloadeddata = null;
        markFirstFrameReady();
      };
      const showPlaybackResumePrompt = () => {
        clearFirstFrameWatchdog(session, false);
        ov()?.showPlaybackResume(() => {
          if (current !== session) return;
          playback.play(true);
          ov()?.startSlowConnectDiag(session);
          scheduleFirstFrameWatchdog();
        });
      };
      const playback = createVideoPlaybackController({
        video,
        stream,
        isActive: () => current === session,
        isSuppressed: () => Boolean(ov()?.hostUpdating),
        wantsAudio: () => Boolean(getPrefs()?.audio),
        refreshSound,
        onBlocked: showPlaybackResumePrompt,
      });
      const ensureVideoPlaying = playback.play;
      session.resumeVideo = playback.play;
      session.isPlaybackBlocked = playback.isBlocked;
      session.isPlayInFlight = playback.isPlayInFlight;
      session.applyAudio = playback.applyAudio;
      session.tryAutoUnmute = playback.tryAutoUnmute;
      const jb = createJitterBufferController(pc, () => current === session);
      session.stopJb = jb.stop;
      session.jbState = jb.state;
      const presentationWatchdog = createPresentationWatchdog({
        video,
        isSessionActive: () => current === session && session.pc?.connectionState === 'connected',
        isSuppressed: () => Boolean(ov()?.hostUpdating || suppressAutoReconnect),
        readDiag: () => readSessionVideoDiag(pc),
        onResumeVideo: () => session.resumeVideo?.(),
        onRequestKeyframe: () => session.sendRaw('request-keyframe'),
        onReconnect: () => {
          clearAutoReconnect(true);
          connect();
        },
      });
      session.stopPresentationWatchdog = presentationWatchdog.stop;
      session.resetPresentationWatchdog = presentationWatchdog.reset;
      session.onPresentationPause = presentationWatchdog.onPause;
      session.onPresentationPlaying = () => {
        playback.onPlaying();
        presentationWatchdog.onPlaying();
      };
      pc.ontrack = ({ track, receiver }) => {
        if (current !== session) return;
        stream.addTrack(track);
        if (track.kind === 'video') {
          jb.setReceiver(receiver);
          syncHdrComposition(session);
          video.srcObject = stream;
          ensureVideoPlaying();
          track.onunmute = () => {
            if (current === session && video.paused) ensureVideoPlaying();
          };
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (current !== session) return;
        lastIceState = pc.iceConnectionState || 'none';
        if (lastIceState === 'failed' || lastIceState === 'disconnected') snapshotRtcStats(pc);
      };
      pc.onconnectionstatechange = () => {
        if (current !== session) return;
        lastConnState = pc.connectionState || 'none';
        syncHdrComposition(session);
        lastIceState = pc.iceConnectionState || lastIceState;
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') ov()?.resetHud();
        if (pc.connectionState === 'connected') {
          clearAutoReconnect(true);
          if (!video.srcObject && stream.getVideoTracks().length > 0) video.srcObject = stream;
          if (playback.isBlocked() && video.paused) showPlaybackResumePrompt();
          else ensureVideoPlaying();
          scheduleFirstFrameWatchdog();
          // The link came back just after the card went up: a picture that
          // never stopped doesn't announce itself, so take the card away.
          if (firstFrameReady && !video.paused && video.srcObject === stream && !$('connection').hidden) video.onplaying();
          scheduleHide();
          jb.start();
          presentationWatchdog.start();
        } else if (pc.connectionState === 'disconnected') {
          jb.stop();
          presentationWatchdog.stop();
          snapshotRtcStats(pc);
          if (ov()?.hostUpdating) return;
          clearTimeout(disconnectTimer);
          disconnectTimer = setTimeout(() => {
            if (ov()?.hostUpdating || current !== session || pc.connectionState !== 'disconnected') return;
            scheduleAutoReconnect(t('conn.lost'));
          }, 1500);
        } else if (pc.connectionState === 'failed') {
          jb.stop();
          presentationWatchdog.stop();
          snapshotRtcStats(pc);
          if (ov()?.hostUpdating) return;
          if (!scheduleAutoReconnect(t('conn.lost'))) {
            video.pause();
            video.srcObject = null;
            ov()?.showConnection(t('conn.lost'), true, {
              context: 'WebRTC session',
              error: `PeerConnection failed (ice=${pc.iceConnectionState || 'unknown'})`,
            });
          }
        }
      };
      const transceiver = pc.addTransceiver('video', { direction: 'recvonly' });
      const streamGeometry = {
        pixelWidth: Math.max(2, Math.floor(Math.round(display.pixelWidth) / 2) * 2),
        pixelHeight: Math.max(2, Math.floor(Math.round(display.pixelHeight) / 2) * 2),
      };
      const requestFps = prefs.fps;
      const offerFps = getOfferFps();
      let autoHEVC = !preferHdr && effectiveCodec === 'auto' &&
        await supportsEfficientHEVC(host.codecs, localCodecs, streamGeometry, requestFps);
      const preferred = codecName(preferHdr ? 'H265' : (effectiveCodec === 'auto' ? (autoHEVC ? 'H265' : 'H264') : effectiveCodec));
      if (localCodecs.length && transceiver.setCodecPreferences) {
        transceiver.setCodecPreferences(sortVideoCodecs(localCodecs, preferred, autoHEVC, preferHdr));
      }
      if (prefs.audio) pc.addTransceiver('audio', { direction: 'recvonly' });
      const offerMeta = await setViewerOffer(pc, streamGeometry, offerFps, effectiveCodec, preferHdr, requestFps);
      // Remote (native P2P): send the phone's public candidates too, so the
      // Mac's checks open its own NAT toward the phone.
      const lent = remoteIceServers();
      const relayed = lent.some((s) => String([].concat(s.urls)[0]).startsWith('turn'));
      if (lent.length) await waitForIceGathering(pc, relayed ? 8000 : 3000, relayed ? 'relay' : 'srflx');
      // The browser connects to the private UDP candidate in the host answer.
      if (generation !== version) return;
      session.preferHdr = Boolean(offerMeta.hdr);
      if (preferHdr && !session.preferHdr) {
        main10 = false;
        autoHEVC = effectiveCodec === 'auto' &&
          await supportsEfficientHEVC(host.codecs, localCodecs, streamGeometry, requestFps);
        if (generation !== version) return;
      }
      const request = {
        sdp: pc.localDescription.sdp,
        displayID: display.id,
        fps: requestFps,
        audio: prefs.audio,
        showCursor: false,
        clientId: getClientId(),
      };
      if (host.supportsQualityMode) request.dataSaver = Boolean(prefs.dataSaver);
      else if (prefs.dataSaver) request.maxBitrateMbps = 3;
      if (prefs.codec !== 'auto') request.codec = prefs.codec;
      if (offerMeta.hdr && !prefs.dataSaver) {
        request.hdr = true;
        if (prefs.codec === 'auto') request.preferredCodec = 'H265';
      } else if (autoHEVC) request.preferredCodec = 'H265';
      else if (hevcAutoFallback && prefs.codec === 'auto') request.preferredCodec = 'H264';
      if (offerMeta?.hevcLevel) request.hevcLevel = offerMeta.hevcLevel;
      if (switchDirection) request.switchDirection = true;
      const maxSize = resolveOfferMaxSize(touchViewer, streamGeometry, Boolean(prefs.dataSaver));
      if (maxSize) {
        request.maxWidth = maxSize.maxWidth;
        request.maxHeight = maxSize.maxHeight;
      }
      session.offerMaxSize = maxSize ? { maxWidth: maxSize.maxWidth, maxHeight: maxSize.maxHeight } : null;
      session.fps = request.fps;
      const answer = await api('/api/offer', 'POST', request, { timeoutMs: OFFER_TIMEOUT_MS });
      session.id = answer.sessionID;
      if (generation !== version) {
        retire(session, { replace: current !== null });
        return;
      }
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      if (generation !== version) return;
      onSessionReady?.();
      $('sound').disabled = false;
      ensureVideoPlaying();
    } catch (error) {
      if (generation !== version) return;
      retire(current, { replace: !(error.status >= 400 && error.status < 500) });
      current = null;
      resetRemoteCursor();
      if (error.status === 401 || error.authRequired) {
        suppressAutoReconnect = true;
        clearAutoReconnect(true);
        ov()?.showAuth();
      } else if (error.code === 'session-locked') {
        suppressAutoReconnect = true;
        clearAutoReconnect(true);
        ov()?.showLocked();
      } else if (error.code === 'reverse-control') {
        suppressAutoReconnect = true;
        clearAutoReconnect(true);
        ov()?.showConnection(t('conn.reverseControl', { name: host.name }), true);
        $('reconnect').hidden = $('addVirtualButton').hidden = true;
        $('switchDirection').hidden = $('keepDirection').hidden = false;
      } else if (error.code === 'too-many-devices') {
        suppressAutoReconnect = true;
        clearAutoReconnect(true);
        ov()?.showConnection(error.message, true);
      } else if (error.status === 404 && onDisplayGone?.()) {
        // The display is gone (lid closed, monitor unplugged): the page goes
        // on with another one.
      } else if (error.status && error.status >= 400 && error.status < 500) {
        suppressAutoReconnect = true;
        clearAutoReconnect(true);
        ov()?.showConnection(t('conn.failed'), true, {
          context: 'WebRTC signaling',
          error: error.detail || error.message || `HTTP ${error.status}`,
        });
      } else if (!scheduleAutoReconnect(error.detail || error.message)) {
        ov()?.showConnection(t('conn.failed'), true, {
          context: 'WebRTC signaling',
          error: error.detail || error.message || String(error),
        });
      }
    }
  }

  const unlockAutoplayAudio = () => {
    if (!video.paused) return current?.tryAutoUnmute?.();
    if (current?.pc?.connectionState === 'connected' && video.srcObject && !current.isPlaybackBlocked?.()) {
      clearTimeout(pauseResumeTimer);
      pauseResumeAttempts = 0;
      current.resumeVideo?.(true);
    }
  };
  const capture = { capture: true, passive: true };
  let unlockPointer = null;
  window.addEventListener('pointerdown', (e) => { if (!e.isPrimary) unlockPointer = null; }, capture);
  window.addEventListener('pointercancel', () => { unlockPointer = null; }, capture);
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return unlockAutoplayAudio();
    unlockPointer = e.isPrimary ? e.pointerId : null;
  }, capture);
  stage.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch' || !e.isPrimary || e.pointerId !== unlockPointer) return;
    unlockPointer = null;
    unlockAutoplayAudio();
  }, capture);
  window.addEventListener('keydown', unlockAutoplayAudio, capture);
  video.addEventListener('pause', () => {
    const session = current;
    session?.onPresentationPause?.();
    clearTimeout(pauseResumeTimer);
    if (!session || session.pc?.connectionState !== 'connected' || document.visibilityState !== 'visible' || !video.srcObject || ov()?.hostUpdating || suppressAutoReconnect || pauseResumeAttempts >= 2) return;
    pauseResumeTimer = setTimeout(() => {
      if (current !== session || session.pc?.connectionState !== 'connected' || document.visibilityState !== 'visible' || !video.paused || !video.srcObject || ov()?.hostUpdating || suppressAutoReconnect) return;
      if (session.isPlayInFlight?.()) return;
      pauseResumeAttempts++;
      session.resumeVideo?.();
    }, 250);
  });

  video.onplaying = () => {
    clearTimeout(pauseResumeTimer);
    if (pauseResumeAttempts > 0) {
      pauseResumeTimer = setTimeout(() => {
        if (!video.paused) pauseResumeAttempts = 0;
      }, 2000);
    }
    if (ov()?.hostUpdating) return;
    current?.onFirstFrame?.();
    current?.onPresentationPlaying?.();
    if (current?.isInputHealthy()) clearAutoReconnect(true);
    const updatedVersion = ov()?.completedUpdateVersion ?? null;
    if (updatedVersion !== null) {
      getTransfer().showToast(t('update.completedToast', { version: updatedVersion }), 5000);
      ov()?.clearCompletedUpdateVersion();
    }
    clearTimeout(connectOverlayTimer);
    ov()?.clearSlowConnect();
    ov()?.clearPlaybackResume?.();
    $('connection').hidden = true;
    refreshSound();
    if (!panel.open) stage.focus({ preventScroll: true });
    onFirstFrame();
    onVideoPlaying?.();
  };

  /**
   * Back in front: plays on, and only when no picture is presented within a
   * moment binds the stream to the video element again.
   */
  const REBIND_AFTER_MS = 700;
  // A paused picture (picture-sleep.js) has to be captured afresh first.
  const WAKE_CHECK_MS = 4000;
  function rebindIfFrozen(session, playVideo, afterMs = REBIND_AFTER_MS) {
    const rebind = () => {
      if (current !== session || document.visibilityState !== 'visible' || inPip(video)) return;
      const activeStream = video.srcObject;
      if (!activeStream) return;
      video.srcObject = null;
      requestAnimationFrame(() => {
        if (current !== session || document.visibilityState !== 'visible') return;
        if (!video.srcObject) video.srcObject = activeStream;
        playVideo();
        session.sendRaw('request-keyframe');
      });
    };
    // Without a way to see presented frames, bind at once as before.
    if (typeof video.requestVideoFrameCallback !== 'function') {
      rebind();
      return;
    }
    let presented = false;
    const handle = video.requestVideoFrameCallback(() => { presented = true; });
    playVideo();
    setTimeout(() => {
      if (presented) return;
      video.cancelVideoFrameCallback?.(handle);
      rebind();
    }, afterMs);
  }

  /**
   * After coming back: the picture asked for must be decoded, or the
   * connection is made again. On a slow link the picture (a full one) can take
   * several seconds to arrive; as long as packets keep coming it is waited
   * for, since a new connection would only have to send it all over again.
   */
  const FOREGROUND_CHECK_MS = 1200;
  const FOREGROUND_CHECKS = 5;
  let foregroundRound = 0;
  async function checkForegroundStream(session, firstMs = FOREGROUND_CHECK_MS) {
    clearTimeout(foregroundWatchdog);
    const round = ++foregroundRound;
    const usable = () => round === foregroundRound && current === session && document.visibilityState === 'visible' &&
      !ov()?.hostUpdating && !suppressAutoReconnect && !session.isPlaybackBlocked?.();
    const first = await readSessionVideoDiag(session.pc);
    if (first?.framesDecoded == null || !usable()) return;
    let packets = first.packetsReceived;
    let checks = 0;
    const next = () => {
      foregroundWatchdog = setTimeout(async () => {
        if (!usable()) return;
        const now = await readSessionVideoDiag(session.pc);
        if (now?.framesDecoded == null || !usable() || now.framesDecoded > first.framesDecoded) return;
        checks += 1;
        if (now.packetsReceived > packets && checks < FOREGROUND_CHECKS) {
          packets = now.packetsReceived;
          next();
          return;
        }
        clearAutoReconnect(true);
        connect();
      }, checks ? FOREGROUND_CHECK_MS : firstMs);
    };
    next();
  }

  const recoverConnection = (event) => {
    if (event?.type === 'visibilitychange') current?.resetPresentationWatchdog?.();
    if (document.visibilityState !== 'visible' || ov()?.hostUpdating || suppressAutoReconnect || !getDisplay()) return;
    const state = current?.pc?.connectionState;
    if (pendingReconnect || !current || state === 'disconnected' || state === 'failed' || state === 'closed') {
      clearAutoReconnect(true);
      connect();
      return;
    }
    if (state === 'connected') {
      current.armFirstFrameWatchdog?.();
    }
    if (state === 'connected' && video.srcObject) {
      const session = current;
      clearTimeout(pauseResumeTimer);
      pauseResumeAttempts = 0;
      const playVideo = () => session.resumeVideo?.();
      if (event?.type === 'visibilitychange') {
        session.sendRaw('request-keyframe');
        // Some phones keep a video element frozen after the page was in the
        // background, although frames are decoded again. Binding the stream
        // anew wakes it, but shows black until the next picture, so it is done
        // only when the picture asked for above doesn't show up by itself.
        // Never in the mini window: that would close it.
        const asleep = isPictureAsleep();
        if (touchViewer && !inPip(video)) rebindIfFrozen(session, playVideo, asleep ? WAKE_CHECK_MS : undefined);
        else if (video.paused) playVideo();
        checkForegroundStream(session, asleep ? WAKE_CHECK_MS : undefined);
      } else if (video.paused) {
        playVideo();
      }
    }
  };
  // Tell the Mac when the page goes to the background and comes back: a
  // backgrounded page may be frozen by the phone and go silent, and the Mac
  // then keeps its layout for a while (BackgroundHold) instead of restoring
  // and re-laying everything out when the phone returns.
  const notifyVisibility = () => {
    const session = current;
    if (!session || session.pc?.connectionState !== 'connected') return;
    session.sendRaw(document.visibilityState === 'hidden' ? 'viewer-paused' : 'viewer-resumed');
  };
  // Inside the remote page: it noticed that nothing came through any more and
  // has made a new connection to the Mac. The picture's own one most likely
  // went silent with it: make a new one now, seconds before the browser gives
  // the old one up. One that still works stays.
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || window.parent === window || event.origin !== location.origin) return;
    // Another Mac was chosen there: leave this one as the button here does.
    if (event.data?.type === 'tr-leave') void disconnect();
    if (event.data?.type !== 'tr-new-link') return;
    if (current?.pc?.connectionState === 'connected' && !ov()?.isStalled()) return;
    if (ov()?.hostUpdating || suppressAutoReconnect || !getDisplay()) return;
    if (document.visibilityState !== 'visible') { pendingReconnect = true; return; }
    clearAutoReconnect(true);
    connect();
  });
  document.addEventListener('visibilitychange', notifyVisibility);
  document.addEventListener('visibilitychange', recoverConnection);
  window.addEventListener('online', recoverConnection);

  return {
    get current() { return current; },
    getConnStates: () => ({ ice: lastIceState, conn: lastConnState }),
    getRtcStats: () => lastRtcStats,
    snapshotRtcStats,
    recordRtcStats,
    readInboundVideoDiag: readSessionVideoDiag,
    // The picture was paused and is asked for again.
    watchPicture: (session) => checkForegroundStream(session, WAKE_CHECK_MS),
    clearConnectOverlay,
    setSuppressAutoReconnect,
    resetStartupRecovery,
    resetHevcAutoFallback,
    claimTab,
    hdrChanged,
    onHdrChange,
    stopSession,
    connect,
    disconnect,
    canDisconnect: () => Boolean(current || lastID),
    retireOnPageHide,
  };
}

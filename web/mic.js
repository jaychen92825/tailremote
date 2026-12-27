// Remote microphone: the phone's microphone goes to the Mac, where TailRemote
// plays it into its own audio plug-in, TailRemote Microphone, so apps on the
// Mac can pick that as their microphone. The plug-in comes with the app and is
// installed on first use (the Mac asks for its password once). Only on https
// (browsers allow the microphone nowhere else). Sent over the unordered
// "mouse" data channel as 10 ms blocks: [0x40, seq lo, seq hi, 240 × int16 LE
// at 24 kHz]; [0x41] ends.
import { api } from './api.js';
import { t } from './i18n.js';

export const MIC_FRAME = 0x40;
export const MIC_STOP = 0x41;

export function micFrame(seq, pcm) {
  const bytes = new Uint8Array(3 + pcm.byteLength);
  bytes[0] = MIC_FRAME;
  bytes[1] = seq & 0xff;
  bytes[2] = (seq >> 8) & 0xff;
  bytes.set(new Uint8Array(pcm.buffer || pcm, pcm.byteOffset || 0, pcm.byteLength), 3);
  return bytes;
}

// Lifecycle: idle → starting → active → idle. Every start gets a token; stop()
// (or a newer start) moves the token on, so a start that is still waiting on
// the plug-in check, the browser's permission prompt or the audio worklet
// can't switch the microphone on afterwards, and whatever it created is
// released. The microphone belongs to the session it started on: it sends to
// that session only, and stops by itself as soon as that session is no longer
// the current one (ended, or replaced by a reconnect); turning it on again is
// a new choice.
export function createRemoteMic({ getSession, showToast, onChange = () => {} }) {
  let state = 'idle';
  let token = 0;
  let active = null; // { stream, ctx, session }
  let seq = 0;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function release(stream, ctx) {
    for (const track of stream?.getTracks?.() || []) track.stop();
    ctx?.close?.()?.catch?.(() => {});
  }

  function setState(next) {
    const wasOn = state === 'active';
    state = next;
    if (wasOn !== (state === 'active')) onChange(state === 'active');
  }

  // Makes sure the Mac's audio plug-in is installed and loaded; installs it
  // (after asking) when it isn't. Returns false when the microphone can't
  // start; null when the start was cancelled meanwhile.
  async function ensurePlugin(mine) {
    let status = await api('/api/mic');
    if (mine !== token) return null;
    if (!status.bundled) {
      showToast(t('mic.notBundled'), 6000);
      return false;
    }
    if (!status.installed || status.needsUpdate) {
      if (!window.confirm(t(status.needsUpdate ? 'mic.updateConfirm' : 'mic.installConfirm'))) return false;
      if (mine !== token) return null;
      showToast(t('mic.passwordOnMac'), 15000);
      status = await api('/api/mic/install', 'POST');
      if (mine !== token) return null;
    }
    // The sound service takes a moment to load the plug-in after a restart.
    for (let i = 0; i < 16 && !status.ready; i++) {
      await sleep(500);
      if (mine !== token) return null;
      status = await api('/api/mic');
      if (mine !== token) return null;
    }
    if (!status.ready) {
      showToast(t('mic.notLoaded'), 9000);
      return false;
    }
    return true;
  }

  async function start() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      showToast(t('mic.needsHttps'), 6000);
      return;
    }
    const session = getSession();
    if (!session?.sendMic) return;
    const mine = ++token;
    setState('starting');
    let stream = null;
    let ctx = null;
    // Still this start's turn, and still the session it started on.
    const current = () => mine === token && getSession() === session;
    try {
      const ready = await ensurePlugin(mine);
      if (!ready || !current()) {
        if (mine === token) setState('idle');
        return;
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (!current()) throw cancelled();
      ctx = new AudioContext();
      await ctx.audioWorklet.addModule('/mic-worklet.js');
      if (!current()) throw cancelled();
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'tailremote-mic');
      // The node only runs while connected to the output; keep it silent.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      source.connect(node);
      node.connect(mute);
      mute.connect(ctx.destination);
      node.port.onmessage = ({ data }) => {
        if (mine !== token || state !== 'active') return;
        if (getSession() !== session) {
          // The session it was turned on for is gone: never follow a new one.
          stop();
          showToast(t('mic.offReconnect'), 6000);
          return;
        }
        session.sendMic(micFrame(seq, new Int16Array(data)));
        seq = (seq + 1) & 0xffff;
      };
      active = { stream, ctx, session };
      setState('active');
      showToast(t('mic.on'), 5000);
    } catch (err) {
      release(stream, ctx);
      if (mine === token) setState('idle');
      if (err?.cancelled) return;
      throw err;
    }
  }

  function cancelled() {
    const err = new Error('cancelled');
    err.cancelled = true;
    return err;
  }

  function stop() {
    token++;
    const was = active;
    active = null;
    if (was) {
      // Tell the Mac, but only the session it was sending to.
      if (getSession() === was.session) was.session.sendMic?.(new Uint8Array([MIC_STOP]));
      release(was.stream, was.ctx);
    }
    setState('idle');
  }

  return {
    get on() { return state === 'active'; },
    get state() { return state; },
    async toggle() {
      // A tap while it is starting cancels the start.
      if (state !== 'idle') {
        stop();
        return;
      }
      try {
        await start();
      } catch (err) {
        showToast(err?.name === 'NotAllowedError' ? t('mic.denied') : (err?.message || String(err)), 6000);
      }
    },
    stop,
  };
}

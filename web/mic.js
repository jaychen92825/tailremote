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

export function createRemoteMic({ getSession, showToast, onChange = () => {} }) {
  let stream = null;
  let ctx = null;
  let seq = 0;
  let on = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Makes sure the Mac's audio plug-in is installed and loaded; installs it
  // (after asking) when it isn't. Returns false when the microphone can't start.
  async function ensurePlugin() {
    let status = await api('/api/mic');
    if (!status.bundled) {
      showToast(t('mic.notBundled'), 6000);
      return false;
    }
    if (!status.installed || status.needsUpdate) {
      if (!window.confirm(t(status.needsUpdate ? 'mic.updateConfirm' : 'mic.installConfirm'))) return false;
      showToast(t('mic.passwordOnMac'), 15000);
      status = await api('/api/mic/install', 'POST');
    }
    // The sound service takes a moment to load the plug-in after a restart.
    for (let i = 0; i < 16 && !status.ready; i++) {
      await sleep(500);
      status = await api('/api/mic');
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
    if (!(await ensurePlugin())) return;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    ctx = new AudioContext();
    await ctx.audioWorklet.addModule('/mic-worklet.js');
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'tailremote-mic');
    // The node only runs while connected to the output; keep it silent.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
    node.port.onmessage = ({ data }) => {
      const session = getSession();
      if (!on || !session?.sendMic) return;
      session.sendMic(micFrame(seq, new Int16Array(data)));
      seq = (seq + 1) & 0xffff;
    };
    on = true;
    onChange(true);
    showToast(t('mic.on'), 5000);
  }

  function stop() {
    if (!on && !stream) return;
    on = false;
    getSession()?.sendMic?.(new Uint8Array([MIC_STOP]));
    for (const track of stream?.getTracks() || []) track.stop();
    stream = null;
    ctx?.close().catch(() => {});
    ctx = null;
    onChange(false);
  }

  return {
    get on() { return on; },
    async toggle() {
      if (on) stop();
      else {
        try {
          await start();
        } catch (err) {
          stop();
          showToast(err?.name === 'NotAllowedError' ? t('mic.denied') : (err?.message || String(err)), 6000);
        }
      }
    },
    stop,
  };
}

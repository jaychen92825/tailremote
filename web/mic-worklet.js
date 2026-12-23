// Runs in the audio thread: turns the microphone into 24 kHz mono 16-bit
// blocks of 10 ms (240 samples) and hands them to the page.
class TailRemoteMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 24000;
    this.pos = 0;
    this.prev = 0;
    this.out = new Int16Array(240);
    this.fill = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    // Linear resampling to 24 kHz.
    for (; this.pos < channel.length; this.pos += this.step) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = i === 0 ? this.prev : channel[i - 1];
      const b = channel[i];
      const v = Math.max(-1, Math.min(1, a + (b - a) * frac));
      this.out[this.fill++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.fill === this.out.length) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(240);
        this.fill = 0;
      }
    }
    this.pos -= channel.length;
    this.prev = channel[channel.length - 1];
    return true;
  }
}

registerProcessor('tailremote-mic', TailRemoteMic);

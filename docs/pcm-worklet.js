// Runs on the audio thread. Turns microphone samples into 16-bit PCM frames
// (downsampling by an integer ratio when the device runs faster than the
// target rate) and reports the peak level of each frame for the meter.
class PcmTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { ratio, frameSamples } = options.processorOptions;
    this.ratio = ratio;
    this.frame = new Int16Array(frameSamples);
    this.filled = 0;
    this.sum = 0;
    this.count = 0;
    this.peak = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.sum += channel[i];
      this.count += 1;
      if (this.count < this.ratio) continue;
      let sample = this.sum / this.ratio;
      this.sum = 0;
      this.count = 0;
      const magnitude = Math.abs(sample);
      if (magnitude > this.peak) this.peak = magnitude;
      sample = Math.max(-1, Math.min(1, sample));
      this.frame[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this.filled === this.frame.length) {
        const out = this.frame.slice(0);
        this.port.postMessage({ pcm: out.buffer, peak: this.peak }, [out.buffer]);
        this.filled = 0;
        this.peak = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);

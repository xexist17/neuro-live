import type { AudioSource, AudioSourceHandlers } from '@soniox/client';

const TARGET_RATE = 16000;
const FRAME_MS = 100;

function makeContext(sampleRate: number): AudioContext {
  try {
    return new AudioContext({ sampleRate });
  } catch {
    return new AudioContext();
  }
}

/**
 * Microphone capture as raw 16-bit PCM.
 *
 * Raw PCM rather than MediaRecorder because Safari's recorder emits fragmented
 * MP4, which needs a fresh container header after every reconnect; PCM has no
 * header, so a dropped connection resumes mid-stream. It also gives us the
 * samples for a level meter, which matters when the microphone is far from the
 * speaker.
 *
 * Open it from a tap: iOS only starts an AudioContext inside a user gesture.
 */
export class LectureMic implements AudioSource {
  readonly sampleRate: number;
  onLevel: (peak: number) => void = () => {};

  private handlers: AudioSourceHandlers | null = null;
  private paused = false;
  private closed = false;

  private constructor(
    private readonly stream: MediaStream,
    private readonly ctx: AudioContext,
    private readonly node: AudioWorkletNode,
    sampleRate: number,
  ) {
    this.sampleRate = sampleRate;
    node.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; peak: number }>) => {
      this.onLevel(event.data.peak);
      if (this.handlers && !this.paused) this.handlers.onData(event.data.pcm);
    };
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.addEventListener('mute', () => this.handlers?.onMuted?.());
      track.addEventListener('unmute', () => this.handlers?.onUnmuted?.());
      track.addEventListener('ended', () => {
        if (!this.closed) this.handlers?.onError(new Error('麥克風已中斷'));
      });
    }
  }

  static async open(): Promise<LectureMic> {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined') {
      throw new Error('這個瀏覽器不支援麥克風收音，請用 Safari 開啟（需 https）。');
    }
    // iOS only lets an AudioContext start from inside the tap that asked for
    // it, so create and resume it before the first await.
    let ctx = makeContext(TARGET_RATE);
    void ctx.resume();
    let stream: MediaStream;
    try {
      // Processing meant for phone calls (echo cancellation, noise suppression)
      // tends to cut off a distant lecturer, so ask for the untouched signal.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (err) {
      void ctx.close();
      throw err;
    }
    try {
      let input: MediaStreamAudioSourceNode;
      try {
        input = ctx.createMediaStreamSource(stream);
      } catch {
        // Some browsers refuse to connect a microphone to a context running at
        // a different rate; fall back to the device's own rate.
        void ctx.close();
        ctx = new AudioContext();
        input = ctx.createMediaStreamSource(stream);
      }
      await ctx.resume();
      await ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url).href);
      // Devices that refuse 16 kHz usually run at 48 kHz; average down by a
      // whole-number ratio, or send the native rate when that isn't possible.
      const ratio = ctx.sampleRate % TARGET_RATE === 0 ? ctx.sampleRate / TARGET_RATE : 1;
      const outRate = ctx.sampleRate / ratio;
      const node = new AudioWorkletNode(ctx, 'pcm-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        processorOptions: { ratio, frameSamples: Math.round((outRate * FRAME_MS) / 1000) },
      });
      input.connect(node);
      // Safari only runs a node that leads to the output, so route it there
      // through a muted gain. The processor writes nothing, so this is silent.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(ctx.destination);
      return new LectureMic(stream, ctx, node, outRate);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
      throw err;
    }
  }

  // AudioSource — the mic is already running, so start just attaches the sink.
  async start(handlers: AudioSourceHandlers): Promise<void> {
    this.handlers = handlers;
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers = null;
    this.node.port.onmessage = null;
    this.node.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    void this.ctx.close();
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  /** iOS suspends the context when the app is backgrounded or a call comes in. */
  async wake(): Promise<void> {
    if (!this.closed && this.ctx.state !== 'running') await this.ctx.resume();
  }
}

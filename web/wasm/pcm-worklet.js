// Converts browser input to mono 16 kHz Float32 PCM and emits bounded 100 ms blocks.
// Downsampling uses a causal windowed-sinc FIR to suppress frequencies that would
// alias above the 8 kHz Nyquist limit of the ASR input.
class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const processorOptions = options?.processorOptions || {};
    this.ratio = sampleRate / 16000;
    this.phase = 0;
    this.previous = 0;
    this.hasPrevious = false;
    this.filter = this.createLowPass(this.ratio);
    this.history = new Float32Array(this.filter.length);
    this.historyWrite = 0;
    this.blockSamples = Math.max(1600, Math.min(16000, Math.floor(Number(processorOptions.blockSamples) || 1600)));
    this.block = new Float32Array(this.blockSamples);
    this.used = 0;
    this.sequence = 0;
    this.inFlight = new Set();
    this.pending = [];
    this.maxInFlight = 4;
    this.maxPending = Math.max(4, Math.min(100, Math.floor(Number(processorOptions.maxPending) || 50)));
    this.flushRequested = false;
    this.failed = false;
    this.mediaClock = null;
    this.blockMediaStart = null;
    this.blockMediaEnd = null;
    this.port.onmessage = ({ data }) => {
      if (data?.type === "media-clock") {
        if (Number.isFinite(data.audioTime) && Number.isFinite(data.mediaTime) && Number.isFinite(data.playbackRate)) this.mediaClock = data;
        return;
      }
      if (data?.type === "ack") {
        this.inFlight.delete(data.sequence);
        this.drain();
        this.reportBacklog();
        return;
      }
      if (data?.type !== "flush") return;
      this.flushRequested = true;
      if (this.used > 0) {
        this.enqueue(this.block.slice(0, this.used), this.blockMediaStart, this.blockMediaEnd);
        this.used = 0;
        this.blockMediaStart = null;
        this.blockMediaEnd = null;
      }
      this.drain();
    };
  }
  createLowPass(ratio) {
    if (ratio <= 1) return new Float64Array([1]);
    const taps = 127;
    const cutoff = 0.45 / ratio;
    const center = (taps - 1) / 2;
    const coefficients = new Float64Array(taps);
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const offset = i - center;
      const sinc = offset === 0
        ? 2 * cutoff
        : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
      const window = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (taps - 1));
      coefficients[i] = sinc * window;
      sum += coefficients[i];
    }
    for (let i = 0; i < taps; i++) coefficients[i] /= sum;
    return coefficients;
  }
  filteredSample() {
    let value = 0;
    for (let i = 0; i < this.filter.length; i++) {
      const index = (this.historyWrite - 1 - i + this.history.length) % this.history.length;
      value += this.history[index] * this.filter[i];
    }
    return Math.max(-1, Math.min(1, value));
  }
  emit(sample, mediaTime = null) {
    if (this.used === 0) this.blockMediaStart = mediaTime;
    this.blockMediaEnd = mediaTime;
    this.block[this.used++] = sample;
    if (this.used === this.blockSamples) {
      const chunk = this.block;
      const mediaStart = this.blockMediaStart;
      const mediaEnd = this.blockMediaEnd;
      this.block = new Float32Array(this.blockSamples);
      this.used = 0;
      this.blockMediaStart = null;
      this.blockMediaEnd = null;
      this.enqueue(chunk, mediaStart, mediaEnd);
    }
  }
  enqueue(samples, mediaStart = null, mediaEnd = null) {
    if (this.failed) return;
    if (this.pending.length >= this.maxPending) {
      this.failed = true;
      this.pending.length = 0;
      this.flushRequested = true;
      this.port.postMessage({ type: "overflow" });
      this.drain();
      return;
    }
    this.pending.push({ samples, mediaStart, mediaEnd });
    this.drain();
    this.reportBacklog();
  }
  reportBacklog() {
    this.port.postMessage({ type: "backlog", queued: this.pending.length + this.inFlight.size });
  }
  drain() {
    while (this.pending.length && this.inFlight.size < this.maxInFlight) {
      const item = this.pending.shift();
      const samples = item.samples;
      const sequence = this.sequence++;
      this.inFlight.add(sequence);
      this.port.postMessage({ type: "pcm", samples, sequence, mediaStart: item.mediaStart, mediaEnd: item.mediaEnd }, [samples.buffer]);
    }
    if (this.flushRequested && !this.pending.length && !this.inFlight.size) {
      this.flushRequested = false;
      this.port.postMessage({ type: "flushed" });
    }
  }
  process(inputs) {
    if (this.failed) return true;
    const channels = inputs[0];
    if (!channels || !channels.length || !channels[0].length) return true;
    const length = channels[0].length;
    const frameBase = typeof currentFrame === "number" ? currentFrame : 0;
    for (let i = 0; i < length; i++) {
      const mediaTime = this.mediaClock
        ? this.mediaClock.mediaTime + (((frameBase + i) / sampleRate) - this.mediaClock.audioTime) * this.mediaClock.playbackRate
        : null;
      let mono = 0;
      for (let c = 0; c < channels.length; c++) mono += channels[c][i] || 0;
      mono /= channels.length;
      if (this.ratio >= 1) {
        this.history[this.historyWrite] = mono;
        this.historyWrite = (this.historyWrite + 1) % this.history.length;
        this.phase += 1;
        while (this.phase >= this.ratio) {
          this.emit(this.filteredSample(), mediaTime);
          this.phase -= this.ratio;
        }
      } else {
        if (!this.hasPrevious) {
          this.previous = mono;
          this.hasPrevious = true;
          continue;
        }
        while (this.phase < 1) {
          const sample = this.previous + (mono - this.previous) * this.phase;
          this.emit(Math.max(-1, Math.min(1, sample)), mediaTime);
          this.phase += this.ratio;
        }
        this.phase -= 1;
        this.previous = mono;
      }
    }
    return true;
  }
}
registerProcessor("pcm-16k-processor", Pcm16kProcessor);

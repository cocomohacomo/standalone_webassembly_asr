// Converts browser input to mono 16 kHz Float32 PCM and emits bounded 100 ms blocks.
class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.phase = 0;
    this.previous = 0;
    this.hasPrevious = false;
    this.block = new Float32Array(1600);
    this.used = 0;
    this.sequence = 0;
    this.inFlight = new Set();
    this.pending = [];
    this.maxInFlight = 4;
    this.maxPending = 50;
    this.flushRequested = false;
    this.failed = false;
    this.port.onmessage = ({ data }) => {
      if (data?.type === "ack") {
        this.inFlight.delete(data.sequence);
        this.drain();
        return;
      }
      if (data?.type !== "flush") return;
      this.flushRequested = true;
      if (this.used > 0) {
        this.enqueue(this.block.slice(0, this.used));
        this.used = 0;
      }
      this.drain();
    };
  }
  enqueue(samples) {
    if (this.failed) return;
    if (this.pending.length >= this.maxPending) {
      this.failed = true;
      this.pending.length = 0;
      // Stop accepting new audio, but let already-transferred blocks ACK.
      // The pending flush completes once those in-flight blocks are released.
      this.flushRequested = true;
      this.port.postMessage({ type: "overflow" });
      this.drain();
      return;
    }
    this.pending.push(samples);
    this.drain();
  }
  drain() {
    while (this.pending.length && this.inFlight.size < this.maxInFlight) {
      const samples = this.pending.shift();
      const sequence = this.sequence++;
      this.inFlight.add(sequence);
      this.port.postMessage({ type: "pcm", samples, sequence }, [samples.buffer]);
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
    for (let i = 0; i < length; i++) {
      let mono = 0;
      for (let c = 0; c < channels.length; c++) mono += channels[c][i] || 0;
      mono /= channels.length;
      if (!this.hasPrevious) {
        this.previous = mono;
        this.hasPrevious = true;
        continue;
      }
      while (this.phase < 1) {
        const sample = this.previous + (mono - this.previous) * this.phase;
        this.block[this.used++] = Math.max(-1, Math.min(1, sample));
        if (this.used === this.block.length) {
          const chunk = this.block;
          this.block = new Float32Array(1600);
          this.used = 0;
          this.enqueue(chunk);
        }
        this.phase += this.ratio;
      }
      this.phase -= 1;
      this.previous = mono;
    }
    return true;
  }
}
registerProcessor("pcm-16k-processor", Pcm16kProcessor);

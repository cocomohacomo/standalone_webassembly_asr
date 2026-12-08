(function(root) {
  "use strict";

  function createStreamingMonoResampler(sampleRate, channels) {
    const rate = Number(sampleRate);
    const channelCount = Number(channels);
    if (!Number.isFinite(rate) || rate < 1000 || rate > 768000) throw new RangeError("sampleRate must be 1000..768000");
    if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 64) throw new RangeError("channels must be 1..64");
    const step = rate / 16000;
    let sourceFrames = 0;
    let nextSourcePosition = 0;
    let previousMono = null;
    let finished = false;

    function push(interleaved, frameCount) {
      if (finished) throw new Error("resampler is already finished");
      const frames = Number(frameCount);
      if (!Number.isInteger(frames) || frames < 0 || interleaved.length < frames * channelCount) {
        throw new RangeError("invalid interleaved PCM block");
      }
      if (!frames) return new Float32Array(0);

      const mono = new Float32Array(frames);
      for (let frame = 0; frame < frames; frame++) {
        const base = frame * channelCount;
        let sum = 0;
        for (let channel = 0; channel < channelCount; channel++) sum += interleaved[base + channel];
        mono[frame] = sum / channelCount;
      }

      let input;
      let baseFrame;
      if (previousMono !== null) {
        input = new Float32Array(frames + 1);
        input[0] = previousMono;
        input.set(mono, 1);
        baseFrame = sourceFrames - 1;
      } else {
        input = mono;
        baseFrame = 0;
      }
      sourceFrames += frames;

      const capacity = Math.max(2, Math.ceil(frames * 16000 / rate) + 2);
      const output = new Float32Array(capacity);
      let written = 0;
      while (nextSourcePosition < sourceFrames - 1) {
        const localPosition = nextSourcePosition - baseFrame;
        const left = Math.floor(localPosition);
        if (left < 0 || left + 1 >= input.length) break;
        const fraction = localPosition - left;
        output[written++] = input[left] + (input[left + 1] - input[left]) * fraction;
        nextSourcePosition += step;
      }
      previousMono = mono[mono.length - 1];
      return output.subarray(0, written);
    }

    function finish() {
      if (finished) return new Float32Array(0);
      finished = true;
      if (previousMono !== null && Math.abs(nextSourcePosition - (sourceFrames - 1)) <= 1e-7) {
        nextSourcePosition += step;
        return new Float32Array([previousMono]);
      }
      return new Float32Array(0);
    }

    return Object.freeze({ push, finish, get inputFrames() { return sourceFrames; } });
  }

  const api = Object.freeze({ createStreamingMonoResampler });
  root.VnnAudioResampler = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);

(function(root) {
  "use strict";

  function createStreamingMonoResampler(sampleRate, channels) {
    const rate = Number(sampleRate), channelCount = Number(channels);
    if (!Number.isFinite(rate) || rate < 1000 || rate > 768000) throw new RangeError("sampleRate must be 1000..768000");
    if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 64) throw new RangeError("channels must be 1..64");

    const ratio = rate / 16000;
    const filter = (() => {
      if (ratio <= 1) return new Float64Array([1]);
      const taps = 127, cutoff = 0.45 / ratio, center = (taps - 1) / 2;
      const coefficients = new Float64Array(taps);
      let sum = 0;
      for (let i = 0; i < taps; i++) {
        const offset = i - center;
        const sinc = offset === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
        const window = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (taps - 1));
        coefficients[i] = sinc * window;
        sum += coefficients[i];
      }
      for (let i = 0; i < taps; i++) coefficients[i] /= sum;
      return coefficients;
    })();

    const history = new Float32Array(filter.length);
    let historyWrite = 0, phase = 0, previous = 0, hasPrevious = false, finished = false, inputFrames = 0;

    function filteredSample() {
      let value = 0;
      for (let i = 0; i < filter.length; i++) {
        const index = (historyWrite - 1 - i + history.length) % history.length;
        value += history[index] * filter[i];
      }
      return Math.max(-1, Math.min(1, value));
    }

    function push(interleaved, frameCount) {
      if (finished) throw new Error("resampler is already finished");
      const frames = Number(frameCount);
      if (!Number.isInteger(frames) || frames < 0 || interleaved.length < frames * channelCount) {
        throw new RangeError("invalid interleaved PCM block");
      }
      const capacity = Math.max(2, Math.ceil(frames / Math.min(1, ratio)) + 2);
      const output = new Float32Array(capacity);
      let written = 0;
      for (let frame = 0; frame < frames; frame++) {
        const base = frame * channelCount;
        let mono = 0;
        for (let channel = 0; channel < channelCount; channel++) mono += interleaved[base + channel];
        mono /= channelCount;

        if (ratio >= 1) {
          history[historyWrite] = mono;
          historyWrite = (historyWrite + 1) % history.length;
          phase += 1;
          while (phase >= ratio) {
            output[written++] = filteredSample();
            phase -= ratio;
          }
        } else {
          if (!hasPrevious) {
            previous = mono;
            hasPrevious = true;
            continue;
          }
          while (phase < 1) {
            output[written++] = Math.max(-1, Math.min(1, previous + (mono - previous) * phase));
            phase += ratio;
          }
          phase -= 1;
          previous = mono;
        }
      }
      inputFrames += frames;
      return output.subarray(0, written);
    }

    function finish() {
      if (finished) return new Float32Array(0);
      finished = true;
      return new Float32Array(0);
    }

    return Object.freeze({ push, finish, get inputFrames() { return inputFrames; } });
  }

  const api = Object.freeze({ createStreamingMonoResampler });
  root.VnnAudioResampler = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);

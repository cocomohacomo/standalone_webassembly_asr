const assert = require("node:assert/strict");
const { createStreamingMonoResampler } = require("../web/audio/audio-resampler.js");

function collect(resampler, input, channels, blockFrames) {
  const output = [];
  const totalFrames = input.length / channels;
  for (let offset = 0; offset < totalFrames; offset += blockFrames) {
    const count = Math.min(blockFrames, totalFrames - offset);
    const block = input.subarray(offset * channels, (offset + count) * channels);
    output.push(...resampler.push(block, count));
  }
  output.push(...resampler.finish());
  return Float32Array.from(output);
}

const sampleRate = 48000;
const mono = new Float32Array(sampleRate);
for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / sampleRate);
const singleBlock = collect(createStreamingMonoResampler(sampleRate, 1), mono, 1, mono.length);
const streamed = collect(createStreamingMonoResampler(sampleRate, 1), mono, 1, 4096);
assert.equal(singleBlock.length, 16000, "48 kHz mono, one second must produce 16,000 samples");
assert.equal(streamed.length, 16000, "streamed 48 kHz input must preserve exact output length");
let square = 0;
for (const value of streamed) square += value * value;
const rms = Math.sqrt(square / streamed.length);
assert.ok(rms > 0.34 && rms < 0.36, "1 kHz passband amplitude should be retained");
for (let i = 0; i < streamed.length; i++) {
  assert.ok(Math.abs(streamed[i] - singleBlock[i]) < 1e-6, "chunk boundaries must not alter resampling");
}

const stereo = new Float32Array(8192 * 2);
for (let i = 0; i < 8192; i++) { stereo[i * 2] = 0.25; stereo[i * 2 + 1] = -0.25; }
const cancelled = collect(createStreamingMonoResampler(16000, 2), stereo, 2, 997);
assert.equal(cancelled.length, 8192);
assert.ok(cancelled.every(value => Math.abs(value) < 1e-7), "stereo downmix must average channels");

const nativeRate = collect(createStreamingMonoResampler(16000, 1), new Float32Array(16001).fill(0.125), 1, 2048);
assert.equal(nativeRate.length, 16001, "16 kHz input must remain sample-aligned");
assert.ok(nativeRate.every(value => Math.abs(value - 0.125) < 1e-7));

const lowRateInput = new Float32Array(1000).fill(0.2);
const upsampled = collect(createStreamingMonoResampler(8000, 1), lowRateInput, 1, 127);
assert.equal(upsampled.length, 1998, "8 kHz input should upsample consistently across source intervals");
const highTone = new Float32Array(48000);
for (let i = 0; i < highTone.length; i++) highTone[i] = 0.5 * Math.sin(2 * Math.PI * 10000 * i / 48000);
const antiAliased = collect(createStreamingMonoResampler(48000, 1), highTone, 1, 2048);
let aliasSquare = 0;
for (const value of antiAliased) aliasSquare += value * value;
assert.ok(Math.sqrt(aliasSquare / antiAliased.length) < 0.01, "10 kHz energy must be rejected before 16 kHz downsampling");
console.log("AUDIO_READER_RESAMPLER_SUCCESS");

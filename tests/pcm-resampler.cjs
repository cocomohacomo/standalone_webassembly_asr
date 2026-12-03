const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function createProcessor(rate) {
  let Processor;
  const messages = [];
  class FakeAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage(message) { messages.push(message); }
      };
    }
  }
  vm.runInNewContext(fs.readFileSync("web/wasm/pcm-worklet.js", "utf8"), {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    sampleRate: rate,
    registerProcessor(name, ctor) { assert.equal(name, "pcm-16k-processor"); Processor = ctor; },
    Float32Array, Float64Array, Math
  });
  const processor = new Processor();
  const output = [];
  const send = () => {
    for (const message of messages.splice(0)) {
      if (message.type === "pcm") {
        output.push(...message.samples);
        processor.port.onmessage({ data: { type: "ack", sequence: message.sequence } });
      }
    }
  };
  return { processor, output, send, messages };
}

function render(rate, frequency, seconds = 1) {
  const { processor, output, send } = createProcessor(rate);
  const count = Math.floor(rate * seconds);
  const blockSize = 128;
  for (let offset = 0; offset < count; offset += blockSize) {
    const length = Math.min(blockSize, count - offset);
    const input = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      input[i] = 0.8 * Math.sin(2 * Math.PI * frequency * (offset + i) / rate);
    }
    processor.process([ [input] ]);
    send();
  }
  processor.port.onmessage({ data: { type: "flush" } });
  send();
  return output;
}

for (const rate of [44100, 48000]) {
  const passband = render(rate, 1000);
  const nearNyquist = render(rate, 8100);
  const stopband = render(rate, 10000);
  assert.ok(Math.abs(passband.length - 16000) <= 1, rate + " Hz output sample count " + passband.length);
  const rms = values => Math.sqrt(values.slice(500, -500).reduce((sum, value) => sum + value * value, 0) / (values.length - 1000));
  assert.ok(rms(passband) > 0.45, rate + " Hz passband RMS " + rms(passband));
  assert.ok(rms(nearNyquist) < 0.005, rate + " Hz near-Nyquist alias RMS " + rms(nearNyquist));
  assert.ok(rms(stopband) < 0.005, rate + " Hz stopband alias RMS " + rms(stopband));
}
console.log("PCM_RESAMPLER_TEST_SUCCESS rates=44100,48000 passband=1kHz stopband=10kHz");

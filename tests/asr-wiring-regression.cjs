const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const app = fs.readFileSync("app.js", "utf8");
const worker = fs.readFileSync("web/wasm/asr-worker.js", "utf8");
const exportsCpp = fs.readFileSync("src/wasm_exports.cpp", "utf8");
const serviceWorker = fs.readFileSync("sw.js", "utf8");

// Speaker labels must update both rendered text offsets and the logical cursor.
assert.match(app, /function applySpeakerLabelToTranscript\(data\)[\s\S]*?transcriptLogicalLength\s*\+=\s*delta/);
assert.match(app, /if\(data\.type==="speaker-labeled"\)\{applySpeakerLabelToTranscript\(data\)/);
assert.match(app, /if\(event\.type===9\)\{applySpeakerLabelToTranscript\(event\)/);

// Explicit speaker assignment must return the identity and media interval to the UI.
assert.match(worker, /type:"speaker-labeled",count:rc,t0:Number\(data\.t0\),t1:Number\(data\.t1\),speaker:String\(data\.id\|\|""\),speakerName:String\(data\.name\|\|""\)/);

// Rename and delete both persist the updated voiceprint database before reporting success.
const renameCase = worker.slice(worker.indexOf('case "speaker-rename"'), worker.indexOf('case "speaker-delete"'));
const deleteCase = worker.slice(worker.indexOf('case "speaker-delete"'), worker.indexOf('case "speaker-label"'));
assert.match(renameCase, /await persistVoiceprints\(\)/);
assert.match(deleteCase, /await persistVoiceprints\(\)/);

// WASM wrappers normalize error state rather than exposing stale/empty errors.
assert.match(exportsCpp, /int EngineResult\(int rc,const char\* fallback\)/);
for (const name of ["rename_speaker", "voiceprint_delete", "label_speaker", "merge_speakers", "relabel", "voiceprint_save"]) {
  assert.match(exportsCpp, new RegExp("EngineResult\\([^;]*" + name));
}

// Service worker cache writes are awaited in both network-first and cache-first paths.
assert.equal((serviceWorker.match(/await cache\.put\(/g) || []).length, 2);
assert.match(serviceWorker, /fetch\(request, \{ cache: "no-cache" \}\)/);

// Video playback must slow down before the bounded PCM queue overflows,
// then recover to normal speed after the ASR worker drains the backlog.
const worklet = fs.readFileSync("web/wasm/pcm-worklet.js", "utf8");
assert.match(worklet, /reportBacklog\(\)[\s\S]*?type: "backlog", queued: this\.pending\.length \+ this\.inFlight\.size/);
assert.match(worklet, /this\.reportBacklog\(\)/);
assert.match(app, /function updateVideoPlaybackRate\(mediaElement,queued\)/);
assert.match(app, /data\.type==="backlog"\)\{updateVideoPlaybackRate/);
for (const rate of ["0.25", "0.35", "0.5", "0.7", "0.85"]) assert.ok(app.includes("target="+rate), "missing adaptive rate "+rate);
assert.match(app, /mediaElement\.preservesPitch=true/);
assert.match(app, /video\.playbackRate=1/);

// Exercise the queue telemetry and playback-rate controller, not just their source shape.
function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, "missing function " + signature);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error("unterminated function " + signature);
}
const video = { playbackRate: 1, preservesPitch: false };
const rateFunction = extractFunction(app, "function updateVideoPlaybackRate(");
const rateContext = {
  videoFile: { name: "fixture.mp4" },
  $: () => video,
  status: () => {},
  console
};
const updateRate = vm.runInNewContext(rateFunction + "; updateVideoPlaybackRate", rateContext);
updateRate(video, 32);
assert.equal(video.playbackRate, 0.25, "large backlog should slow video before overflow");
assert.equal(video.preservesPitch, true, "video slowdown must preserve pitch");
updateRate(video, 0);
assert.equal(video.playbackRate, 1, "video should recover to normal speed when backlog drains");

let Processor;
const workletContext = {
  AudioWorkletProcessor: class {
    constructor() {
      this.port = { messages: [], postMessage(message) { this.messages.push(message); }, onmessage: null };
    }
  },
  registerProcessor: (_name, processor) => { Processor = processor; },
  sampleRate: 48000,
  Float32Array,
  Float64Array,
  Math
};
vm.runInNewContext(worklet, workletContext);
const processor = new Processor();
processor.process([[new Float32Array(48000)]]);
let backlog = processor.port.messages.filter(message => message.type === "backlog").at(-1);
assert.equal(backlog.queued, 10, "one second of 48 kHz PCM should produce ten 100 ms blocks");
processor.port.onmessage({ data: { type: "ack", sequence: 0 } });
backlog = processor.port.messages.filter(message => message.type === "backlog").at(-1);
assert.equal(backlog.queued, 9, "worker acknowledgements should reduce reported backlog");

console.log("ASR_WIRING_REGRESSION_SUCCESS");

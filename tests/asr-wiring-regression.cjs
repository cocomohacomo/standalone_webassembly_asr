const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const app = fs.readFileSync("app.js", "utf8");
const worker = fs.readFileSync("web/wasm/asr-worker.js", "utf8");
const libraryBenchmark = fs.readFileSync("tests/wasm-library-benchmark.cjs", "utf8");
require("../web/audio/file-pipeline.js");
const { PcmAckTransport, FileJob, MediaTimeline } = globalThis.VnnFilePipeline;
const exportsCpp = fs.readFileSync("src/wasm_exports.cpp", "utf8");
const serviceWorker = fs.readFileSync("sw.js", "utf8");
const wasmBuild = fs.readFileSync("scripts/build-wasm.sh", "utf8");
const splitModelBuild = fs.readFileSync("scripts/build-campplus-split.sh", "utf8");
const sherpaWasmBuild = fs.readFileSync("scripts/build-sherpa-onnx-wasm.sh", "utf8");
const wasmCmake = fs.readFileSync("wasm/CMakeLists.txt", "utf8");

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

// WASM hot path must use the same segment-level finalization unit as the optimized library path.
assert.match(wasmCmake, /_wasm_asr_audio_reader_open/);
assert.match(wasmCmake, /_wasm_asr_audio_reader_read/);
assert.match(exportsCpp, /wasm_asr_audio_reader_open/);
assert.match(exportsCpp, /asr_audio_reader_open/);
assert.match(exportsCpp, /asr_audio_reader_read/);
assert.match(exportsCpp, /e->lost_head_sec/);
assert.match(exportsCpp, /lostHeadSec/);
assert.match(app, /metrics\.lostHeadSec/);
assert.match(worker, /importScripts\("\.\.\/audio\/audio-resampler\.js"\)/);
assert.match(worker, /VnnAudioResampler\.createStreamingMonoResampler/);
assert.match(worker, /asr_wall_sec/);
assert.match(worker, /diarization_wall_sec/);
assert.match(worker, /punctuation_wall_sec/);

assert.match(worker, /runLibraryAudioFile/);
assert.match(worker, /audio-file-progress/);
assert.match(worker, /audio-file-cancel/);
assert.match(app, /transcribeAudioBlobWithLibrary/);
assert.match(app, /audio-file-enrollment/);
assert.match(worker, /asr_unit=segment/);
assert.match(wasmCmake, /SHERPA_EMBED_ASR_WITH_TRUNK ON/);
assert.match(worker, /diarization_embed_backend=trunk/);
assert.match(worker, /diarization_embed_trunk_share=1/);
assert.match(worker, /diarization_asr_parallel=1/);
assert.match(worker, /turn_commit_interval_sec=0\.5/);
assert.match(worker, /parallel_workers=1/); // Browser WASM runtime is explicitly single-threaded.
assert.match(libraryBenchmark, /turn_commit_interval_sec=0\.5/);
assert.match(libraryBenchmark, /parallel_workers=1/); // WASM adapter cannot use native Phase 24 pw=3.
assert.match(libraryBenchmark, /soft_cap=12/);
assert.match(libraryBenchmark, /change_threshold=0\.45/);
assert.match(libraryBenchmark, /relabel_absorb_share=0\.12/);
assert.match(libraryBenchmark, /emit_partials=0/);
assert.match(libraryBenchmark, /phase24-official-wasm-adapted/);
assert.ok(app.includes("campplus_split/campplus_trunk.onnx"));
assert.ok(app.includes("campplus_split/campplus_head.onnx"));
assert.ok(app.includes('path:"campplus_split/campplus_trunk.onnx",optional:true'));
assert.ok(worker.includes("item.optional === true"));
assert.ok(worker.includes("embedding,trunk,head"));
assert.ok(exportsCpp.includes('opt.embed_backend="trunk"'));
assert.ok(exportsCpp.includes("opt.embed_trunk_share=true"));
assert.match(exportsCpp, /all_models_loaded=g_speaker_batch->LoadModels/);
assert.match(exportsCpp, /if \(!g_speaker_batch->EmbeddingLoaded\(\)\)/);
assert.match(splitModelBuild, /EXPECTED_SHA256="f682b514c05d947ee3fa91cd6ec6c5c7543479a128373fa29b1faedccd21fd11"/);
assert.match(splitModelBuild, /--check/);
assert.match(splitModelBuild, /sha256sum -c SHA256SUMS/);

assert.match(worker, /vnn-asr-model-cache-v2/);
assert.match(exportsCpp, /parallel_workers=1/);
assert.doesNotMatch(exportsCpp, /WASM_ASR_ENABLE_PTHREADS|parallel_workers=3/);
assert.doesNotMatch(wasmCmake, /WASM_ASR_ENABLE_PTHREADS|-pthread|PTHREAD_POOL_SIZE/);
assert.doesNotMatch(wasmBuild, /WASM_ASR_ENABLE_PTHREADS/);
assert.doesNotMatch(sherpaWasmBuild, /WASM_ASR_ENABLE_PTHREADS|THREAD_FLAGS|-pthread|PROFILE_SUFFIX/);
assert.match(wasmCmake, /Skip host distribution packaging for the WASM-only static adapter/);

// SIMD128 must be enabled consistently for sherpa-onnx, the engine core and final module.
assert.match(wasmBuild, /CMAKE_CXX_FLAGS_RELEASE=.*-msimd128/);
assert.match(sherpaWasmBuild, /CMAKE_CXX_FLAGS_RELEASE=.*-msimd128/);
assert.match(wasmCmake, /target_compile_options\(sherpa_embed_asr_wasm PRIVATE -O3 -msimd128/);
assert.match(wasmCmake, /"-msimd128"/);

// Flush exports native stage timing so ASR and diarization costs are not conflated with browser transport.
const filePipeline = fs.readFileSync("web/audio/file-pipeline.js", "utf8");
assert.ok(exportsCpp.includes("wasm_asr_stats_json(void)") && exportsCpp.includes("asr_engine_stats_json"));
assert.ok(wasmCmake.includes("_wasm_asr_stats_json"));
assert.ok(worker.includes('type: "engine-stats", stats: jsonFrom(runtime._wasm_asr_stats_json())'));
assert.ok(app.includes('data.type==="engine-stats"') && app.includes("metrics.engineStats"));
assert.ok(filePipeline.includes("engineStats:null"));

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
assert.match(app, /function seekMediaToStart\(media\)/);
assert.match(app, /await seekMediaToStart\(video\)/, "video playback must wait for a completed seek to the source start");
assert.match(app, /previewDuration\*16000\*4\*8/, "decoded audio memory guard must budget up to eight channels");
assert.match(app, /const completedMediaElement=activePcmMediaElement[\s\S]*?activePcmMediaElement=null/, "media cleanup must preserve the element before clearing the active reference");
assert.match(app, /function updateFilePlaybackRate\(mediaElement,queued\)/);
assert.match(app, /data\.type==="backlog"\)\{activeFileJob\?\.observeQueue\(Number\(data\.queued\)\|\|0\);updateFilePlaybackRate/);
for (const rate of ["0.75", "1", "1.5", "2", "2.5", "3", "3.5", "4"]) assert.ok(app.includes("target="+rate), "missing adaptive rate "+rate);
assert.match(app, /mediaElement\.preservesPitch=true/);
assert.match(app, /blockSamples:options\.blockSamples\|\|1600/);
assert.match(app, /blockSamples:16000,maxPending:50/);
assert.match(app, /async function sendOfflinePcm\(samples\)/);
assert.match(app, /offlinePcmTransport\.failAll\(error\)/, "worker failures must reject all pending PCM acknowledgements");
assert.match(app, /await activeFileJob\.cancelAndWait\(\)/, "clear must wait for file transcription cancellation");
assert.match(app, /job\.defer\(async\(\)=>/, "file jobs must own resource teardown");
assert.match(app, /async function decodeAudioBlobAt16k\(blob,\{signal\}=\{\}\)/);
assert.ok(app.includes("awaitWithAbort(decoder.decodeAudioData(encoded),signal)"), "whole-file decode must be abort-aware");
assert.ok(app.includes("job.complete()"), "successful file jobs must reach completed state");
assert.ok(app.includes("job?.fail(error)"), "failed file jobs must reach failed state");
assert.match(app, /await transcribeDecodedAudioBuffer\(decodedAudio\)/);
assert.match(app, /offlinePcmTransport\.ack\(data\.sequence\)/);
assert.match(app, /filePcmTimeline\.append\(\{pcmStart,pcmEnd:pcmStart\+duration,mediaStart,mediaEnd\}\)/);
assert.match(app, /type:"media-clock",audioTime:audioContext\.currentTime/);
assert.match(app, /Number\.isFinite\(data\.mediaStart\)/);
assert.match(worklet, /this\.mediaClock\.mediaTime/);
assert.match(app, /event\.t0=mapFilePcmTime\(event\.t0\)/);
assert.match(app, /event\.t1=mapFilePcmTime\(event\.t1\)/);
assert.ok(app.indexOf("enrollmentChunks.push(block.subarray") < app.indexOf("offlinePcmTransport.send(worker,block"), "offline enrollment must copy PCM before transfer detaches its buffer");
assert.match(worker, /AUDIO_SCRATCH_SAMPLES = 16000/);
assert.match(worklet, /processorOptions\.blockSamples/);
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
const video = { playbackRate: 4, preservesPitch: true, _vnnFileTranscription: true };
const rateFunction = extractFunction(app, "function updateFilePlaybackRate(");
const rateContext = {
  videoFile: { name: "fixture.mp4" },
  $: () => video,
  status: () => {},
  console
};
const updateRate = vm.runInNewContext(rateFunction + "; updateFilePlaybackRate", rateContext);
const mapFunction = extractFunction(app, "function mapFilePcmTime(");
const timelineForMap = new MediaTimeline();
timelineForMap.append({ pcmStart: 0, pcmEnd: 1, mediaStart: 2, mediaEnd: 6 });
const mapTime = vm.runInNewContext(mapFunction + "; mapFilePcmTime", {
  filePcmTimelineActive: true,
  filePcmTimeline: timelineForMap
});
assert.equal(mapTime(0.5), 4, "accelerated playback timestamps must map back to original media time");

updateRate(video, 44);
assert.equal(video.playbackRate, 0.75, "large backlog should slow file media before overflow");
assert.equal(video.preservesPitch, true, "accelerated file playback must preserve speech pitch");
updateRate(video, 0);
assert.equal(video.playbackRate, 4, "file media should recover to library-target speed when backlog drains");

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
  Math,
  currentFrame: 0
};
vm.runInNewContext(worklet, workletContext);
const processor = new Processor();
processor.process([[new Float32Array(48000)]]);
let backlog = processor.port.messages.filter(message => message.type === "backlog").at(-1);
assert.equal(backlog.queued, 10, "default live mode should produce ten 100 ms blocks");
processor.port.onmessage({ data: { type: "ack", sequence: 0 } });
backlog = processor.port.messages.filter(message => message.type === "backlog").at(-1);
assert.equal(backlog.queued, 9, "worker acknowledgements should reduce reported backlog");
const fileProcessor = new Processor({ processorOptions: { blockSamples: 16000, maxPending: 50 } });
fileProcessor.process([[new Float32Array(48000)]]);
const fileBlocks = fileProcessor.port.messages.filter(message => message.type === "pcm");
assert.equal(fileBlocks.length, 1, "file mode should emit one 1-second block instead of ten 100 ms messages");
assert.equal(fileBlocks[0].samples.length, 16000, "file mode block should match the enlarged WASM scratch buffer");
fileProcessor.port.onmessage({ data: { type: "media-clock", audioTime: 0, mediaTime: 5, playbackRate: 4 } });
const timedProcessor = new Processor({ processorOptions: { blockSamples: 16000, maxPending: 50 } });
timedProcessor.port.onmessage({ data: { type: "media-clock", audioTime: 0, mediaTime: 5, playbackRate: 4 } });
timedProcessor.process([[new Float32Array(48000)]]);
const timedBlock = timedProcessor.port.messages.find(message => message.type === "pcm");
assert.ok(Math.abs(timedBlock.mediaStart - 5) < 0.001, "worklet should stamp the original media start time");
assert.ok(Math.abs(timedBlock.mediaEnd - 9) < 0.001, "worklet should stamp media time using the active playback rate");

(async () => {
  const transport = new PcmAckTransport({ timeoutMs: 100, firstSequence: 77 });
  const posted = [], fakeWorker = { postMessage(message) { posted.push(message); } };
  const first = transport.send(fakeWorker, new Float32Array(16000));
  assert.equal(transport.pendingCount, 1);
  assert.equal(transport.ack(posted[0].sequence), true);
  await first;
  assert.equal(transport.ack(posted[0].sequence), false, "duplicate ACKs must be ignored");
  const orderedA = transport.send(fakeWorker, new Float32Array(16000));
  const orderedB = transport.send(fakeWorker, new Float32Array(16000));
  assert.equal(transport.pendingCount, 2);
  assert.equal(transport.ack(posted[2].sequence), true, "later ACK may arrive first");
  assert.equal(transport.pendingCount, 1);
  assert.equal(transport.ack(posted[1].sequence), true, "earlier ACK should still resolve independently");
  await Promise.all([orderedA, orderedB]);
  assert.equal(transport.pendingCount, 0);
  const second = transport.send(fakeWorker, new Float32Array(16000));
  transport.failAll(new Error("simulated worker crash"));
  await assert.rejects(second, /simulated worker crash/);
  assert.equal(transport.pendingCount, 0);
  const timeoutTransport = new PcmAckTransport({ timeoutMs: 10 });
  await assert.rejects(timeoutTransport.send(fakeWorker, new Float32Array(16000)), /acknowledgement timed out/);
  assert.equal(timeoutTransport.pendingCount, 0);
  const brokenWorker = { postMessage() { throw new Error("postMessage failed"); } };
  await assert.rejects(transport.send(brokenWorker, new Float32Array(16000)), /postMessage failed/);
  assert.equal(transport.pendingCount, 0);
  const abortController = new AbortController();
  const third = transport.send(fakeWorker, new Float32Array(16000), { signal: abortController.signal });
  abortController.abort();
  await assert.rejects(third, error => error.name === "AbortError");
  assert.equal(transport.pendingCount, 0);
const job = new FileJob(); job.startProcessing(); job.setMediaDuration(10); job.setMemoryEstimate(4096); job.recordPcmAckWait(3); job.recordAsr(2); job.observeQueue(7); job.markPcmSubmitted(); assert.equal(job.submittedPcm, 1); assert.equal(job.state, "streaming"); job.beginFlush(); assert.equal(job.state, "flushing"); job.complete(); assert.equal(job.state, "completed");
const cancelledJob = new FileJob(); cancelledJob.cancel(); assert.equal(cancelledJob.state, "cancelled"); assert.throws(() => cancelledJob.assertActive(), error => error.name === "AbortError"); await cancelledJob.finish({ deferDone: true }); let cancelWaitResolved = false; const cancellationWait = cancelledJob.cancelAndWait().then(() => { cancelWaitResolved = true; }); await Promise.resolve(); assert.equal(cancelWaitResolved, false, "cancelAndWait must remain pending until UI rollback is finalized"); cancelledJob.finalize(); await cancellationWait; assert.equal(cancelWaitResolved, true);
  let cleanupOrder = [];
  job.defer(() => cleanupOrder.push("first"));
  job.defer(async () => cleanupOrder.push("second"));
  await job.finish(); await job.done;
  assert.deepEqual(cleanupOrder, ["second", "first"], "file resources should be released in reverse acquisition order");
  assert.equal(globalThis.__lastFileMetrics.state, "completed");
  assert.equal(globalThis.__lastFileMetrics.mediaDurationSeconds, 10);
  assert.equal(globalThis.__lastFileMetrics.submittedPcm, 1);
  assert.equal(globalThis.__lastFileMetrics.maxQueue, 7);
  assert.ok(globalThis.__lastFileMetrics.rtf >= 0);
  const failedJob = new FileJob(); failedJob.fail(new Error("fixture failure")); assert.equal(failedJob.state, "failed"); assert.throws(() => failedJob.assertActive(), /fixture failure/); await failedJob.finish();
  const timeline = new MediaTimeline();
  for (let i = 0; i < 10000; i++) timeline.append({ pcmStart: i, pcmEnd: i + 1, mediaStart: i * 2, mediaEnd: (i + 1) * 2 });
  assert.equal(timeline.map(4321.5), 8643);
  assert.equal(timeline.map(-1), 0);
  assert.equal(timeline.map(10001), 20000);
  console.log("FILE_PIPELINE_ARCHITECTURE_REGRESSION_SUCCESS");
  console.log("ASR_WIRING_REGRESSION_SUCCESS");
})().catch(error => { console.error(error); process.exitCode = 1; });

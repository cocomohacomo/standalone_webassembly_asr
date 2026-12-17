#!/usr/bin/env node
"use strict";

// Direct C-API benchmark: Phase 24 diarization profile with an explicit
// ONNX Runtime intra-op thread count. Bypasses the PWA Worker, AudioReader,
// JS resampler, MEMFS input-file path, and UI/event bridge.
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..");
const buildDir = path.resolve(root, process.env.ASR_BENCH_BUILD_DIR || "build-wasm");
const threadCount = Number(process.env.ASR_BENCH_THREADS || 1);
const modelDir = path.join(root, ".cache", "ja-model", "sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01");
const fixture = process.argv[2];
const outputPath = process.argv[3] || null;
const iterations = Number(process.env.ASR_BENCH_ITERATIONS || 3);
const chunkSamples = 8192; // Match the 8,192-frame AudioReader block on the fixed 16 kHz mono path.
const engineOptions = [
  "asr_unit=segment",
  "diarization_embed_backend=trunk",
  "diarization_trunk_model=/models/campplus_split/campplus_trunk.onnx",
  "diarization_head_model=/models/campplus_split/campplus_head.onnx",
  "diarization_embed_trunk_share=1",
  "diarization_asr_parallel=1",
  "turn_commit_interval_sec=0.5",
  "soft_cap=12",
  "change_threshold=0.45",
  "relabel_absorb_share=0.12",
  "emit_partials=0",
  // The current WASM build is single-threaded; keep the baseline explicit.
  "parallel_workers=1",
  "embedding_model=/models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",
  "voiceprint_store=/data/voiceprints.oed"
].join(";");

function loadPcm16Mono16k(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Benchmark fixture must be RIFF/WAVE");
  }
  let offset = 12, format = 0, channels = 0, rate = 0, bits = 0, data = null;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > bytes.length) throw new Error("Truncated WAV chunk: " + id);
    if (id === "fmt ") {
      format = bytes.readUInt16LE(start);
      channels = bytes.readUInt16LE(start + 2);
      rate = bytes.readUInt32LE(start + 4);
      bits = bytes.readUInt16LE(start + 14);
    } else if (id === "data") {
      data = bytes.subarray(start, start + size);
      break;
    }
    offset = start + size + (size & 1);
  }
  if (format !== 1 || channels !== 1 || rate !== 16000 || bits !== 16 || !data || data.length % 2) {
    throw new Error("Expected PCM16 mono 16 kHz WAV; got " +
      JSON.stringify({ format, channels, rate, bits, dataBytes: data?.length }));
  }
  const pcm = new Float32Array(data.length / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = data.readInt16LE(i * 2) / 32768;
  return pcm;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
  if (!fixture || !fs.existsSync(fixture)) throw new Error("Usage: node tests/wasm-library-benchmark.cjs <16k-mono-pcm16.wav> [output.json]");
  if (!Number.isInteger(iterations) || iterations < 3) throw new Error("ASR_BENCH_ITERATIONS must be >= 3");
  if (!Number.isInteger(threadCount) || threadCount < 1 || threadCount > 4) throw new Error("ASR_BENCH_THREADS must be between 1 and 4");
  const pcm = loadPcm16Mono16k(fixture);
  const audioSec = pcm.length / 16000;
  const files = [
    path.join(modelDir, "encoder-epoch-99-avg-1.int8.onnx"),
    path.join(modelDir, "decoder-epoch-99-avg-1.onnx"),
    path.join(modelDir, "joiner-epoch-99-avg-1.int8.onnx"),
    path.join(modelDir, "tokens.txt"),
    path.join(root, ".cache", "ja-model", "silero_vad.onnx"),
    path.join(root, "models", "3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"),
    path.join(root, "models", "campplus_split", "campplus_trunk.onnx"),
    path.join(root, "models", "campplus_split", "campplus_head.onnx")
  ];
  for (const file of files) if (!fs.existsSync(file)) throw new Error("Missing benchmark model: " + file);

  const factory = require(path.join(buildDir, "sherpa_embed_asr_wasm.js"));
  let currentEvents = [];
  const Module = await factory({
    locateFile: name => path.join(buildDir, name),
    onAsrEvent: event => currentEvents.push(event),
    print: () => {},
    printErr: message => process.stderr.write(String(message) + "\n")
  });
  const threadedBuild = Module._wasm_asr_threading_enabled() === 1;
  if (threadCount > 1 && !threadedBuild) throw new Error("Requested multiple ASR threads from a single-threaded WASM build");
  Module.FS.mkdirTree("/models/ja");
  Module.FS.mkdirTree("/models/campplus_split");
  Module.FS.mkdirTree("/data");
  const virtualFiles = [
    [files[0], "/models/ja/encoder-epoch-99-avg-1.int8.onnx"],
    [files[1], "/models/ja/decoder-epoch-99-avg-1.onnx"],
    [files[2], "/models/ja/joiner-epoch-99-avg-1.int8.onnx"],
    [files[3], "/models/ja/tokens.txt"],
    [files[4], "/models/silero_vad.onnx"],
    [files[5], "/models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"],
    [files[6], "/models/campplus_split/campplus_trunk.onnx"],
    [files[7], "/models/campplus_split/campplus_head.onnx"]
  ];
  for (const [source, target] of virtualFiles) Module.FS.writeFile(target, fs.readFileSync(source));

  const strings = [
    "/models/ja", "/models/silero_vad.onnx", "/models/ja/tokens.txt",
    "/models/ja/encoder-epoch-99-avg-1.int8.onnx",
    "/models/ja/decoder-epoch-99-avg-1.onnx",
    "/models/ja/joiner-epoch-99-avg-1.onnx", engineOptions
  ];
  const ptrs = strings.map(value => Module.stringToNewUTF8(value));
  const pcmPtr = Module._malloc(chunkSamples * Float32Array.BYTES_PER_ELEMENT);
  if (!pcmPtr) throw new Error("Failed to allocate reusable direct-PCM scratch");
  const results = [];
  let workloadSignature = null;
  let effectiveOptionsSignature = null;
  let eventSignatureReference = null;
  try {
    for (let run = 1; run <= iterations; run++) {
      currentEvents = [];
      const initStarted = performance.now();
      const optionPtr = Module.stringToNewUTF8(engineOptions);
      const dumpPtr = Module._wasm_asr_options_dump(optionPtr, threadCount);
      const optionsJson = Module.UTF8ToString(dumpPtr);
      const effectiveOptions = JSON.parse(optionsJson);
      Module._free(optionPtr);
      if (effectiveOptions.error) throw new Error("WASM option dump failed: " + optionsJson);
      if (String(effectiveOptions["struct:num_threads_asr"]) !== String(threadCount)) {
        throw new Error("Expected " + threadCount + " ASR threads, got struct:num_threads_asr=" + effectiveOptions["struct:num_threads_asr"]);
      }
      if (String(effectiveOptions._unknown || "").includes("num_threads_asr")) {
        throw new Error("num_threads_asr must not be passed as a native option; it belongs to AsrConfig");
      }
      const rc = Module._wasm_asr_create(...ptrs, threadCount);
      const initMs = performance.now() - initStarted;
      if (rc !== 0) throw new Error("ASR create failed: " + Module.UTF8ToString(Module._wasm_asr_last_error()));

      let pushMs = 0, pushCalls = 0;
      const started = performance.now();
      for (let offset = 0; offset < pcm.length; offset += chunkSamples) {
        const block = pcm.subarray(offset, Math.min(pcm.length, offset + chunkSamples));
        Module.HEAPF32.set(block, pcmPtr >>> 2);
        const t = performance.now();
        const pushRc = Module._wasm_asr_push_pcm(pcmPtr, block.length);
        pushMs += performance.now() - t;
        pushCalls++;
        if (pushRc !== 0) throw new Error("push_pcm failed: " + Module.UTF8ToString(Module._wasm_asr_last_error()));
      }
      const flushStarted = performance.now();
      const flushRc = Module._wasm_asr_flush();
      const flushMs = performance.now() - flushStarted;
      const engineWallMs = performance.now() - started;
      if (flushRc !== 0) throw new Error("flush failed: " + Module.UTF8ToString(Module._wasm_asr_last_error()));
      const statsPtr = Module._wasm_asr_stats_json();
      const stats = JSON.parse(Module.UTF8ToString(statsPtr) || "{}");
      const workloadValues = [stats.audio_sec, stats.segments, stats.embed_calls, stats.embed_cache_hits];
      if (!workloadValues.every(Number.isFinite)) {
        throw new Error("Benchmark stats are missing required workload counters: " + JSON.stringify(stats));
      }
      const currentWorkload = JSON.stringify({
        audio_sec: stats.audio_sec,
        segments: stats.segments,
        embed_calls: stats.embed_calls,
        embed_cache_hits: stats.embed_cache_hits
      });
      const currentOptions = JSON.stringify(effectiveOptions);
      if (workloadSignature === null) {
        workloadSignature = currentWorkload;
        effectiveOptionsSignature = currentOptions;
      } else {
        if (currentWorkload !== workloadSignature) {
          throw new Error("Benchmark workload drifted between runs: " + workloadSignature + " vs " + currentWorkload);
        }
        if (currentOptions !== effectiveOptionsSignature) {
          throw new Error("Effective engine options changed between benchmark runs");
        }
      }
      const eventSignature = currentEvents.map(event => [event.type ?? null, event.text ?? "", event.speaker ?? ""]);
      if (!eventSignature.length) throw new Error("No ASR events were emitted during the benchmark");
      const eventSignatureSha256 = crypto.createHash("sha256").update(JSON.stringify(eventSignature)).digest("hex");
      if (eventSignatureReference === null) eventSignatureReference = eventSignatureSha256;
      else if (eventSignatureSha256 !== eventSignatureReference) {
        throw new Error("Transcript/speaker events changed between repeated runs at " + threadCount + " threads");
      }
      const result = {
        profile: "phase24-official-wasm-adapted", threadCount, threadedBuild,
        eventCount: eventSignature.length, eventSignatureSha256,
        effectiveOptions,
        run, audioSec, initMs, engineWallMs, pushMs, flushMs,
        pushCalls, chunkSamples, submittedPcmSamples: pcm.length, finalPushSamples: pcm.length % chunkSamples || chunkSamples, engineRtf: engineWallMs / (audioSec * 1000),
        pushRtf: pushMs / (audioSec * 1000), stats
      };
      results.push(result);
      console.log("ASR_LIBRARY_BENCH " + JSON.stringify(result));
      Module._wasm_asr_destroy();
    }
  } finally {
    Module._free(pcmPtr);
    ptrs.forEach(ptr => Module._free(ptr));
    try { Module._wasm_asr_destroy(); } catch {}
  }
  const summary = {
    fixture: path.basename(fixture), audioSec, iterations, threadCount, threadedBuild,
    workloadSignature, eventSignatureSha256: results[0].eventSignatureSha256,
    engineRtfMedian: median(results.map(x => x.engineRtf)),
    engineRtfMin: Math.min(...results.map(x => x.engineRtf)),
    engineRtfMax: Math.max(...results.map(x => x.engineRtf)),
    pushRtfMedian: median(results.map(x => x.pushRtf)),
    engineWallMedianMs: median(results.map(x => x.engineWallMs)),
    pushMedianMs: median(results.map(x => x.pushMs)),
    runs: results
  };
  console.log("ASR_LIBRARY_BENCH_SUMMARY " + JSON.stringify(summary));
  if (outputPath) fs.writeFileSync(outputPath, JSON.stringify(summary, null, 2) + "\n");
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

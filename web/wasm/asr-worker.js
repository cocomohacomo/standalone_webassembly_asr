// Dedicated Worker owns the WASM runtime, model filesystem and ASR engine.
importScripts("../audio/audio-resampler.js");
let runtime = null;
let engineReady = false;
let engineOptionsEffectiveJson = "{}";
let speakerBatchActive = false;
let activeAudioFileRequestId = null;
let audioFileCancelRequested = false;
let audioScratchPtr = 0;
const AUDIO_SCRATCH_SAMPLES = 16000;
const asrEventMetrics = { count: 0, bridgeMs: 0, bridgeMaxMs: 0, byType: Object.create(null) };
const ENGINE_MUTATING_DURING_FILE = new Set([
  "init", "audio", "flush", "close", "speaker-backfill-start", "speaker-backfill",
  "speaker-enroll", "speaker-rename", "speaker-delete", "speaker-label", "speaker-backfill-end",
  "speaker-merge", "speaker-relabel", "speaker-save"
]);
function resetAsrEventMetrics() { asrEventMetrics.count=0; asrEventMetrics.bridgeMs=0; asrEventMetrics.bridgeMaxMs=0; asrEventMetrics.byType=Object.create(null); }
function snapshotAsrEventMetrics() { return { count:asrEventMetrics.count, bridgeMs:asrEventMetrics.bridgeMs, bridgeMaxMs:asrEventMetrics.bridgeMaxMs, byType:{...asrEventMetrics.byType} }; }
const PCM_PUSH_SAMPLE_CAPACITY = 2048;
function summarizeDurations(values, count, totalMs, maxMs) {
  if (!count || !values.length) return { count, sampleCount:values.length, meanMs:0, p50Ms:0, p95Ms:0, maxMs };
  const sorted=[...values].sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*p)-1)];
  return { count, sampleCount:values.length, meanMs:totalMs/count, p50Ms:percentile(0.5), p95Ms:percentile(0.95), maxMs };
}
function addPcmPushSample(samples, durationMs, count, reservoir) {
  if (samples.length < PCM_PUSH_SAMPLE_CAPACITY) {
    samples.push(durationMs);
    return;
  }
  // Reservoir sampling keeps memory fixed while preserving a representative
  // sample of the complete file, rather than only its first/last blocks.
  reservoir.state ^= reservoir.state << 13;
  reservoir.state ^= reservoir.state >>> 17;
  reservoir.state ^= reservoir.state << 5;
  const slot = (reservoir.state >>> 0) % count;
  if (slot < PCM_PUSH_SAMPLE_CAPACITY) samples[slot] = durationMs;
}
const VOICEPRINT_DB = "vnn-voiceprints", VOICEPRINT_STORE = "profiles";
function openVoiceprintDb(){return new Promise((resolve,reject)=>{const q=indexedDB.open(VOICEPRINT_DB,1);q.onupgradeneeded=()=>q.result.createObjectStore(VOICEPRINT_STORE);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)})}
async function loadVoiceprintPack(){const db=await openVoiceprintDb();const value=await new Promise((resolve,reject)=>{const tx=db.transaction(VOICEPRINT_STORE,"readonly");const q=tx.objectStore(VOICEPRINT_STORE).get("sealed");q.onsuccess=()=>resolve(q.result||null);q.onerror=()=>reject(q.error)});db.close();return value}
async function saveVoiceprintPack(bytes){const db=await openVoiceprintDb();await new Promise((resolve,reject)=>{const tx=db.transaction(VOICEPRINT_STORE,"readwrite");tx.objectStore(VOICEPRINT_STORE).put(bytes,"sealed");tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});db.close()}
function cstr(value){return runtime.stringToNewUTF8(String(value??""))}
function jsonFrom(ptr){return ptr?runtime.UTF8ToString(ptr):"[]"}
async function persistVoiceprints(){const path=cstr("/data/voiceprints.oed");const rc=runtime._wasm_asr_voiceprint_save(path);runtime._free(path);if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));await saveVoiceprintPack(runtime.FS.readFile("/data/voiceprints.oed"));}

async function runLibraryAudioFile(data) {
  const requestId = data.requestId;
  if (!engineReady || !runtime) throw new Error("ASR engine is not initialized");
  if (activeAudioFileRequestId !== null) throw new Error("Another audio file is already being decoded");
  if (speakerBatchActive) throw new Error("Speaker backfill batch is active");
  if (!(data.buffer instanceof ArrayBuffer) || data.buffer.byteLength === 0) {
    self.postMessage({ type: "audio-file-unsupported", requestId, reason: "empty-or-invalid-file" });
    return;
  }
  activeAudioFileRequestId = requestId;
  audioFileCancelRequested = false;
  resetAsrEventMetrics();
  const pcmPushDurationsMs = [];
  const pcmPushReservoir = { state: 0x6d2b79f5 };
  let pcmPushCount = 0, pcmPushTotalMs = 0, pcmPushMaxMs = 0;
  let pcmPushSamples = 0;
  const path = "/data/vnn-audio-input";
  let readerBuffer = 0;
  const startedAt = performance.now();
  let framesRead = 0, lastProgressSec = 0, submittedPcm = 0, audioReaderReadCalls = 0;
  const stageTimingsMs = {
    inputWriteMs: 0, readerOpenMs: 0, readerReadMs: 0,
    pcmCopyMs: 0, pcmPushMs: 0, resampleMs: 0,
    cooperativeYieldMs: 0, flushMs: 0, workerOtherMs: 0
  };
  let enrollment = new Float32Array(16000 * 10);
  let enrollmentLength = 0;
  try {
    let stageStartedAt = performance.now();
    runtime.FS.writeFile(path, new Uint8Array(data.buffer));
    stageTimingsMs.inputWriteMs += performance.now() - stageStartedAt;
    const pathPtr = cstr(path);
    let metadata;
    stageStartedAt = performance.now();
    try { metadata = JSON.parse(jsonFrom(runtime._wasm_asr_audio_reader_open(pathPtr))); }
    finally {
      stageTimingsMs.readerOpenMs += performance.now() - stageStartedAt;
      runtime._free(pathPtr);
    }
    if (!metadata?.ok) {
      self.postMessage({ type: "audio-file-unsupported", requestId, reason: metadata?.error || "decoder-unavailable", code: metadata?.code });
      return;
    }
    const channels = Number(metadata.channels), sampleRate = Number(metadata.sampleRate);
    if (!Number.isInteger(channels) || channels < 1 || channels > 64 ||
        !Number.isFinite(sampleRate) || sampleRate < 1000 || sampleRate > 768000) {
      throw new Error("Audio reader returned invalid channel/sample-rate metadata");
    }
    const totalFrames = Number(metadata.frames);
    // Double the AudioReader block to halve Worker task hand-offs on the
    // 16 kHz path (about 512 ms per block), while keeping cancellation
    // checkpoints at every block and the decode buffer strictly bounded.
    const blockFrames = 8192;
    const statsBefore = JSON.parse(jsonFrom(runtime._wasm_asr_stats_json()) || "{}");
    const reportProgress = (force) => {
      const duration = framesRead / sampleRate;
      if (!force && duration - lastProgressSec < 0.5) return;
      lastProgressSec = duration;
      self.postMessage({
        type: "audio-file-progress", requestId, framesRead,
        totalFrames, sampleRate, format: metadata.format, duration, submittedPcm,
        percent: totalFrames > 0 ? Math.min(100, framesRead / totalFrames * 100) : null
      });
    };
    readerBuffer = runtime._malloc(blockFrames * channels * Float32Array.BYTES_PER_ELEMENT);
    if (!readerBuffer) throw new Error("Unable to allocate bounded audio-reader buffer");
    const resampler = self.VnnAudioResampler.createStreamingMonoResampler(sampleRate, channels);
    const pushOutput = (samples) => {
      for (let offset = 0; offset < samples.length; offset += AUDIO_SCRATCH_SAMPLES) {
        if (audioFileCancelRequested === requestId) return false;
        const block = samples.subarray(offset, Math.min(samples.length, offset + AUDIO_SCRATCH_SAMPLES));
        let copyStartedAt = performance.now();
        runtime.HEAPF32.set(block, audioScratchPtr >>> 2);
        stageTimingsMs.pcmCopyMs += performance.now() - copyStartedAt;
        const pushStartedAt = performance.now();
        const rc = runtime._wasm_asr_push_pcm(audioScratchPtr, block.length);
        const pushDurationMs = performance.now() - pushStartedAt;
        stageTimingsMs.pcmPushMs += pushDurationMs;
        pcmPushCount++;
        pcmPushTotalMs += pushDurationMs;
        pcmPushMaxMs = Math.max(pcmPushMaxMs, pushDurationMs);
        addPcmPushSample(pcmPushDurationsMs, pushDurationMs, pcmPushCount, pcmPushReservoir);
        pcmPushSamples += block.length;
        if (rc !== 0) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        submittedPcm++;
        const keep = Math.min(block.length, enrollment.length - enrollmentLength);
        if (keep > 0) { enrollment.set(block.subarray(0, keep), enrollmentLength); enrollmentLength += keep; }
      }
      return true;
    };
    while (true) {
      if (audioFileCancelRequested === requestId) {
        self.postMessage({ type: "audio-file-cancelled", requestId });
        return;
      }
      const readStartedAt = performance.now();
      const count = runtime._wasm_asr_audio_reader_read(readerBuffer, blockFrames);
      stageTimingsMs.readerReadMs += performance.now() - readStartedAt;
      audioReaderReadCalls++;
      if (count < 0) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()) || "Audio decode failed");
      if (count === 0) {
        const state = runtime._wasm_asr_audio_reader_status();
        if (state !== 1) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()) || "Audio file ended with a decode error");
        break;
      }
      const interleaved = runtime.HEAPF32.subarray(readerBuffer >>> 2, (readerBuffer >>> 2) + count * channels);
      const resampleStartedAt = performance.now();
      const output = resampler.push(interleaved, count);
      stageTimingsMs.resampleMs += performance.now() - resampleStartedAt;
      if (!pushOutput(output)) {
        self.postMessage({ type: "audio-file-cancelled", requestId });
        return;
      }
      framesRead += count;
      reportProgress(false);
      const yieldStartedAt = performance.now();
      await new Promise(resolve => setTimeout(resolve, 0));
      stageTimingsMs.cooperativeYieldMs += performance.now() - yieldStartedAt;
    }
    reportProgress(true);
    const tail = resampler.finish();
    if (tail.length) {
      if (!pushOutput(tail)) {
        self.postMessage({ type: "audio-file-cancelled", requestId });
        return;
      }
    }
    const flushStartedAt = performance.now();
    const flushRc = runtime._wasm_asr_flush();
    stageTimingsMs.flushMs += performance.now() - flushStartedAt;
    if (flushRc !== 0) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
    if (enrollmentLength) {
      const captured = enrollment.slice(0, enrollmentLength);
      self.postMessage({ type: "audio-file-enrollment", requestId, samples: captured }, [captured.buffer]);
    }
    const statsAfterJson = jsonFrom(runtime._wasm_asr_stats_json()) || "{}";
    self.postMessage({ type: "engine-stats", stats: statsAfterJson });
    const statsAfter = JSON.parse(statsAfterJson);
    const deltaStat = key => Math.max(0, (Number(statsAfter[key]) || 0) - (Number(statsBefore[key]) || 0));
    const engineWallMs = deltaStat("asr_wall_sec") * 1000;
    const engineDiarizationMs = deltaStat("diarization_wall_sec") * 1000;
    const enginePunctuationMs = deltaStat("punctuation_wall_sec") * 1000;
    const engineAudioSec = deltaStat("audio_sec");
    const processingMs = performance.now() - startedAt;
    const accountedStageMs = Object.values(stageTimingsMs).reduce((sum, value) => sum + value, 0);
    stageTimingsMs.workerOtherMs = Math.max(0, processingMs - accountedStageMs);
    self.postMessage({
      type: "audio-file-complete", requestId, format: metadata.format,
      duration: framesRead / sampleRate, framesRead, sampleRate, channels,
      engineWallMs, engineDiarizationMs, enginePunctuationMs, engineAudioSec,
      processingMs, submittedPcm, audioReaderReadCalls, audioReaderBlockFrames: blockFrames, stageTimingsMs,
      pcmPushSamples, pcmPushDistribution: summarizeDurations(pcmPushDurationsMs, pcmPushCount, pcmPushTotalMs, pcmPushMaxMs),
      engineOptionsEffective: engineOptionsEffectiveJson,
      asrEventMetrics: snapshotAsrEventMetrics()
    });
  } catch (error) {
    self.postMessage({ type: "audio-file-error", requestId, message: String(error?.message || error) });
  } finally {
    runtime._wasm_asr_audio_reader_close();
    if (readerBuffer) runtime._free(readerBuffer);
    try { runtime.FS.unlink(path); } catch {}
    activeAudioFileRequestId = null;
    audioFileCancelRequested = false;
  }
}

const MODEL_CACHE_NAME = "vnn-asr-model-cache-v2";
const MODEL_CACHE_VERSION = "v2";
function modelCacheRequest(key) {
  return new Request(new URL("/__vnn_model_cache__/" + encodeURIComponent(key), self.location.origin));
}
async function readCachedModel(key) {
  const cache = await caches.open(MODEL_CACHE_NAME);
  const response = await cache.match(modelCacheRequest(key));
  if (!response) return null;
  return { bytes: await response.arrayBuffer(), sha256: response.headers.get("x-vnn-sha256") || "" };
}
async function writeCachedModel(key, record) {
  const cache = await caches.open(MODEL_CACHE_NAME);
  await cache.put(modelCacheRequest(key), new Response(record.bytes, {
    headers: { "content-type": "application/octet-stream", "x-vnn-sha256": record.sha256 }
  }));
}
async function sha256Hex(bytes) {
  if (!self.crypto?.subtle) throw new Error("SHA-256 verification unavailable");
  const digest = await self.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}
async function fetchModel(item) {
  const cacheKey = MODEL_CACHE_VERSION + ":" + item.path;
  const cached = await readCachedModel(cacheKey).catch(error => {
    console.warn("Persistent model cache read failed:", error);
    return null;
  });
  if (cached?.bytes) {
    const bytes = cached.bytes instanceof ArrayBuffer ? cached.bytes : cached.bytes.buffer;
    const actual = await sha256Hex(bytes);
    if (actual === cached.sha256 && (!item.sha256 || actual === item.sha256.toLowerCase())) {
      self.postMessage({ type: "model-cache-hit", path: item.path, bytes: bytes.byteLength });
      return new Uint8Array(bytes);
    }
    console.warn("Discarding corrupted/stale local model:", item.path);
  }
  if (self.navigator && self.navigator.onLine === false) {
    throw new Error("オフラインですが端末内にモデルがありません: " + item.path + "。オンライン時にモデル準備を完了してください。");
  }
  const candidates = [item.url, ...(item.fallbackUrl && item.fallbackUrl !== item.url ? [item.fallbackUrl] : [])];
  let lastError = null;
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 120000);
      try {
        const response = await fetch(new Request(candidate, { mode: "cors" }), {
          signal: controller.signal,
          cache: "no-store"
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const bytes = await response.arrayBuffer();
        if (!bytes.byteLength) throw new Error("Empty response");
        const actual = await sha256Hex(bytes);
        if (item.sha256 && actual !== item.sha256.toLowerCase()) {
          throw new Error("SHA-256 mismatch: expected " + item.sha256 + ", got " + actual);
        }
        clearTimeout(timeoutId);
        const record = {
          bytes,
          sha256: actual,
          expectedSha256: item.sha256 || null,
          modelVersion: MODEL_CACHE_VERSION,
          savedAt: Date.now(),
          size: bytes.byteLength
        };
        await writeCachedModel(cacheKey, record);
        self.postMessage({ type: "model-cached", path: item.path, bytes: bytes.byteLength, sha256: actual });
        return new Uint8Array(bytes);
      } catch (error) {
        clearTimeout(timeoutId);
        lastError = error;
        const reason = error?.name === "AbortError" ? "120s timeout" : String(error?.message || error);
        console.warn("Model fetch/integrity retry", attempt + 1, candidate, reason);
        if (/HTTP 404|HTTP 403|SHA-256 mismatch/.test(reason)) break;
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  }
  throw new Error("モデル取得・検証・端末保存に失敗: " + item.path + " (" + String(lastError?.message || lastError) + ")");
}
async function installModelFiles(files, modelRoot) {
  const root = modelRoot || "/models";
  runtime.FS.mkdirTree(root);
  let completed = 0;
  for (const item of (files || [])) {
    if (!item || typeof item.url !== "string" || typeof item.path !== "string") throw new Error("Invalid model file descriptor");
    let relative = item.path;
    while (relative.startsWith("/")) relative = relative.slice(1);
    if (relative.split("/").some(part => part === "..")) throw new Error("Model path traversal rejected");
    const target = root + "/" + relative;
    const slash = target.lastIndexOf("/");
    if (slash > 0) runtime.FS.mkdirTree(target.slice(0, slash));
    try {
      const bytes = await fetchModel(item);
      runtime.FS.writeFile(target, bytes);
      completed++;
      self.postMessage({ type: "model-file-ready", path: target, completed, total: files.length });
    } catch (error) {
      if (item.optional === true) {
        console.warn("Optional model unavailable; engine may use its host fallback:", item.path, error);
        self.postMessage({ type: "model-file-optional-missing", path: item.path });
        continue;
      }
      throw new Error("Failed model " + item.path + ": " + String(error?.message || error));
    }
  }
  self.postMessage({ type: "models-ready", count: completed });
  return root;
}
self.onmessage = async ({ data }) => {
  try {
    if (activeAudioFileRequestId !== null && ENGINE_MUTATING_DURING_FILE.has(data.type)) {
      throw new Error("ASR engine is busy with audio-file transcription");
    }
    switch (data.type) {
      case "init": {
        importScripts(data.wasmJsUrl);
        // Fetch the binary explicitly in the worker. This makes URL/CORS/cache failures
        // actionable and avoids opaque Emscripten streaming-fetch errors.
        const wasmUrl = new URL("sherpa_embed_asr_wasm.wasm", data.wasmBaseUrl).toString();
        let wasmResponse;
        try { wasmResponse = await fetch(wasmUrl, { mode: "same-origin" }); }
        catch (error) { throw new Error("WASM network request failed: " + wasmUrl + " (" + String(error?.message || error) + ")"); }
        if (!wasmResponse.ok) throw new Error("WASM fetch failed (" + wasmResponse.status + "): " + wasmUrl);
        const wasmBinary = await wasmResponse.arrayBuffer();
        runtime = await self.createSherpaEmbedAsr({
          wasmBinary,
          locateFile: (name) => new URL(name, data.wasmBaseUrl).toString(),
          print: (message) => self.postMessage({ type: "log", message }),
          printErr: (message) => self.postMessage({ type: "log", message }),
          onAsrEvent: (event) => {
            const startedAt = performance.now();
            try { self.postMessage({ type: "asr-event", event }); }
            finally {
              const elapsed = performance.now() - startedAt;
              asrEventMetrics.count++;
              asrEventMetrics.bridgeMs += elapsed;
              asrEventMetrics.bridgeMaxMs = Math.max(asrEventMetrics.bridgeMaxMs, elapsed);
              const key = String(event?.type ?? "unknown");
              asrEventMetrics.byType[key] = (asrEventMetrics.byType[key] || 0) + 1;
            }
          }
        });
        const modelRoot = await installModelFiles(data.modelFiles, data.modelRoot);
        const modelDir = modelRoot + "/" + (data.modelSubdir || "ja");
        runtime.FS.mkdirTree(modelDir);
        const paths = data.modelPaths || {};
        const resolve = (path) => path.startsWith("/") ? path : modelDir + "/" + path;
        runtime.FS.mkdirTree("/data");
        const voiceprintPath = "/data/voiceprints.oed";
        const storedVoiceprints = await loadVoiceprintPack().catch(() => null);
        if (storedVoiceprints) runtime.FS.writeFile(voiceprintPath, new Uint8Array(storedVoiceprints));
        const dictionaryEntries = Array.isArray(data.dictionary) ? data.dictionary.filter(item => item && typeof item.term === "string" && item.term.trim()).map(item => ({
          term: item.term.trim(),
          reading: typeof item.reading === "string" && item.reading.trim() ? item.reading.trim() : null,
          aliases: Array.isArray(item.aliases) ? [...new Set(item.aliases.map(value => String(value).trim()).filter(Boolean))] : []
        })) : [];
        if (dictionaryEntries.length) {
          runtime.FS.writeFile("/data/terms.json", new TextEncoder().encode(JSON.stringify(dictionaryEntries)));
          self.postMessage({ type: "dictionary-ready", count: dictionaryEntries.length });
        }
        const dictionaryOptions = dictionaryEntries.length ? "dictionary=/data/terms.json;hotwords_score=1.5" : "";
        // The upstream Phase 24 path uses segment-level finalization for diarized ASR.
        // The pinned upstream ONNX Runtime WASM SIMD archive is single-threaded.
        const effectiveOptions = ["asr_unit=segment", "diarization_embed_backend=trunk", "diarization_trunk_model=/models/campplus_split/campplus_trunk.onnx", "diarization_head_model=/models/campplus_split/campplus_head.onnx", "diarization_embed_trunk_share=1", "diarization_asr_parallel=1", "turn_commit_interval_sec=0.5", "parallel_workers=1", data.options || "", dictionaryOptions, "embedding_model=/models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx", "voiceprint_store=" + voiceprintPath].filter(Boolean).join(";");
        const threadedBuild = !!runtime._wasm_asr_threading_enabled();
        const requestedThreads = threadedBuild
          ? Math.max(1, Math.min(4, Number(data.numThreads) || 1))
          : 1;
        self.postMessage({ type: "runtime-capabilities", threadedBuild, numThreads: requestedThreads });
        const args = [
          modelDir,
          resolve(data.vadModelPath || "silero_vad.int8.onnx"),
          resolve(paths.tokens || "tokens.txt"),
          resolve(paths.encoder || "encoder-epoch-99-avg-1.int8.onnx"),
          resolve(paths.decoder || "decoder-epoch-99-avg-1.onnx"),
          resolve(paths.joiner || "joiner-epoch-99-avg-1.onnx"),
          effectiveOptions
        ];
        const optionPtr = runtime.stringToNewUTF8(effectiveOptions);
        const optionDump = runtime._wasm_asr_options_dump(optionPtr, requestedThreads);
        engineOptionsEffectiveJson = runtime.UTF8ToString(optionDump) || "{}";
        self.postMessage({ type: "options-effective", options: engineOptionsEffectiveJson });
        runtime._free(optionPtr);
        const ptrs = args.map((value) => runtime.stringToNewUTF8(value));
        const rc = runtime._wasm_asr_create(...ptrs, requestedThreads);
        ptrs.forEach((ptr) => runtime._free(ptr));
        if (rc !== 0) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        const diarizationAvailable = !!runtime._wasm_asr_diarization_available();
        const voiceprintAvailable = !!runtime._wasm_asr_voiceprint_available();
        if (!diarizationAvailable || !voiceprintAvailable) throw new Error("Pinned ASR library reports speaker diarization/voiceprint unavailable");
        audioScratchPtr = runtime._malloc(AUDIO_SCRATCH_SAMPLES * Float32Array.BYTES_PER_ELEMENT);
        if (!audioScratchPtr) throw new Error("Unable to allocate reusable PCM input buffer");
        engineReady = true;
        self.postMessage({ type: "speaker-capabilities", diarization: diarizationAvailable, voiceprint: voiceprintAvailable });
        self.postMessage({ type: "speaker-profiles", profiles: jsonFrom(runtime._wasm_asr_voiceprint_profiles()) });
        self.postMessage({ type: "ready", modelDir });
        break;
      }
      case "audio-file": {
        try { await runLibraryAudioFile(data); }
        catch (error) { self.postMessage({ type: "audio-file-error", requestId: data.requestId, message: String(error?.message || error) }); }
        break;
      }
      case "audio-file-cancel": {
        if (activeAudioFileRequestId === data.requestId) audioFileCancelRequested = data.requestId;
        break;
      }
      case "audio": {
        if (!engineReady) throw new Error("ASR engine is not initialized");
        const samples = data.samples instanceof Float32Array
          ? data.samples : new Float32Array(data.samples);
        if (!samples.length) { if (data.sequence !== undefined) self.postMessage({ type: "audio-ack", sequence: data.sequence }); break; }
        if (samples.length > AUDIO_SCRATCH_SAMPLES) throw new Error("PCM chunk exceeds reusable input buffer capacity");
        const startedAt = performance.now();
        runtime.HEAPF32.set(samples, audioScratchPtr >>> 2);
        const rc = runtime._wasm_asr_push_pcm(audioScratchPtr, samples.length);
        const processingMs = performance.now() - startedAt;
        if (rc !== 0) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        if (data.sequence !== undefined) self.postMessage({ type: "audio-ack", sequence: data.sequence, processingMs });
        break;
      }
      case "speaker-backfill-start": {
        if (!engineReady) throw new Error("ASR engine is not initialized");
        if (speakerBatchActive) throw new Error("Speaker backfill batch is already active");
        if (activeAudioFileRequestId !== null) throw new Error("ASR engine is busy with audio-file transcription");
        const embedding=cstr("/models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx");
        const trunk=cstr("/models/campplus_split/campplus_trunk.onnx");
        const head=cstr("/models/campplus_split/campplus_head.onnx");
        let rc;
        try {
          rc=runtime._wasm_asr_speaker_batch_create(
            embedding,trunk,head,Math.max(1,Math.min(20,Math.floor(Number(data.expectedSpeakers)||2)))
          );
        } finally { runtime._free(embedding);runtime._free(trunk);runtime._free(head); }
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_speaker_batch_last_error()));
        speakerBatchActive=true;
        self.postMessage({type:"speaker-backfill-started",requestId:data.requestId});
        break;
      }
      case "speaker-backfill": {
        if (!engineReady || !speakerBatchActive) throw new Error("Speaker backfill batch is not active");
        const samples=data.samples instanceof Float32Array?data.samples:new Float32Array(data.samples);
        const segments=Array.isArray(data.segments)?data.segments:[];
        const results=[];
        for(const segment of segments) {
          if(!samples.length) { results.push({id:segment.id,speaker:""}); continue; }
          // The app already captured only this utterance plus 120 ms context.
          // t0 is the absolute media time at the first captured PCM sample;
          // never index this segment-local buffer using whole-recording offsets.
          const ptr=runtime._malloc(samples.length*Float32Array.BYTES_PER_ELEMENT);
          if(!ptr)throw new Error("Unable to allocate speaker-backfill PCM buffer");
          let result;
          try {
            runtime.HEAPF32.set(samples,ptr>>>2);
            const resultPtr=runtime._wasm_asr_speaker_batch_add(ptr,samples.length,Number(segment.t0)||0);
            const batchError=runtime.UTF8ToString(runtime._wasm_asr_speaker_batch_last_error());
            if(batchError)throw new Error(batchError);
            result=JSON.parse(jsonFrom(resultPtr));
          } finally { runtime._free(ptr); }
          results.push({id:segment.id,speaker:result.speaker||""});
        }
        self.postMessage({type:"speaker-backfill-result",requestId:data.requestId,results});
        break;
      }
      case "speaker-backfill-end": {
        if (speakerBatchActive) {
          runtime._wasm_asr_speaker_batch_destroy();
          speakerBatchActive=false;
        }
        self.postMessage({type:"speaker-backfill-ended",requestId:data.requestId});
        break;
      }
      case "speaker-profiles": {
        if (!engineReady) throw new Error("ASR engine is not initialized");
        self.postMessage({type:"speaker-profiles",profiles:jsonFrom(runtime._wasm_asr_voiceprint_profiles()),speakers:jsonFrom(runtime._wasm_asr_speakers_json())}); break;
      }
      case "speaker-enroll": {
        if (!engineReady) throw new Error("ASR engine is not initialized");
        const samples=data.samples instanceof Float32Array?data.samples:new Float32Array(data.samples);
        if(!samples.length)throw new Error("Speaker enrollment audio is empty");
        const ptr=runtime._malloc(samples.byteLength);
        if(!ptr)throw new Error("Unable to allocate speaker enrollment PCM buffer");
        let id=0,name=0,rc;
        try {
          id=cstr(data.id);name=cstr(data.name);
          runtime.HEAPF32.set(samples,ptr>>>2);
          rc=runtime._wasm_asr_enroll_speaker(ptr,samples.length,id,name);
        } finally {
          runtime._free(ptr);
          if(id)runtime._free(id);
          if(name)runtime._free(name);
        }
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        self.postMessage({type:"speaker-enrolled",added:rc,profiles:jsonFrom(runtime._wasm_asr_voiceprint_profiles())}); break;
      }
      case "speaker-rename": {
        const id=cstr(data.id),name=cstr(data.name);let rc;
        try { rc=runtime._wasm_asr_rename_speaker(id,name); }
        finally { runtime._free(id);runtime._free(name); }
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        await persistVoiceprints();
        self.postMessage({type:"speaker-profiles",profiles:jsonFrom(runtime._wasm_asr_voiceprint_profiles())}); break;
      }
      case "speaker-delete": {
        const id=cstr(data.id);let rc;
        try { rc=runtime._wasm_asr_delete_voiceprint(id); }
        finally { runtime._free(id); }
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        await persistVoiceprints();
        self.postMessage({type:"speaker-profiles",profiles:jsonFrom(runtime._wasm_asr_voiceprint_profiles())}); break;
      }
      case "speaker-label": {
        const id=cstr(data.id),name=cstr(data.name);let rc;
        try { rc=runtime._wasm_asr_label_speaker(data.t0,data.t1,id,name); }
        finally { runtime._free(id);runtime._free(name); }
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        self.postMessage({type:"speaker-labeled",count:rc,t0:Number(data.t0),t1:Number(data.t1),speaker:String(data.id||""),speakerName:String(data.name||"")}); break;
      }
      case "speaker-merge": {
        const from=cstr(data.from),into=cstr(data.into);const rc=runtime._wasm_asr_merge_speakers(from,into);runtime._free(from);runtime._free(into);
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));self.postMessage({type:"speaker-merged",count:rc}); break;
      }
      case "speaker-relabel": {
        const rc=runtime._wasm_asr_relabel();if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));self.postMessage({type:"speaker-relabeled",count:rc}); break;
      }
      case "speaker-save": {
        const path=cstr("/data/voiceprints.oed");let rc;
        try { rc=runtime._wasm_asr_voiceprint_save(path); }
        finally { runtime._free(path); }
        if(rc<0)throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        const bytes=runtime.FS.readFile("/data/voiceprints.oed");await saveVoiceprintPack(bytes);
        self.postMessage({type:"speaker-saved"}); break;
      }
      case "flush": {
        if (!engineReady) throw new Error("ASR engine is not initialized");
        const rc = runtime._wasm_asr_flush();
        if (rc !== 0) throw new Error(runtime.UTF8ToString(runtime._wasm_asr_last_error()));
        self.postMessage({ type: "engine-stats", stats: jsonFrom(runtime._wasm_asr_stats_json()) });
        self.postMessage({ type: "flushed" });
        break;
      }
      case "close": {
        if (speakerBatchActive && runtime) { runtime._wasm_asr_speaker_batch_destroy(); speakerBatchActive=false; }
        if (engineReady) runtime._wasm_asr_destroy();
        if (audioScratchPtr && runtime) runtime._free(audioScratchPtr);
        audioScratchPtr = 0;
        engineReady = false;
        self.postMessage({ type: "closed" });
        break;
      }
    }
  } catch (error) {
    self.postMessage({ type: "error", requestId:data?.requestId, sequence:data?.sequence, message: String(error?.message || error) });
  }
};

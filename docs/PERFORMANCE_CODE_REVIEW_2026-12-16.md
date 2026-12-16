# Three-pass performance code review (2026-12-16)

Target branch: `perf/app-bottleneck-instrumentation`
Base branch: `main`
Pinned engine revision: `0b1f30869fc7872712bdebd8fb6010e79851a5d9`
Target: application-side WebAssembly/PWA integration only. The upstream `sherpa-embed-asr` repository is not modified.

## Review 1: execution path and call graph

Scope: `app.js` -> Worker message dispatch -> `runLibraryAudioFile` -> AudioReader -> resampler -> reusable WASM PCM scratch -> `wasm_asr_push_pcm` -> flush -> completion.

Findings:
- The file path already bypasses the legacy main-thread decode/PCM-ack loop when the library AudioReader is available. Reworking the old PCM acknowledgement transport would not optimize the measured path.
- The measured worker loop yielded after every 4,096-frame AudioReader read. At 16 kHz this is approximately 256 ms of source audio per task hand-off. The prior run attributed about 2.28 seconds to cooperative yield, making scheduler hand-offs a concrete app-side cost.
- The same native stats JSON was fetched and serialized twice at completion: once for the `engine-stats` message and again for delta calculations.
- PCM push already uses a reusable 16,000-sample WASM scratch allocation and bounded subarray chunks; replacing this with a larger copy/queue is not justified.

Changes:
- Increase AudioReader reads to 8,192 frames, halving read-loop and yield hand-offs for the same input duration.
- Keep a cancellation checkpoint on every read iteration and every PCM sub-block.
- Reuse one serialized engine-stats JSON result for both event delivery and metric calculations.
- Expose the configured block size in completion metrics and assert it in browser E2E.

Trade-off:
- At 16 kHz the interval between read-loop cancellation checkpoints rises from approximately 256 ms to 512 ms.
- The read buffer is bounded at 8,192 × channels × 4 bytes, at most 2 MiB for the accepted 64-channel limit.
- This is a throughput/latency trade-off, not a measured RTF improvement. Browser E2E must validate cancellation and memory behavior.

## Review 2: hot path, allocation, and measurement overhead

Scope: PCM push loop, resampling, progress reporting, event bridge, stage timing, and metric aggregation.

Findings:
- The PCM copy is required by the current C API pointer contract. The existing reusable scratch buffer avoids per-push WASM allocation; no speculative zero-copy rewrite was made.
- The PCM timing reservoir is bounded to 2,048 samples. Mean, maximum, and count are accumulated across all calls; percentile values are estimates from the reservoir.
- Per-push timing uses two monotonic clock reads. This adds small instrumentation overhead but is necessary to obtain a push-time distribution. Do not interpret instrumentation runs as a pristine production benchmark.
- Progress reporting is already throttled by source-audio time (about 0.5 seconds); the 8,192-frame block aligns with that cadence at 16 kHz, avoiding a proportional increase in progress messages.
- The event bridge records JS callback/postMessage duration only; it is not a measurement of native callback conversion or ONNX Runtime execution.
- AudioReader read/decode, resampling, PCM copy, PCM push, and cooperative yield remain separately attributed.

Changes:
- Removed one redundant native stats JSON call.
- Kept per-push sample storage bounded and documented the estimator semantics.
- Added an E2E assertion that the worker actually reports the 8,192-frame block size, preventing silent drift from the optimized configuration.

Not changed:
- No chunk-size change to the 16,000-sample ASR push scratch path.
- No resampler algorithm change without waveform-equivalence and anti-aliasing evidence.
- No denoising, reduced recognition candidates, diarization disablement, or quality trade-off.

## Review 3: memory, cancellation, concurrency, and cleanup

Scope: Worker lifecycle, cancellation messages, engine mutation exclusion, file buffers, enrollment capture, and finalization.

Findings:
- AudioReader input buffer is explicitly bounded by block size and channel count.
- PCM scratch storage is reused. The first 10 seconds of enrollment audio are intentionally retained for the existing speaker-registration workflow; removing it would change user-visible functionality.
- File transcription yields to the Worker event loop so cancellation can be received. The updated 8,192-frame read size retains a checkpoint each iteration, but increases worst-case wait to the next checkpoint to approximately 512 ms at 16 kHz.
- Engine-mutating messages are rejected during file transcription, avoiding singleton WASM state races during yields. Cancellation remains accepted.
- PCM push timing samples and ASR event type counters are bounded by fixed-size data structures / finite event types in the current engine path.
- Cleanup still closes AudioReader, frees the reader buffer, unlinks the MEMFS input, and resets active request state in the `finally` path.

Required validation:
- Browser E2E cancellation and recovery must pass with the larger read block.
- WASM build, split CAM++ model generation, ONNX load, and offline relaunch must pass on the exact tested commit.
- Check reported peak memory and cancellation time; do not infer Android performance from GitHub-hosted Chromium.

## Outcome and remaining bottleneck

The first low-risk speed refactor targets the measured scheduler overhead and removes a duplicate native stats call. It does not address the dominant native `wasm_asr_push_pcm` cost. The prior measured RTF near 0.418 is still the comparison baseline; RTF < 0.1 is not claimed.

After the new browser E2E completes, compare the same fixture and exact build across at least three warm runs. If PCM push remains dominant, the next investigation must split native work into VAD/features, encoder/decoder/joiner, diarization/embedding, and finalization using app-owned instrumentation or existing safe C API statistics. The upstream engine source remains read-only.


## Follow-up investigation: unaccounted turn-cut work

The exact E2E log for the 8,192-frame build reported:
- file wall: 49.450 s; RTF: 0.3426; PCM push: 48.240 s
- engine ASR wall: 20.736 s; final diarization-label wall: 8.636 s
- event bridge: 3.4 ms; resampling: 32.9 ms; cooperative yield: 1.137 s
- embed calls: 222; cache hits: 10

Inspection of the pinned upstream source (read-only) found that `Engine::PushChannel` invokes `MaybeTurnCommit`, and `MaybeTurnCommit` invokes `FindTurnCut` on the PCM-push path. The configured 0.5 s interval controls this repeated scan. `Engine::StatsSnapshot` reports `diarization_wall_sec` for final `LabelSegment` work, but does not separately time the `FindTurnCut` path. Therefore ASR + reported final diarization time do not reconcile with total PCM-push time; the difference must not be mislabeled as VAD time.

A reversible app-only experiment changed the default `turn_commit_interval_sec` from 0.5 s to 1.0 s. Diarization remains enabled; no model, embedding backend, threshold, or final labeling code was changed. The trade-off is later early-turn commit opportunities. The experiment is not accepted until E2E confirms stable transcript/speaker labels and repeated fixed-fixture measurements show a reproducible gain. Revert if quality or memory/cancellation behavior regresses.

Upstream source was inspected at pinned revision `0b1f30869fc7872712bdebd8fb6010e79851a5d9`; no upstream files were changed.


## Follow-up review: thread-count experiment invalidated (2026-12-17)

The 1/2/4-thread benchmark was not a valid comparison:
- `tests/wasm-library-benchmark.cjs` appended `num_threads_asr=N` to the native option string. In the pinned engine this is an `AsrConfig` field, not an `EngineOptionsNative` option. The parser reports it as unknown and does not modify the config.
- `src/wasm_exports.cpp::InitWasmAsrConfig` explicitly sets `c.num_threads_asr=1` for both the option dump and engine creation.
- All three result sets therefore had `struct:num_threads_asr=1`, `parallel_workers=1`, `pool_workers=0`, and identical engine workload counts. Small RTF differences are run-to-run noise, not a thread scaling result.
- The build scripts and `wasm/CMakeLists.txt` compile SIMD128 without `-pthread`, `-sPTHREADS=1`, or shared-memory linker settings. The emitted module is explicitly documented as single-threaded. A larger AsrConfig thread value alone would not establish actual WASM parallel execution.

Corrective changes:
- Removed the unsupported thread-count option from the direct benchmark.
- Replaced the misleading 1/2/4 sweep with one explicit single-thread baseline artifact.
- Added hard assertions that the effective dump reports `struct:num_threads_asr=1` and does not report the field as an unknown native option.
- Removed the duplicate `effectiveOptions` property from the benchmark result object.

Disposition:
- The invalid experiment is closed as a measurement defect; it is not a completed multithread optimization.
- Real WASM threading remains blocked pending an architectural build/hosting change: Emscripten pthreads + ONNX Runtime WASM threading support + SharedArrayBuffer/cross-origin isolation on the production origin. Do not claim multi-core utilization from a config dump alone.
- The production app remains single-threaded and retains its current behavior. No upstream library source was changed.
- RTF < 0.1 remains unmet. The benchmark correction improves evidence quality, not inference speed.


## Follow-up review: benchmark input cadence and comparability (2026-12-17)

A second benchmark defect was found during the full diff review: the direct C-API test pushed 8,192 samples per call, while the production Worker uses `AUDIO_SCRATCH_SAMPLES=16,000`. The AudioReader's 8,192-frame read block is not the same thing as the C-API push chunk. The benchmark now pushes 16,000 samples per call, matching the fixed 16 kHz mono PWA path; the final partial block remains naturally bounded.

The direct benchmark still uses the explicitly labelled Phase 24 WASM-adapted profile, whereas PWA production settings may add user options and dictionary settings. Its RTF is therefore an engine-side reference under that profile, not an apples-to-apples subtraction from the PWA E2E RTF. The docs and artifact naming now preserve this distinction. Benchmark iterations also fail if effective options or the core workload counters (audio seconds, segments, embedding calls, cache hits) drift between runs, and missing counters are treated as errors rather than silently omitted.

No inference or recognition behavior was changed by these benchmark corrections.


## Correction to PCM cadence note (2026-12-17)

The preceding follow-up note incorrectly treated `AUDIO_SCRATCH_SAMPLES=16,000` as the normal PWA push size. It is only the maximum reusable scratch-buffer capacity. The actual fixed 16 kHz mono PWA path reads `blockFrames=8192` from AudioReader, and the streaming resampler emits that block cadence; `pushOutput` splits only when an output block exceeds the 16,000-sample capacity. Therefore the direct benchmark's 8,192-sample chunks were already correct for this fixture. The benchmark was corrected back to 8,192. Do not use the mistaken 16,000-sample revision for performance comparisons.

This correction is important: 8,192 is the observed chunk cadence for the fixed 16 kHz mono fixture, not a universal cadence for resampled stereo or other sample rates. For other formats, validate actual push-call distribution and submitted sample totals from the PWA artifact before selecting direct-benchmark chunking.

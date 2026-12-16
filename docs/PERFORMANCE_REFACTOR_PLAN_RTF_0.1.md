# ASR Performance Refactor Plan: RTF < 0.1

Date: 2026-12-15
Baseline commit: `d055b83f2e54574874878552e6369196a8803a0e`
Pinned engine: `0b1f30869fc7872712bdebd8fb6010e79851a5d9`
Scope: application-side WebAssembly/PWA integration and build configuration. The upstream `sherpa-embed-asr` repository remains read-only and must not be modified.

## 1. Goal and acceptance criteria

The hard performance goal is end-to-end file transcription **RTF < 0.1**:

`RTF = processing wall time / source audio duration`

For a 133-second input, total processing time must be below 13.3 seconds. The measured interval starts after the ASR engine is ready and includes file transfer, decoding, resampling, inference, diarization, flush, and app-side completion. Model download and one-time engine initialization are reported separately.

Performance improvements must not regress:
- Japanese transcript correctness and segment/timestamp ordering.
- Speaker diarization and voiceprint registration.
- Cancellation and recovery.
- Supported audio formats and video transcription.
- Bounded memory behavior and PWA offline operation.

No denoising is to be introduced. It was previously found to worsen recognition quality.

## 2. Measured baseline (before detailed instrumentation)

Source: GitHub Actions Chromium browser E2E log, run [49404619083](https://github.com/cocomohacomo/standalone_webassembly_asr/actions/runs/49404619083), commit `49b6d18`. The run used the PWA's streaming AudioReader path on a WAV file.

| Metric | Observed |
|---|---:|
| Source audio | 132.96 s |
| End-to-end file pipeline | 74,870.9 ms |
| End-to-end RTF | **0.51875** |
| Worker AudioReader pipeline | 74,848.7 ms |
| Engine ASR wall time | 23,635.5 ms |
| Engine diarization wall time | 16,067.3 ms |
| Engine punctuation wall time | 1.2 ms |
| PCM acknowledgement wait | 0 ms |
| PCM submitted | 564 blocks |
| AudioReader | WAV, 16 kHz, mono |
| Max PCM transport queue | 0 |
| Reported engine audio seconds | 138.59 s |

Important interpretation:
- PCM transport backpressure is not the observed bottleneck in this run (`pcmAckWaitMs=0`, `maxQueue=0`).
- ASR and diarization account for substantial runtime. Their reported wall times alone total about 39.7 s (about 0.30 relative to source duration) if treated as additive. The engine counters may overlap depending on implementation, so detailed stage timings must establish whether they are exclusive before using that sum as a hard lower bound.
- The worker's total is about 74.85 s, much higher than the ASR and diarization counters. The unaccounted interval is material and must be separated into AudioReader decode, VAD/feature/other engine work, resampling, PCM push, flush, and JS/Worker overhead.
- The previous metric `libraryFileMs` is the full app wait around the worker call, not decoder-only time. `libraryWorkerMs` is worker wall time. Neither is a decoder-only metric.
- This baseline is GitHub-hosted Chromium, not an Android physical-device benchmark.

## 3. Measurement instrumentation

The `perf/app-bottleneck-instrumentation` branch adds timing around:
1. Main-thread Blob-to-ArrayBuffer and Worker dispatch/response overhead.
2. Emscripten MEMFS input write.
3. AudioReader open.
4. AudioReader read/decode calls and call count.
5. Resampling/downmix.
6. PCM copy into WASM heap.
7. `wasm_asr_push_pcm` calls.
8. Cooperative Worker yields.
9. ASR flush.
10. Residual worker time not attributed to the above stages.
11. PCM push call count, submitted sample count, and per-call mean/p50/p95/max duration.
12. ASR event bridge count, event-type counts, and JS callback/postMessage bridge time.

The PCM push percentile sample is a deterministic-seeded reservoir sample capped at 2,048 entries; percentile values are estimates, while count, mean, and max are accumulated over every push. The event bridge timer covers the JavaScript callback and its Worker postMessage call only. It does not include the C++ UTF-8 conversion performed before entering the callback, nor does it measure ONNX Runtime internals. It is an attribution aid, not a complete native callback cost.

The Worker rejects engine-mutating commands while file transcription is active. This prevents a yielded file decode loop from interleaving microphone PCM, flush, speaker backfill, voiceprint mutation, or engine teardown against the same singleton WASM engine.

The E2E test requires finite, nonnegative stage timings and a nonzero AudioReader read count. This instrumentation is diagnostic only and does not change recognition options or audio output.

## 4. Refactor sequence

### P0: Establish reproducible measurements
- Complete CI for the instrumentation branch.
- Run the same fixture at least three times after one warm-up; report median, minimum, maximum, and spread.
- Keep the input byte-identical and record format, sample rate, channels, source duration, browser version, CPU/runtime, and engine revision.
- Add a second fixture for 44.1/48 kHz stereo to expose resampling/downmix cost.
- Add a long-duration fixture to check memory growth and throughput stability.
- Separate cold model/engine initialization from warm transcription.

Exit: a stage breakdown whose measured components reconcile with worker and end-to-end wall time within timer/measurement error.

### P1: Remove application integration overhead
Prioritize only stages shown to be material:
- If MEMFS write is material, investigate a bounded/streaming input path rather than copying the entire compressed file into WASM FS. Preserve AudioReader format support and cancellation.
- If AudioReader read is material, profile decoder format paths and block size. Benchmark 4K/16K/32K frames without sacrificing cancellation latency or end-of-stream validation.
- If resampling/downmix is material, benchmark the current JS resampler against a validated WASM/native path. Preserve anti-aliasing and channel-mix semantics; compare output against reference PCM.
- If cooperative yield is material, reduce yield frequency adaptively while retaining cancellation responsiveness. Do not remove cancellation checkpoints.
- If PCM push is material, measure its internal ASR/VAD contribution separately before changing chunk sizes or buffering.
- Avoid repeated allocations and unnecessary copies only where profiling proves they are hot.

Exit: application-only overhead is reduced and the same correctness/cancellation tests pass.


### P1 speed refactor: AudioReader block size
- Increased the AudioReader read block from 4,096 to 8,192 frames. At 16 kHz this changes the maximum interval between cooperative cancellation checkpoints from about 256 ms to about 512 ms, while halving read-loop/task hand-offs for a fixed-duration file.
- The decode buffer remains bounded: at the supported maximum of 64 channels, the allocation is 2 MiB (8,192 × 64 × 4 bytes). This is an intentional latency/memory trade-off and must be validated on the browser E2E and representative devices.
- Reuse the serialized engine-stats JSON for both the event and the metric delta instead of calling the native stats API and serializing it twice.
- Do not infer an RTF gain from the structural change. Compare repeated runs with identical input, engine SHA, browser, and build artifact; monitor cancellation latency and peak memory.

### P2: WASM runtime and build profile
- Verify generated module uses SIMD instructions and production Release flags; inspect final binary and Emscripten/ONNX Runtime build options.
- Benchmark the current single-thread SIMD profile first.
- Investigate threading only after checking GitHub Pages cross-origin isolation and SharedArrayBuffer availability. Do not enable pthreads based on a native benchmark; Pages hosting headers may prevent a threaded WASM runtime.
- Compare supported optimization/link-time options with identical model and test audio.
- Measure peak linear-memory size and memory growth, not only JS heap.

Exit: a reproducible build-profile comparison with no portability or PWA regressions.

### P3: Engine execution profile through app-owned configuration
- Capture the effective options dump and compare it against the intended low-latency configuration.
- Measure ASR-only, diarization-enabled, and diagnostic diarization-ablation runs separately. Ablation is for attribution only; production speaker functionality must remain enabled unless explicitly approved.
- Profile VAD, feature extraction, encoder/decoder/joiner, segmentation, speaker embedding, clustering, and finalization using existing engine statistics where available. Add app-owned timing hooks only where the C API exposes safe boundaries.
- Evaluate chunk size, candidate/path count, VAD settings, and diarization commit cadence one variable at a time.
- Keep transcription quality and speaker assignment quality as hard guardrails.

Exit: the largest inference cost centers and safe configuration changes are demonstrated with measured results.

### P4: Performance refactor and regression gates
- Implement the highest-impact changes as small, reversible units.
- Run the full existing browser E2E, PCM/resampler tests, WASM Japanese E2E, cancellation tests, speaker-model load test, and offline relaunch test.
- Add a dedicated benchmark report artifact with stage timings and RTF.
- Require RTF < 0.1 on the fixed reference workload for the final performance acceptance. Also report p50/p95 across repeated runs; a single best run is not acceptance.
- Repeat on a representative Android Chrome device. Report device, browser, power/thermal state, and memory.


### P3 experiment: diarization turn-cut probe cadence
- The pinned engine's `MaybeTurnCommit` calls `FindTurnCut` on the PCM-push path at the configured `turn_commit_interval_sec`. This work is not included in the published `diarization_wall_sec`, which times final `LabelSegment` calls.
- The previous WASM configuration requested a 0.5 s probe interval. Each probe scans the open utterance for pauses and may evaluate cached speaker embeddings. This is a plausible contributor to the measured gap between PCM-push wall time and the ASR / final-labeling counters.
- Experimental app-side default changed to 1.0 s. This does not disable diarization or alter the embedding model, thresholds, or final speaker-label path. It delays opportunities for early turn commits and must be checked for transcript continuity, speaker-boundary quality, cancellation, and memory.
- User-supplied `data.options` remains later in the option string and can override this default.
- Treat this as an experiment, not an accepted optimization, until the same fixed fixture is run repeatedly at 0.5 s and 1.0 s with transcript and speaker-label comparisons. If quality changes, revert.


## 5. Immediate diagnosis and priorities

Based on the baseline, do not start by tuning PCM queue size: the queue is empty and acknowledgement wait is zero. Do not start with punctuation: it is negligible. The first priority is to explain the approximately 35-second gap between worker wall time and the currently reported ASR/diarization/punctuation counters. The newly added stage instrumentation is intended to locate the application/AudioReader portion of that gap.

The second priority is the inference budget. The ASR and diarization counters are already large relative to the 13.3-second total budget for a 133-second file. Application-side cleanup alone is unlikely to deliver RTF < 0.1; the engine execution profile and model/configuration path will need evidence-based optimization as well.

## 6. Constraints

- Do not edit the upstream `sherpa-embed-asr` repository.
- Do not add denoising.
- Do not weaken tests or change the RTF definition to claim success.
- Do not trade away diarization, transcript quality, cancellation, format coverage, memory bounds, or offline behavior without explicit approval.
- Keep all benchmark comparisons tied to the exact app commit, pinned engine SHA, WASM build profile, fixture hash, and runtime environment.


## 2026-12-16 follow-up: direct library vs PWA isolation benchmark

A direct C-API benchmark was added at `tests/wasm-library-benchmark.cjs` and wired into the pinned-engine WASM workflow. It runs against the exact same 144.33-second looped WAV fixture created for the PWA browser E2E.

The benchmark deliberately bypasses:
- PWA main-thread file dispatch and Worker messaging;
- Emscripten AudioReader/MEMFS file input;
- JS streaming resampler and downmix;
- per-read cooperative Worker yields;
- UI event forwarding / `postMessage`.

It still uses the same built WASM binary, pinned sherpa-embed-asr and sherpa-onnx revisions, Zipformer INT8 model, VAD model, split CAM++ trunk/head, speaker embedding model, diarization enabled, and the PWA's effective core options including `turn_commit_interval_sec=1.0`. It feeds already-decoded 16 kHz mono PCM in 8,192-sample blocks. This is the observed push size for the fixed 16 kHz mono fixture; it is not the AudioReader read size. The PWA's AudioReader reads up to 8,192 source frames, then the streaming resampler determines the output block length, and the C API scratch buffer caps each individual push at 16,000 samples. The benchmark reports engine initialization separately, then push, flush, engine wall, RTF, and engine stats for at least three runs; the summary reports median/min/max. The JSON report is uploaded as a separate Actions artifact.

Interpretation:
- Direct-library RTF is the engine-side reference under the WASM build and GitHub-hosted runner. It is not a native desktop benchmark and not a phone benchmark.
- Compare direct-library `engineWallMs` against PWA `libraryPcmPushMs + libraryFlushMs`; their residual captures the remaining difference in callback bridge, exact chunk-tail behavior, and run-to-run noise.
- Compare PWA `libraryFileMs` against direct-library wall to quantify the additional AudioReader, resampling, MEMFS, scheduling, and event-forwarding path. Do not simply subtract all engine stats: `asr_wall_sec` and `diarization_wall_sec` are not guaranteed to be exclusive and do not include the turn-cut scan.
- The direct benchmark currently matches the observed PWA push size for this fixed 16 kHz mono fixture. The E2E artifact must still verify push-call count, submitted PCM sample count, engine `audio_sec`, segments, and embedding counts before comparing RTF. Do not generalize this cadence to resampled stereo or non-16 kHz input.
- The benchmark keeps diarization enabled. A future attribution-only ablation may be added as a separate explicitly labelled run, but must never replace the production benchmark or be used to justify disabling speaker functionality.

This isolates the largest current cost center without modifying upstream engine code. No speed gain is claimed until the direct and PWA measurements complete on the same workflow commit and the transcript/speaker outputs remain acceptable.


## 2026-12-16 configuration-parity correction

The initial direct-library benchmark and PWA worker both used
`turn_commit_interval_sec=1.0`, while the pinned library schema and Phase 24
reference configuration specify `0.5`. The 1.0-second value had not been
accepted through a controlled A/B run with transcript and speaker-boundary
comparison. It is therefore reverted to 0.5 in both the PWA worker and direct
benchmark until such evidence exists.

The WASM build is single-threaded SIMD128. Keep `parallel_workers=1` for this
runtime; the native Phase 24 value of 3 is not a valid drop-in setting for this
build. The benchmark and PWA now share the same turn-commit cadence and worker
count. Do not compare the previous 1.0-second measurements as if they were the
library's official 0.5-second reference configuration.

The next benchmark acceptance requires the JSON artifact to confirm the
effective options, at least three runs, matching segment/audio counters, and
quality checks on transcript and speaker labels. A performance-only win is
not accepted if speaker-boundary or transcript continuity degrades.


## 2026-12-16 Phase 24 official-parameter direct benchmark

The direct WASM C-API benchmark now runs the library's Phase 24 diarization
profile: segment finalization, trunk+share CAM++, 0.5 s turn-commit interval,
soft_cap=12, change_threshold=0.45, relabel_absorb_share=0.12, and
emit_partials=false. The WASM adapter in src/wasm_exports.cpp forcibly sets
parallel_workers=1; native Phase 24 uses 3 workers, so the direct WASM run is
explicitly labelled "phase24-official-wasm-adapted" and must not be presented
as a reproduction of the native Phase 24 RTF=0.163 result.

This profile is benchmark-only. The PWA production options are not silently
changed by this experiment. Consequently, this official-profile direct run
must not be compared numerically with the existing PWA E2E run unless the
effective options are first made identical. Report the effective option dump
and engine counters with the benchmark artifact.


## 2026-12-17: Thread-count benchmark correction

The experimental 1/2/4 thread sweep was invalid and must not be used as performance evidence. The benchmark passed `num_threads_asr` as a native option string, but the pinned library treats it as `AsrConfig::num_threads_asr`. The WASM adapter initializes this field to 1 and does not parse it from the native option string. The effective option dumps for all requested values therefore remained at one thread; the observed small RTF differences were run variance.

The checked-in Emscripten build also uses single-threaded SIMD128 flags and does not enable pthreads/shared memory. The benchmark now runs only a verified single-thread baseline, asserts `struct:num_threads_asr=1`, rejects an unknown-option report for this field, and records no requested-but-ineffective thread count.

Actual multi-core WASM execution is not a parameter tweak. It requires a coordinated change to the Emscripten and ONNX Runtime build, worker/shared-memory initialization, and production cross-origin isolation headers. The current GitHub Pages deployment path has not been shown to provide those requirements. Keep the single-thread build as the supported fallback until the hosting/runtime prerequisites are proven.

This correction resolves the invalid measurement, not the RTF target. RTF < 0.1 remains an open acceptance criterion. No upstream engine files were modified.

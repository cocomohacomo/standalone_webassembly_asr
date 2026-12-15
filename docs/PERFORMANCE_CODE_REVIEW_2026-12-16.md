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

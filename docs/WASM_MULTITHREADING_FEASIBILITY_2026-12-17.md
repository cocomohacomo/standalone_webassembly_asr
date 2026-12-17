# WASM Multi-threading Feasibility and Experiment Plan

Date: 2026-12-17
Base: `perf/app-bottleneck-instrumentation` at `a56747d94ea090e08368097b90cdc5fd7e2fbd39`; experiment branch: `perf/ort-threaded-build-experiment`
Scope: application repository and build-only ONNX Runtime dependency. The upstream `sherpa-embed-asr` repository remains read-only.

## Decision

Multi-threading is **technically buildable in principle**, but is not yet safe to enable in the production PWA. The current runtime is genuinely single-threaded. Do not change the production thread count or claim a speedup until a threaded ONNX Runtime archive, a pthread-enabled final WASM module, and a cross-origin-isolated deployed page have all been verified.

## Evidence collected

### Current dependency chain

The pinned sherpa-onnx revision is `17d5f144035fb35e13b787445fd3a0100998aa5a`. Its `cmake/onnxruntime-wasm-simd.cmake` downloads:

- `onnxruntime-wasm-static_lib-simd-1.28.2.zip`
- SHA-256 `88688849b67fed9ca0e9fb2bf92ce19a5def9e8c2c8c2df34eb235d25893232a`

This is a prebuilt static SIMD archive, not a source build configured with `--enable_wasm_threads`. The application CMake target and both build scripts currently omit `-pthread`, shared-memory linker settings, and a pthread worker pool. The adapter explicitly initializes `num_threads_asr=1` and `parallel_workers=1`.

Therefore changing only the application option string or `num_threads_asr` cannot activate multiple cores.

### Viable source-build route

The official ONNX Runtime v1.28.2 source build supports both:
- `--build_wasm_static_lib`: produces `libonnxruntime_webassembly.a` for a C/C++ application that links ORT into its own WASM module.
- `--enable_wasm_threads` and `--enable_wasm_simd`: build a threaded SIMD runtime.

References:
- https://onnxruntime.ai/docs/build/web.html
- https://github.com/microsoft/onnxruntime/blob/v1.28.2/cmake/adjust_global_compile_flags.cmake
- https://github.com/microsoft/onnxruntime/blob/v1.28.2/tools/ci_build/build.py

A source-built static archive can potentially replace the current prebuilt archive while preserving the C API integration. This still requires a clean ABI/header match with sherpa-onnx v1.28.2 and a successful full link.

**Important upstream build caveat:** ONNX Runtime v1.28.2's Emscripten compile-flags file appends `-flto` for Release builds, while the same block explicitly notes that LTO does not work for WebAssembly multi-threading (worker segfault). The experimental build must disable this LTO path in its isolated build checkout, or use an equivalent verified non-LTO optimized configuration. Do not ship a threaded Release artifact with this conflict unresolved.

## Hosting/runtime gate

A browser pthread build needs all of the following:
1. `SharedArrayBuffer` available.
2. `crossOriginIsolated === true`.
3. `WebAssembly.Memory({ initial, maximum, shared: true })` succeeds.
4. COOP/COEP response policy on the top-level document and compatible resource responses.
5. The page's Worker and the Emscripten pthread worker can start successfully.

The existing Pages service worker does not add COOP/COEP headers. GitHub Pages does not expose arbitrary response-header configuration through the repository's static artifact. A service-worker navigation-response experiment may be possible, but must be tested on the actual deployed Pages origin, including first-load and offline/relaunch behavior. A local test server with custom headers is not sufficient evidence.

A diagnostic Playwright probe is added in `tests/wasm-threading-capability.cjs`. It checks the deployed Pages origin before and after service-worker control and reports the browser's actual isolation/shared-memory capabilities. It is diagnostic-only and does not fail CI merely because Pages is not isolated.

## Experiment stages

### T0: Browser/hosting capability probe
- Run the Playwright probe against the production Pages URL.
- Record initial navigation, service-worker-controlled reload, `crossOriginIsolated`, `SharedArrayBuffer`, shared WebAssembly memory, and `navigator.hardwareConcurrency`.
- If the deployed origin cannot become isolated, stop the pthread production path until hosting changes are available.

### T1: Build a threaded ONNX Runtime archive
- Build ONNX Runtime source tag v1.28.2 using the same Emscripten SDK as the app.
- Use the static-library build plus WASM SIMD and threads.
- Resolve the v1.28.2 Release-LTO conflict explicitly and record the exact patch/build flags.
- Verify the archive contains atomics/threaded objects and that the headers match the pinned sherpa-onnx C API.
- Keep the existing single-thread archive as the fallback.

### T2: Link an isolated experimental WASM module
- Apply `-pthread` consistently to ORT, sherpa-onnx, the private engine adapter, and the final link.
- Configure shared memory, maximum memory, and a bounded pthread pool.
- Validate the Emscripten pthread worker through actual browser startup; do not assume a toolchain-specific worker filename or output path.
- Keep this as a separate experimental artifact; do not overwrite the production runtime.

### T3: Runtime configuration and correctness
- Set `AsrConfig::num_threads_asr` through the typed struct field, not an unknown native option string.
- Test worker startup, initialization, inference, cancellation, teardown/reinitialization, and offline relaunch.
- Compare transcript text, timestamps, speaker IDs/boundaries, and memory with the single-thread baseline.

### T4: Controlled performance comparison
- Same fixture bytes, engine revision, model hashes, browser, device, and effective options.
- Warm-up plus at least three measured iterations for 1, 2, and 4 threads (subject to hardware concurrency).
- Report median/min/max RTF, ASR time, diarization time, memory peak, CPU utilization where available, and thread startup overhead.
- Keep diarization enabled for the production acceptance benchmark.
- Accept a threaded profile only if it produces a repeatable improvement without recognition, diarization, cancellation, memory, or offline regressions.

## Current status

| Gate | Status |
|---|---|
| Confirm current build is single-threaded | Complete |
| Confirm a supported ORT source-build path exists | Complete |
| Probe production Pages isolation/shared memory | Added; CI result pending |
| Build threaded ORT static archive | Complete: Run #4 succeeded; archive artifact verified |
| Link pthread-enabled app module | Compile/link succeeded; post-build asset assertion fixed; rerun #50007126217 in progress |
| End-to-end correctness and performance A/B | Pending; 1/2/4-thread matrix added to CI |

### T1 implementation added on `perf/ort-threaded-build-experiment`

- `scripts/build-ort-wasm-threaded.sh` checks out ONNX Runtime `v1.28.2` in a disposable cache directory, initializes its submodules, and builds the static WebAssembly archive with SIMD and pthread support.
- The script patches only the temporary ONNX Runtime checkout. It removes the documented Emscripten Release `-flto` block because that upstream file explicitly warns that LTO can crash WebAssembly pthread workers. The patch is fail-closed: if the expected marker is missing or duplicated, the build stops.
- The build emits the archive, matching ONNX Runtime C/C++ headers, and a manifest containing source commit, Emscripten version, profile flags, and archive SHA-256.
- `.github/workflows/ort-threaded-build.yml` runs independently on the experiment branch and uploads the archive as a short-retention CI artifact. It does not touch `web/wasm/dist`, Pages deployment, or the existing single-threaded build.
- This stage proves that the threaded ORT static archive can be built. It does not by itself prove ABI compatibility or application runtime correctness.

The isolated ORT build completed in GitHub Actions [Run #4](https://github.com/cocomohacomo/standalone_webassembly_asr/actions/runs/49924699875), commit `c454ff1348ef67c5d69a98248faea2a267561f0d`. The uploaded artifact `onnxruntime-wasm-threaded-v1.28.2` contains a 100,750,220-byte static archive with SHA-256 `d2993930a34338921260601484c1405b69cb3ec0f78665adba1443bbdf51a05c`.

The first full-chain attempt (Run `49969271559`) built ORT and fetched the pinned private engine successfully, then stopped before sherpa-onnx configuration because the build scripts lacked executable permission (exit 126). This was a CI invocation error, not an ABI/compiler failure.

The next attempt (Run `49972357353`) built ORT, sherpa-onnx, the private engine, and the final application JS/WASM successfully. It then exited 1 at the workflow's final file assertion: the workflow assumed Emscripten must emit a file named `sherpa_embed_asr_wasm.worker.js`. The browser startup test had not yet run. This was an incorrect generated-file assumption, not a compiler or linker failure.

Commit `dcdb861610a5f7c4c5abb3b324c963f6f4e3b644` removes that guessed filename assertion and delegates pthread-worker validation to the COOP/COEP browser smoke test. A follow-up review caught and corrected a shell line-continuation escaping error in the diagnostic `find` command in commit `96699ef56bbadab9b13d6e46a05983b69d4c7a6e`. The corrected workflow is [Run `50007257681`](https://github.com/cocomohacomo/standalone_webassembly_asr/actions/runs/50007257681), now queued/running.

The integration pipeline rebuilds pinned sherpa-onnx against the source-built threaded archive, compiles the application adapter with `-pthread`, and then tests actual worker startup in a COOP/COEP-isolated browser. A 1/2/4-thread direct-library benchmark matrix compares RTF, workload counters, and transcript/speaker event signatures. Runtime and benchmark checks remain pending.

The current production profile remains single-threaded SIMD128. RTF < 0.1 remains unmet. GitHub Pages and main have not been changed, and no upstream `sherpa-embed-asr` files are changed.

# Emscripten build

The build compiles the pinned sherpa-onnx C API and its ONNX Runtime WebAssembly
static dependency set, then links the private sherpa-embed-asr core into one
browser module.

## Build

```bash
./scripts/clone-engine.sh
./scripts/build-sherpa-onnx-wasm.sh
SHERPA_ONNX_ROOT="$PWD/.cache/sherpa-onnx-wasm" ./scripts/build-wasm.sh
```

sherpa-onnx is pinned to
`17d5f144035fb35e13b787445fd3a0100998aa5a`. Its upstream CMake selects the
ONNX Runtime WASM SIMD static package v1.28.2 and verifies its SHA-256
(`88688849b67fed9ca0e9fb2bf92ce19a5def9e8c2c8c2df34eb235d25893232a`).
The demo ASR target is disabled; the reusable C API archive and static
dependencies are installed under `.cache/sherpa-onnx-wasm`.

The private engine source is copied into the build tree and its native shared
target is adapted to a static target there. The upstream private repository
is never modified. The final target links the engine archive and every
installed sherpa-onnx/ONNX Runtime static archive. Missing C API libraries
now fail CMake configuration instead of silently producing an ASR-less build.

## Browser Worker protocol

`web/wasm/asr-worker.js` owns the module, model filesystem and ASR engine.

- `init`: pass `wasmJsUrl`, `wasmBaseUrl`, `modelRoot`, `modelFiles`
  (each `{ url, path }`) and `vadModelPath`. Model files are fetched in the
  Worker and written into Emscripten's virtual filesystem.
- `audio`: transfer mono 16 kHz Float32 PCM samples normalized to [-1, 1].
- `flush`: finish the current stream.
- `close`: release the engine.
- `asr-event`: emitted with event type, text, speaker and timestamps from the
  native C API callback.

The WASM profile compiles the sherpa-onnx archives, engine core, and final module with
Emscripten SIMD128 (`-msimd128`). The worker uses segment-level finalization
(`asr_unit=segment`) for the diarized streaming path. It keeps
`parallel_workers=1`: this GitHub Pages build does not enable pthreads /
SharedArrayBuffer, so the native Phase 24 multi-worker overlap cannot be enabled
safely here. The optional CAM++ trunk backend is also not compiled in this build. Speaker-only backfill explicitly selects the standard
sherpa-onnx CAM++ embedding extractor (`embed_backend="host"`) using the
unsplit model already listed in `MODEL_FILES`. It disables overlap/aizuchi
segmentation for this path, so the pyannote segmentation model and optional
punctuation weights are not required. The backfill keeps one native
`OnlineSpeakerClusterer` alive for the whole transcript pass, receives only
the PCM window for each existing utterance plus 120 ms context, and attaches
speaker IDs to the existing chunks without rerunning ASR or changing their
text/timestamps. The settings UI's expected speaker count is passed as
`DiarizationOptions.expected_speakers` (a clustering prior, not a hard cap).

The AudioWorklet-to-Worker stream is credit-based: at most four PCM blocks are
in flight and at most fifty are queued. Worker errors acknowledge their
sequence so a failed inference cannot leave the Worklet permanently blocked.

## Validation status

The Emscripten build, Pages artifact validation, upload, and deployment passed
in workflow run `45908755308` with the license-audited engine revision
`294fa2c06f72f01d2dc5345a5cf42a56903fb830`. The `github-pages` artifact was
created successfully (4,520,597 bytes).
A Japanese model/audio fixture E2E test, browser microphone-to-transcript test,
and offline first-load test remain required before claiming recognition works
end-to-end. Do not substitute mock output for real model inference.

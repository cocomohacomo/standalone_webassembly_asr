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
Emscripten SIMD128 (`-msimd128`). The pinned engine's CAM++ trunk implementation is
now compiled as well. The streaming worker requests segment finalization,
trunk embedding with trunk-share, ASR/diarization overlap, and a 0.5-second
turn-commit interval. If the split CAM++ files are absent, the library retains
its documented host-extractor fallback; the existing unsplit CAM++ model is
still used for speaker-only backfill.

All supported browser builds use a single-threaded SIMD128 runtime and
`parallel_workers=1`. This is an intentional dependency boundary, not merely a
GitHub Pages hosting limitation: the pinned sherpa-onnx revision downloads a
prebuilt single-threaded ONNX Runtime WASM archive, which cannot be linked into
an Emscripten shared-memory module. The upstream sherpa-onnx project also
removed its WASM pthread profile because it added complexity without a
sufficient speed benefit. Do not add `-pthread` only at the final adapter
layer; every static dependency would need a compatible atomics/bulk-memory
build, and the pinned ONNX Runtime archive is not built that way.

Speaker-only backfill explicitly selects the standard sherpa-onnx CAM++
embedding extractor (`embed_backend="host"`) using the unsplit model already
listed in `MODEL_FILES`. It disables overlap/aizuchi segmentation for this
path, so the pyannote segmentation model and optional punctuation weights are
not required. The backfill keeps one native `OnlineSpeakerClusterer` alive
for the whole transcript pass, receives only the PCM window for each existing
utterance plus 120 ms context, and attaches speaker IDs to existing chunks
without rerunning ASR or changing text/timestamps. The expected speaker count
remains a clustering prior, not a hard cap.

The Pages build generates the split CAM++ files from the pinned, SHA-256-verified
unsplit model using the pinned engine's `split_campplus_trunk.py`. It checks
full-vs-split embedding parity with ONNX Runtime, validates both ONNX graphs,
writes `models/SHA256SUMS`, and publishes all three model files. The app loads
the split files into the WASM filesystem and persistent model cache. Both the
streaming diarization path and speaker-only backfill select the trunk backend;
the unsplit model remains the explicit fallback if the optimized pair cannot
be loaded.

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


## Incremental audio-file decoding

The pinned engine exposes `asr_audio_reader_open/read/status/close`. The WASM adapter
exports a narrow wrapper and the dedicated Worker uses it for supported audio files.
Decoded audio is downmixed and streamed through a windowed-sinc FIR downsampler and linear upsampler into the
16 kHz ASR input buffer. PCM memory is bounded to one decoder block plus the reusable
ASR scratch buffer; the first ten seconds are retained for speaker enrollment. The app caps this direct-file path at 64 MiB compressed input to bound peak mobile memory; larger files retain the existing low-memory playback path.

WAV, W64, RF64, AIFF, FLAC, MP3, Ogg Vorbis and CAF are handled by the bundled
portable decoders when recognized by the library. Formats requiring the Windows OS
decoder (M4A/AAC/WMA) and unsupported containers fall back to the browser media path.
Video decoding remains browser-owned so source-media timestamps and the existing
backpressure-controlled PCM transport remain intact.

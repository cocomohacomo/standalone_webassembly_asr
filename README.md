# Standalone WebAssembly ASR

A mobile-first, installable PWA prototype for offline-first speech transcription.

## Current prototype

- Mobile-first recorder UI
- Local microphone recording via MediaRecorder
- Playback and audio download
- Editable transcription notes
- Copy and TXT export
- Local history (localStorage)
- PWA manifest, install prompt, and versioned Service Worker app-shell caching
- No audio upload or remote inference

**ASR integration status:** the actual engine source is fetched read-only at a pinned commit into
`vendor/sherpa-embed-asr` (ignored by this repository). The Actions check verifies access and
the exact revision. The application-owned Emscripten static-core build configuration is in
[`wasm/`](wasm/README.md); it adapts a build-directory copy only and never changes the upstream
repository. The browser WASM module, Worker protocol, and model-loading path are now present. The Pages workflow builds the real WASM artifact and validates the published app shell; full browser microphone-to-transcript E2E and offline first-load still require separate verification.

## Private engine checkout

Register a fine-grained, read-only token as the repository Actions secret `GH_TOKEN`.
It needs Contents: Read access to the private `sherpa-embed-asr` repository. The
[`Verify private ASR engine checkout`](.github/workflows/engine-source-check.yml) workflow fetches
and verifies the pinned SHA. See [engine integration](engine/README.md).

## Emscripten core build

See [WASM build prerequisites and current boundary](wasm/README.md). The build produces the browser WASM runtime with the pinned engine CAM++ trunk path enabled. The Pages workflow generates and verifies the split CAM++ model pair, packages the runtime and model assets, and runs the browser/audio validation jobs before deployment.

## Deploy to GitHub Pages

1. In GitHub, open **Settings → Pages**.
2. Set **Build and deployment → Source** to **GitHub Actions**.
3. Push to `main`. `.github/workflows/pages.yml` validates the static app shell, uploads it as a Pages artifact, and deploys it.
4. The workflow deliberately skips `actions/configure-pages` because this is a static site and that action requires a Pages-site configuration API call that is unnecessary for packaging the artifact.

## Install on Android

1. Open the deployed site in Chrome over HTTPS.
2. Use the in-app **アプリをインストール** prompt when Chrome exposes it, or Chrome's menu → **Install app**.
3. Launch from the home screen while online.
4. Start recording once and allow the complete ASR/VAD/CAM++ model preparation to finish. Wait for “全6モデルを端末内に保存しました” and “日本語音声認識・話者識別の準備完了”.
5. Close and relaunch the installed app in airplane mode. The Service Worker supplies the app/WASM runtime and IndexedDB supplies the verified model files.
6. Test recording and transcription in airplane mode.

The app shell and compiled WASM runtime are precached by the Service Worker. On the first online ASR initialization, all six model assets are downloaded, SHA-256 checked when a pinned digest is available, hashed, and persisted in IndexedDB. Later ASR initialization reads and re-hashes the local IndexedDB copies before any network access. Complete the first model preparation while online, wait for the app to report that all models are stored, then relaunch in airplane mode. Microphone recording still requires a secure context and user permission. Browser storage can be evicted by the OS; the app requests persistent storage but the browser may deny it. If storage is cleared, the models must be prepared again online.

## Roadmap

1. Build and pin the sherpa-onnx Emscripten C API dependency.
2. Complete the C ABI-to-WASM exports and browser-safe streaming interface.
3. Persist verified model assets in IndexedDB and precache the WASM runtime for offline startup.
4. Validate recognition correctness, memory, latency, storage eviction recovery, and Android Chrome behavior on real devices.


## License and model notices

The application and ASR engine have separate license scopes. The embedded
`sherpa-embed-asr` engine is MIT-licensed at pinned revision
`0b1f30869fc7872712bdebd8fb6010e79851a5d9`. Its bundled sherpa-onnx and ONNX
Runtime dependencies retain their own Apache-2.0 / MIT terms and notices.
The copied upstream notices and license texts are in [licenses/](licenses/).
Model artifacts have separate terms documented in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The Pages artifact publishes these notices under `/licenses/` as well as the
model notice at `/THIRD_PARTY_NOTICES.md`. The application repository's own
`LICENSE` does not replace any third-party license.


## Shared browser and system audio transcription

The recorder supports microphone input and shared browser/window/display audio
through a source-adapter boundary. Choose the shared-audio input in settings,
start capture, then select a browser tab, application window, or entire display
in the browser picker. On supported desktop Chromium/OS combinations, enable
the offered tab/window/system-audio option. The app sends only selected audio
tracks to ASR and MediaRecorder; the required display video track is never
connected to the recognition graph.

The shared-audio source feeds the same mono 16 kHz PCM AudioWorklet and WASM
Worker protocol as microphone input. Model loading, recognition, transcript
handling, and local storage remain shared.

## Transcript interaction

The transcript defaults to a read-only view mode so text can be selected on mobile without opening the on-screen keyboard. The two matching icon-only fixed toggles switch playback mode and edit mode independently. In playback mode, tapping transcript text plays the recognized chunk at that exact text position. A subsequent rapid tap cancels the pending/current chunk and starts the newly tapped chunk. Merely moving the caret or selecting text does not trigger playback. In edit mode, transcript text remains editable; in view mode it is read-only so text can be selected without opening the mobile keyboard. Finalized utterances are inserted at the configured top or bottom position, and insertion preserves the current page scroll position. In Settings, select a transcript range, choose a registered speaker, and assign that speaker to every recognized segment intersecting the selection.

**Important platform boundary:** getDisplayMedia support and audio availability
are controlled by the browser and OS. The browser may return no audio track
even when audio was requested. Android Chrome/PWA does not provide a supported
way for this web app to capture arbitrary audio from other Android apps.
Capturing other apps on Android requires a native Android host using
MediaProjection plus AudioPlaybackCapture (Android 10/API 29 or later).
Android also restricts capture by playback usage, source-app capture policy,
manifest opt-in, and user profile. Some apps deliberately block capture.
Setting the phone's speaker/media volume to zero is different from muting the
source app: this implementation does not change either setting, and zero-volume
capture must be verified on each supported browser/OS path rather than assumed.


### Streaming audio decoding

The application pins sherpa-embed-asr `0b1f308` and uses its block-based audio reader for supported audio files up to 64 MiB; larger files use the existing low-memory browser playback route. The Worker downmixes/resamples incrementally to 16 kHz, preserving the bounded PCM path and first-ten-second speaker enrollment buffer. Browser decoding remains the fallback for unsupported formats and the source for video audio.

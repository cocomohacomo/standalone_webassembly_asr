# Model assets

The runtime is now local-first: it requests these repository-relative assets and temporarily falls back to the upstream Hugging Face URLs until the LFS objects are committed.

Expected layout after the Pages build:

```
models/
  SHA256SUMS
  3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx
  campplus_split/
    campplus_trunk.onnx
    campplus_head.onnx
  ja/
    tokens.txt
    encoder-epoch-99-avg-1.int8.onnx
    decoder-epoch-99-avg-1.onnx
    joiner-epoch-99-avg-1.onnx
  silero_vad.onnx
```

The Pages workflow downloads the immutable CAM++ model revision
`8be2a75c9ed7a590538b268e46fbb65e1aa9d208`, verifies its published SHA-256
and byte size, then runs the pinned engine's `scripts/split_campplus_trunk.py`.
The split step performs full-vs-split ONNX Runtime parity checks on deterministic
80-bin fbank input, runs ONNX checker on both outputs, and generates
`SHA256SUMS` from the actual model bytes. The generated assets are published
with Pages and cached by the worker for subsequent offline use.

The Japanese ASR model files remain remote-first unless their verified LFS
objects are present. Never create checksums from LFS pointer text.

See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) for model provenance and redistribution terms, and [ASR third-party notices](../licenses/ASR-THIRD_PARTY_NOTICES.md) for the embedded engine.

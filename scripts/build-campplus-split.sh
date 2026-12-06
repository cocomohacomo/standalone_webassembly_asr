#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS="${ROOT}/models"
MODEL_NAME="3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
MODEL="${MODELS}/${MODEL_NAME}"
MODEL_URL="https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/8be2a75c9ed7a590538b268e46fbb65e1aa9d208/${MODEL_NAME}"
EXPECTED_SHA256="f682b514c05d947ee3fa91cd6ec6c5c7543479a128373fa29b1faedccd21fd11"
EXPECTED_BYTES="28281138"
ENGINE_SCRIPT="${ROOT}/vendor/sherpa-embed-asr/scripts/split_campplus_trunk.py"
OUT="${MODELS}/campplus_split"

mkdir -p "${MODELS}"
if [[ ! -s "${MODEL}" ]]; then
  curl --fail --location --retry 3 --retry-all-errors "${MODEL_URL}" -o "${MODEL}.download"
  mv "${MODEL}.download" "${MODEL}"
fi
actual_sha="$(sha256sum "${MODEL}" | awk '{print $1}')"
actual_bytes="$(stat -c '%s' "${MODEL}")"
if [[ "${actual_sha}" != "${EXPECTED_SHA256}" || "${actual_bytes}" != "${EXPECTED_BYTES}" ]]; then
  echo "CAM++ source model integrity mismatch: sha256=${actual_sha} bytes=${actual_bytes}" >&2
  exit 10
fi

test -s "${ENGINE_SCRIPT}" || { echo "Pinned upstream split script missing: ${ENGINE_SCRIPT}" >&2; exit 11; }
python3 "${ENGINE_SCRIPT}" --model "${MODEL}" --out-dir "${OUT}" --check
test -s "${OUT}/campplus_trunk.onnx"
test -s "${OUT}/campplus_head.onnx"

python3 - "${OUT}" <<'PY'
import sys
from pathlib import Path
import onnx

root = Path(sys.argv[1])
for name in ("campplus_trunk.onnx", "campplus_head.onnx"):
    path = root / name
    model = onnx.load(str(path), load_external_data=True)
    # ONNX Extractor can omit inferred shape metadata on newly-created graph
    # inputs. Re-run shape inference on each partition before strict checking.
    model = onnx.shape_inference.infer_shapes(model, strict_mode=True, data_prop=True)
    onnx.save(model, str(path))
    onnx.checker.check_model(model, full_check=True)
    assert path.stat().st_size > 1024, f"unexpectedly small split model: {path}"
    missing = [
        value.name for value in (*model.graph.input, *model.graph.output, *model.graph.value_info)
        if value.type.HasField("tensor_type") and not value.type.tensor_type.HasField("shape")
    ]
    assert not missing, f"ONNX values missing shape metadata in {path.name}: {missing}"
    print(f"validated {path}: {path.stat().st_size} bytes")
PY

(
  cd "${MODELS}"
  sha256sum "${MODEL_NAME}" \
    campplus_split/campplus_trunk.onnx \
    campplus_split/campplus_head.onnx > SHA256SUMS
  sha256sum -c SHA256SUMS
)
echo "CAM++ split models generated and parity-checked."

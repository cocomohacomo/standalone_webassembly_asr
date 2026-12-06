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

python3 - "${OUT}" "${MODEL}" <<'PY'
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort

root = Path(sys.argv[1])
source_path = Path(sys.argv[2])
trunk_path = root / "campplus_trunk.onnx"
head_path = root / "campplus_head.onnx"

def set_shape(value_info, shape, time_axis=None):
    tensor = value_info.type.tensor_type
    tensor.elem_type = onnx.TensorProto.FLOAT
    tensor.shape.Clear()
    for index, size in enumerate(shape):
        dim = tensor.shape.dim.add()
        if index == time_axis:
            dim.dim_param = "num_frames"
        else:
            dim.dim_value = int(size)

def remove_unshaped_value_info(model):
    kept = [
        value for value in model.graph.value_info
        if not value.type.HasField("tensor_type")
        or value.type.tensor_type.HasField("shape")
    ]
    del model.graph.value_info[:]
    model.graph.value_info.extend(kept)

# Use ORT to obtain the actual intermediate tensor rank/dimensions, rather
# than guessing the CAM++ channel count. Only the time axis remains dynamic.
frames = np.zeros((1, 200, 80), dtype=np.float32)
trunk_model = onnx.load(str(trunk_path), load_external_data=True)
head_model = onnx.load(str(head_path), load_external_data=True)
trunk_session = ort.InferenceSession(str(trunk_path), providers=["CPUExecutionProvider"])
trunk_input = trunk_session.get_inputs()[0].name
trunk_output = trunk_session.get_outputs()[0].name
features = trunk_session.run([trunk_output], {trunk_input: frames})[0]
assert features.ndim == 3 and features.shape[0] == 1, f"unexpected trunk feature shape: {features.shape}"

head_session = ort.InferenceSession(str(head_path), providers=["CPUExecutionProvider"])
head_input = head_session.get_inputs()[0].name
head_output = head_session.get_outputs()[0].name
embedding = head_session.run([head_output], {head_input: features})[0]
assert embedding.shape == (1, 192), f"unexpected CAM++ embedding shape: {embedding.shape}"

set_shape(trunk_model.graph.input[0], (1, 200, 80), time_axis=1)
set_shape(trunk_model.graph.output[0], features.shape, time_axis=1)
set_shape(head_model.graph.input[0], features.shape, time_axis=1)
set_shape(head_model.graph.output[0], embedding.shape)
remove_unshaped_value_info(trunk_model)
remove_unshaped_value_info(head_model)

for model, path in ((trunk_model, trunk_path), (head_model, head_path)):
    onnx.checker.check_model(model, full_check=True)
    onnx.save(model, str(path))
    assert path.stat().st_size > 1024, f"unexpectedly small split model: {path}"
    print(f"validated {path}: {path.stat().st_size} bytes")

# Final numerical parity check against the original model after metadata repair.
source_session = ort.InferenceSession(str(source_path), providers=["CPUExecutionProvider"])
trunk_session = ort.InferenceSession(str(trunk_path), providers=["CPUExecutionProvider"])
head_session = ort.InferenceSession(str(head_path), providers=["CPUExecutionProvider"])
source_input = source_session.get_inputs()[0].name
trunk_input = trunk_session.get_inputs()[0].name
trunk_output = trunk_session.get_outputs()[0].name
head_input = head_session.get_inputs()[0].name
rng = np.random.default_rng(0)
test_frames = rng.standard_normal((1, 200, 80), dtype=np.float32)
full_embedding = source_session.run(None, {source_input: test_frames})[0]
trunk_features = trunk_session.run([trunk_output], {trunk_input: test_frames})[0]
split_embedding = head_session.run(None, {head_input: trunk_features})[0]
max_error = float(np.max(np.abs(full_embedding - split_embedding)))
print(f"post-validation max|full-split|={max_error:.3e} shape={split_embedding.shape}")
if max_error > 1e-4:
    raise SystemExit(f"post-validation parity failed: {max_error}")
PY
(
  cd "${MODELS}"
  sha256sum "${MODEL_NAME}" \
    campplus_split/campplus_trunk.onnx \
    campplus_split/campplus_head.onnx > SHA256SUMS
  sha256sum -c SHA256SUMS
  cat SHA256SUMS
)
echo "CAM++ split models generated and parity-checked."

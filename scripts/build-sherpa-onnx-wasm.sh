#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SHERPA_REPO="${SHERPA_ONNX_REPO_DIR:-${ROOT}/.cache/sherpa-onnx}"
SHERPA_ONNX_REF="17d5f144035fb35e13b787445fd3a0100998aa5a"
BUILD_DIR="${SHERPA_ONNX_BUILD_DIR:-${ROOT}/.cache/build-sherpa-onnx-wasm}"
PREFIX="${SHERPA_ONNX_ROOT:-${ROOT}/.cache/sherpa-onnx-wasm}"

command -v emcmake >/dev/null 2>&1 || { echo "emcmake not found; activate emsdk first" >&2; exit 2; }
command -v git >/dev/null 2>&1 || { echo "git is required" >&2; exit 2; }

if [[ ! -d "${SHERPA_REPO}/.git" ]]; then
  mkdir -p "$(dirname "${SHERPA_REPO}")"
  git clone --filter=blob:none https://github.com/k2-fsa/sherpa-onnx.git "${SHERPA_REPO}"
fi
git -C "${SHERPA_REPO}" fetch --depth=1 origin "${SHERPA_ONNX_REF}"
git -C "${SHERPA_REPO}" checkout --detach FETCH_HEAD
actual="$(git -C "${SHERPA_REPO}" rev-parse HEAD)"
test "${actual}" = "${SHERPA_ONNX_REF}"

WASM_THREADS="${WASM_THREADS:-0}"
THREAD_FLAGS=""
if [[ "${WASM_THREADS}" == "1" ]]; then
  ORT_PACKAGE="${ONNXRUNTIME_WASM_PACKAGE:?Set ONNXRUNTIME_WASM_PACKAGE to the threaded ORT package ZIP}"
  test -s "${ORT_PACKAGE}"
  local_package="${SHERPA_REPO}/onnxruntime-wasm-static_lib-simd-1.28.2.zip"
  cp "${ORT_PACKAGE}" "${local_package}"
  original_hash="88688849b67fed9ca0e9fb2bf92ce19a5def9e8c2c8c2df34eb235d25893232a"
  package_hash="$(sha256sum "${local_package}" | awk '{print $1}')"
  python3 - "${SHERPA_REPO}/cmake/onnxruntime-wasm-simd.cmake" "${original_hash}" "${package_hash}" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
original, replacement = sys.argv[2:4]
text = path.read_text()
if text.count(original) != 1:
    raise SystemExit("Pinned sherpa-onnx ORT package hash changed; refusing an unsafe patch")
path.write_text(text.replace(original, replacement))
PY
  THREAD_FLAGS="-pthread"
fi

# This builds the real sherpa-onnx C API and its ONNX Runtime WebAssembly
# static dependency set. WASM_ASR is intentionally OFF: we need the reusable
# C API archive, not sherpa-onnx's demo application or its bundled demo model.
export SHERPA_ONNX_IS_USING_BUILD_WASM_SH=ON
emcmake cmake -S "${SHERPA_REPO}" -B "${BUILD_DIR}" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_FLAGS_RELEASE="-O3 -DNDEBUG -msimd128 ${THREAD_FLAGS}" \
  -DCMAKE_CXX_FLAGS_RELEASE="-O3 -DNDEBUG -msimd128 ${THREAD_FLAGS}" \
  -DCMAKE_INSTALL_PREFIX="${PREFIX}" \
  -DBUILD_SHARED_LIBS=OFF \
  -DSHERPA_ONNX_ENABLE_PYTHON=OFF \
  -DSHERPA_ONNX_ENABLE_TESTS=OFF \
  -DSHERPA_ONNX_ENABLE_CHECK=OFF \
  -DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF \
  -DSHERPA_ONNX_ENABLE_JNI=OFF \
  -DSHERPA_ONNX_ENABLE_C_API=ON \
  -DSHERPA_ONNX_ENABLE_TTS=OFF \
  -DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF \
  -DSHERPA_ONNX_ENABLE_GPU=OFF \
  -DSHERPA_ONNX_ENABLE_WASM=ON \
  -DSHERPA_ONNX_ENABLE_WASM_ASR=OFF \
  -DSHERPA_ONNX_ENABLE_BINARY=OFF \
  -DSHERPA_ONNX_LINK_LIBSTDCPP_STATICALLY=OFF
cmake --build "${BUILD_DIR}" --target sherpa-onnx-c-api sherpa-onnx-cxx-api --parallel "${BUILD_JOBS:-2}"
cmake --install "${BUILD_DIR}"

test -f "${PREFIX}/include/sherpa-onnx/c-api/c-api.h"
test -f "${PREFIX}/lib/libsherpa-onnx-c-api.a"
test -n "$(find "${PREFIX}/lib" -maxdepth 1 -name 'lib*.a' -print -quit)"
echo "sherpa-onnx C API installed: ${PREFIX}"
echo "Pinned sherpa-onnx revision: ${actual}"
if [[ "${WASM_THREADS}" == "1" ]]; then
  echo "WASM profile: threaded SIMD128 (-pthread, source-built ONNX Runtime)"
else
  echo "WASM profile: single-threaded SIMD128 (pinned upstream ONNX Runtime archive)"
fi

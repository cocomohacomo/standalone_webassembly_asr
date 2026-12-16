#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ORT_REF="v1.28.2"
ORT_DIR="${ORT_SOURCE_DIR:-${ROOT}/.cache/onnxruntime-threaded}"
BUILD_DIR="${ORT_BUILD_DIR:-${ROOT}/.cache/onnxruntime-threaded-build}"
OUT_DIR="${ORT_ARTIFACT_DIR:-${ROOT}/.cache/onnxruntime-threaded-artifact}"
JOBS="${BUILD_JOBS:-2}"

command -v git >/dev/null
command -v python3 >/dev/null
command -v emcc >/dev/null
command -v emcmake >/dev/null
command -v cmake >/dev/null

if [[ ! -d "${ORT_DIR}/.git" ]]; then
  mkdir -p "$(dirname "${ORT_DIR}")"
  git clone --depth 1 --branch "${ORT_REF}" --recurse-submodules https://github.com/microsoft/onnxruntime.git "${ORT_DIR}"
fi
git -C "${ORT_DIR}" fetch --depth 1 origin "refs/tags/${ORT_REF}:refs/tags/${ORT_REF}"
git -C "${ORT_DIR}" checkout --detach "${ORT_REF}"
git -C "${ORT_DIR}" submodule update --init --recursive
actual="$(git -C "${ORT_DIR}" rev-parse HEAD)"
test -n "${actual}"

# ORT v1.28.2 explicitly documents that Emscripten LTO breaks pthread workers.
# Patch only this disposable ORT checkout, and fail closed if the expected
# upstream block changes. No source in sherpa-embed-asr is touched.
python3 - "${ORT_DIR}/cmake/adjust_global_compile_flags.cmake" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
old = '''    # Enable LTO for release single-thread build
    if (NOT CMAKE_BUILD_TYPE STREQUAL "Debug")
      # NOTES:
      # (1) LTO does not work for WebAssembly multi-thread. (segment fault in worker)
      # (2) "-flto=thin" does not work correctly for wasm-ld.
      #     we don't set onnxruntime_ENABLE_LTO because it appends flag "-flto=thin"
      #     instead, we manually set CMAKE_CXX_FLAGS "-flto"
      string(APPEND CMAKE_C_FLAGS " -flto")
      string(APPEND CMAKE_CXX_FLAGS " -flto")
    endif()
'''
if text.count(old) != 1:
    raise SystemExit("Expected exactly one documented Emscripten LTO block; refusing an unverified patch")
replacement = '''    # Threaded experiment: deliberately omit -flto because ORT documents
    # that Emscripten LTO can segfault in WebAssembly pthread workers.
'''
path.write_text(text.replace(old, replacement))
PY

grep -n -A3 -B2 "Threaded experiment" "${ORT_DIR}/cmake/adjust_global_compile_flags.cmake"
if grep -nE 'string\(APPEND CMAKE_(C|CXX)_FLAGS " -flto"' "${ORT_DIR}/cmake/adjust_global_compile_flags.cmake"; then
  echo "Unexpected Emscripten -flto flag remains" >&2
  exit 10
fi

mkdir -p "${OUT_DIR}"
python3 "${ORT_DIR}/tools/ci_build/build.py" \
  --build_wasm \
  --build_wasm_static_lib \
  --enable_wasm_threads \
  --enable_wasm_simd \
  --skip_tests \
  --config Release \
  --parallel "${JOBS}" \
  --build_dir "${BUILD_DIR}" \
  --cmake_extra_defines onnxruntime_BUILD_UNIT_TESTS=OFF

mapfile -t archives < <(find "${BUILD_DIR}" -type f -name 'libonnxruntime_webassembly.a' -print)
if [[ "${#archives[@]}" -ne 1 ]]; then
  printf 'Expected exactly one libonnxruntime_webassembly.a, found %s\n' "${#archives[@]}" >&2
  printf '%s\n' "${archives[@]}" >&2
  exit 11
fi
archive="${archives[0]}"
cp "${archive}" "${OUT_DIR}/libonnxruntime_webassembly.a"
cp "${ORT_DIR}/include/onnxruntime/core/session/onnxruntime_c_api.h" "${OUT_DIR}/"
cp "${ORT_DIR}/include/onnxruntime/core/session/onnxruntime_cxx_api.h" "${OUT_DIR}/"

{
  echo "ort_ref=${ORT_REF}"
  echo "ort_commit=${actual}"
  echo "emscripten_version=$(emcc --version | head -n 1)"
  echo "build_profile=Release"
  echo "wasm_simd=ON"
  echo "wasm_threads=ON"
  echo "wasm_static_lib=ON"
  echo "wasm_lto=OFF (upstream documented pthread incompatibility)"
  echo "archive_sha256=$(sha256sum "${OUT_DIR}/libonnxruntime_webassembly.a" | awk '{print $1}')"
  echo "archive_source=${archive}"
} > "${OUT_DIR}/BUILD-MANIFEST.txt"
cat "${OUT_DIR}/BUILD-MANIFEST.txt"

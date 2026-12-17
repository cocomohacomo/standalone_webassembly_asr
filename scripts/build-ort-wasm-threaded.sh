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
python3 -m pip install --disable-pip-version-check -r "${ORT_DIR}/tools/ci_build/github/linux/python/requirements.txt"
actual="$(git -C "${ORT_DIR}" rev-parse HEAD)"
test -n "${actual}"

# Patch only the disposable ONNX Runtime checkout. The upstream file documents
# that Emscripten LTO can segfault in pthread workers. Fail closed on drift.
python3 - "${ORT_DIR}/cmake/adjust_global_compile_flags.cmake" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
lines = path.read_text().splitlines()
marker = "# Enable LTO for release single-thread build"
matches = [i for i, line in enumerate(lines) if line.strip() == marker]
if len(matches) != 1:
    raise SystemExit(f"Expected one Emscripten LTO marker, found {len(matches)}")
start = matches[0]
indent = lines[start][:len(lines[start]) - len(lines[start].lstrip())]
end = next((i for i in range(start + 1, len(lines)) if lines[i].strip() == "endif()"), None)
if end is None:
    raise SystemExit("Could not find the closing endif() for the Emscripten LTO block")
lines[start:end + 1] = [
    indent + "# Threaded experiment: omit -flto because ORT documents pthread worker crashes.",
]
path.write_text("\n".join(lines) + "\n")
PY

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
mkdir -p "${OUT_DIR}/include"
cp "${ORT_DIR}/include/onnxruntime/core/session/"*.h "${OUT_DIR}/include/"

# Repackage the generated archive and its complete public header set in
# sherpa-onnx's existing FetchContent layout.
# The downstream CMake checkout verifies this package with its SHA-256 before use.
python3 - "${OUT_DIR}" <<'PY'
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
import sys

out = Path(sys.argv[1])
package = out / "onnxruntime-wasm-static_lib-simd-1.28.2.zip"
with ZipFile(package, "w", compression=ZIP_DEFLATED, compresslevel=6) as archive:
    headers = sorted((out / "include").glob("*.h"))
    required = {
        "onnxruntime_c_api.h", "onnxruntime_cxx_api.h",
        "onnxruntime_ep_c_api.h", "onnxruntime_error_code.h",
        "onnxruntime_float16.h", "onnxruntime_cxx_inline.h",
    }
    names = {header.name for header in headers}
    missing = sorted(required - names)
    if missing:
        raise SystemExit("Missing required ONNX Runtime headers: " + ", ".join(missing))
    for header in headers:
        archive.write(header, "include/" + header.name)
    archive.write(out / "libonnxruntime_webassembly.a", "lib/libonnxruntime.a")
print(f"onnxruntime_header_count={len(headers)}")
print(f"onnxruntime_package_sha256={__import__('hashlib').sha256(package.read_bytes()).hexdigest()}")
PY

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
  echo "package_sha256=$(sha256sum "${OUT_DIR}/onnxruntime-wasm-static_lib-simd-1.28.2.zip" | awk '{print $1}')"
  echo "archive_source=${archive}"
} > "${OUT_DIR}/BUILD-MANIFEST.txt"
cat "${OUT_DIR}/BUILD-MANIFEST.txt"

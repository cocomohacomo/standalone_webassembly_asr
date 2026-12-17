cmake_minimum_required(VERSION 3.22)
project(standalone_webassembly_asr_wasm LANGUAGES C CXX)

option(WASM_THREADS "Build an isolated pthread-enabled WebAssembly module" OFF)
set(WASM_ASR_NUM_THREADS "4" CACHE STRING "ONNX Runtime intra-op thread count for threaded builds")
set(WASM_PTHREAD_POOL_SIZE "4" CACHE STRING "Emscripten pthread worker pool size")
if(WASM_THREADS)
  if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "WASM_THREADS requires Emscripten")
  endif()
  if(NOT WASM_ASR_NUM_THREADS MATCHES "^[1-4]$")
    message(FATAL_ERROR "WASM_ASR_NUM_THREADS must be between 1 and 4")
  endif()
  if(NOT WASM_PTHREAD_POOL_SIZE MATCHES "^[1-4]$")
    message(FATAL_ERROR "WASM_PTHREAD_POOL_SIZE must be between 1 and 4")
  endif()
  # Apply consistently to the private engine and all sherpa-onnx dependents.
  add_compile_options(-pthread)
  add_link_options(-pthread)
endif()

if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "Configure with the Emscripten toolchain (emcmake cmake ...)")
endif()
if(NOT DEFINED ENGINE_SOURCE_DIR OR NOT EXISTS "${ENGINE_SOURCE_DIR}/CMakeLists.txt")
  message(FATAL_ERROR "Set ENGINE_SOURCE_DIR to the pinned vendor/sherpa-embed-asr checkout")
endif()
if(NOT DEFINED SHERPA_ONNX_ROOT OR NOT EXISTS "${SHERPA_ONNX_ROOT}/include/sherpa-onnx/c-api/c-api.h")
  message(FATAL_ERROR "Set SHERPA_ONNX_ROOT to an Emscripten-built sherpa-onnx C API prefix")
endif()
# Emscripten's CMake toolchain may restrict find_library() suffixes to
# target-specific shared-library suffixes. These archives are produced by
# sherpa-onnx's install step, so validate and link the exact archive path.
set(SHERPA_ONNX_C_API_LIB "${SHERPA_ONNX_ROOT}/lib/libsherpa-onnx-c-api.a")
if(NOT EXISTS "${SHERPA_ONNX_C_API_LIB}")
  message(FATAL_ERROR "Missing Emscripten static library: ${SHERPA_ONNX_C_API_LIB}")
endif()
file(GLOB SHERPA_ONNX_STATIC_LIBS CONFIGURE_DEPENDS "${SHERPA_ONNX_ROOT}/lib/lib*.a")
if(NOT SHERPA_ONNX_STATIC_LIBS)
  message(FATAL_ERROR "No sherpa-onnx/ONNX Runtime static archives found in ${SHERPA_ONNX_ROOT}/lib")
endif()

# Copy and adapt the private engine in the build directory only.
set(_engine_build_src "${CMAKE_BINARY_DIR}/engine-src")
file(REMOVE_RECURSE "${_engine_build_src}")
file(COPY "${ENGINE_SOURCE_DIR}/" DESTINATION "${_engine_build_src}"
     PATTERN ".git" EXCLUDE PATTERN "build*" EXCLUDE PATTERN ".cache" EXCLUDE)
file(READ "${_engine_build_src}/CMakeLists.txt" _engine_cmake)
string(REPLACE
  "add_library(sherpa_embed_asr SHARED $<TARGET_OBJECTS:sherpa_embed_asr_core>)"
  "add_library(sherpa_embed_asr STATIC $<TARGET_OBJECTS:sherpa_embed_asr_core>)"
  _engine_cmake "${_engine_cmake}")
string(REPLACE "if(UNIX AND NOT APPLE)" "if(UNIX AND NOT APPLE AND NOT EMSCRIPTEN)"
  _engine_cmake "${_engine_cmake}")
string(REPLACE "if(NOT WIN32)" "if(NOT WIN32 AND NOT EMSCRIPTEN)"
  _engine_cmake "${_engine_cmake}")
string(REPLACE "install(TARGETS sherpa_embed_asr EXPORT sherpa_embed_asrTargets"
  "if(NOT EMSCRIPTEN)\ninstall(TARGETS sherpa_embed_asr EXPORT sherpa_embed_asrTargets"
  _engine_cmake "${_engine_cmake}")
string(APPEND _engine_cmake "\nendif() # Skip host distribution packaging for the WASM-only static adapter\n")
if(NOT _engine_cmake MATCHES "add_library\\(sherpa_embed_asr STATIC")
  message(FATAL_ERROR "Could not apply expected static-library adaptation; upstream CMake changed")
endif()
set(_expected_package_guard "if(NOT EMSCRIPTEN)\ninstall(TARGETS sherpa_embed_asr EXPORT sherpa_embed_asrTargets")
string(FIND "${_engine_cmake}" "${_expected_package_guard}" _package_guard_pos)
if(_package_guard_pos EQUAL -1)
  message(FATAL_ERROR "Could not disable host package export for the WASM-only static adapter")
endif()
file(WRITE "${_engine_build_src}/CMakeLists.txt" "${_engine_cmake}")

set(SHERPA_EMBED_ASR_BUILD_APPS OFF CACHE BOOL "" FORCE)
set(SHERPA_EMBED_ASR_FETCH_SHERPA OFF CACHE BOOL "" FORCE)
# Compile the upstream CAM++ trunk/head path. Runtime falls back to the
# existing host extractor when split model files are not installed.
set(SHERPA_EMBED_ASR_WITH_TRUNK ON CACHE BOOL "" FORCE)

set(SHERPA_ONNX_ROOT "${SHERPA_ONNX_ROOT}" CACHE PATH "" FORCE)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
add_subdirectory("${_engine_build_src}" engine)

add_executable(sherpa_embed_asr_wasm "${CMAKE_CURRENT_LIST_DIR}/../src/wasm_exports.cpp")
target_link_libraries(sherpa_embed_asr_wasm PRIVATE sherpa_embed_asr "-Wl,--start-group" ${SHERPA_ONNX_STATIC_LIBS} "-Wl,--end-group")
target_include_directories(sherpa_embed_asr_wasm PRIVATE
  "${ENGINE_SOURCE_DIR}/include" "${SHERPA_ONNX_ROOT}/include")
target_compile_options(sherpa_embed_asr_wasm PRIVATE -O3 -msimd128 -fexceptions)
target_link_options(sherpa_embed_asr_wasm PRIVATE
  "-msimd128"
  "-sALLOW_MEMORY_GROWTH=1"
  "-sINITIAL_MEMORY=268435456"
  "-sSTACK_SIZE=8388608"
  "-sFORCE_FILESYSTEM=1"
  "-sENVIRONMENT=web,worker,node"
  "-sMODULARIZE=1"
  "-sEXPORT_NAME=createSherpaEmbedAsr"
  "-sEXPORTED_FUNCTIONS=['_malloc','_free','_wasm_asr_options_dump','_wasm_asr_threading_enabled','_wasm_asr_create','_wasm_asr_push_pcm','_wasm_asr_flush','_wasm_asr_destroy','_wasm_asr_last_error','_wasm_asr_diarization_available','_wasm_asr_stats_json','_wasm_asr_speaker_batch_create','_wasm_asr_speaker_batch_add','_wasm_asr_speaker_batch_destroy','_wasm_asr_speaker_batch_last_error','_wasm_asr_voiceprint_available','_wasm_asr_speakers_json','_wasm_asr_voiceprint_profiles','_wasm_asr_voiceprint_suggest','_wasm_asr_enroll_speaker','_wasm_asr_rename_speaker','_wasm_asr_delete_voiceprint','_wasm_asr_label_speaker','_wasm_asr_reject_speaker','_wasm_asr_unlabel_speaker','_wasm_asr_merge_speakers','_wasm_asr_relabel','_wasm_asr_voiceprint_save','_wasm_asr_audio_reader_open','_wasm_asr_audio_reader_read','_wasm_asr_audio_reader_status','_wasm_asr_audio_reader_close']"
  "-sEXPORTED_RUNTIME_METHODS=['UTF8ToString','stringToNewUTF8','FS','HEAPF32']")
if(WASM_THREADS)
  target_compile_definitions(sherpa_embed_asr_wasm PRIVATE WASM_ASR_THREADS_ENABLED=1)
  target_link_options(sherpa_embed_asr_wasm PRIVATE
    "-pthread"
    "-sPTHREAD_POOL_SIZE=${WASM_PTHREAD_POOL_SIZE}"
    "-sPTHREAD_POOL_SIZE_STRICT=0"
    "-sMAXIMUM_MEMORY=1073741824"
  )
else()
  target_compile_definitions(sherpa_embed_asr_wasm PRIVATE WASM_ASR_THREADS_ENABLED=0)
endif()
# Validate the prerequisites in the parent scope. The upstream engine's
# SHERPA_EMBED_ASR_HAS_TRUNK variable is directory-local and cannot be tested
# from this application directory after add_subdirectory().
find_library(WASM_ASR_ONNXRUNTIME_LIB
  NAMES onnxruntime libonnxruntime
  PATHS "${SHERPA_ONNX_ROOT}/lib"
  NO_DEFAULT_PATH
  NO_CMAKE_FIND_ROOT_PATH)
if(NOT WASM_ASR_ONNXRUNTIME_LIB OR
   NOT EXISTS "${_engine_build_src}/third_party/ort_c_api/include/onnxruntime_c_api.h")
  message(FATAL_ERROR "CAM++ trunk requested but the pinned ONNX Runtime archive or vendored C API headers are missing")
endif()
set_target_properties(sherpa_embed_asr_wasm PROPERTIES SUFFIX ".js")

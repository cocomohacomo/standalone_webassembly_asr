"use strict";
importScripts("/build-wasm-threaded/sherpa_embed_asr_wasm.js");

(async () => {
  const wasmUrl = new URL("/build-wasm-threaded/sherpa_embed_asr_wasm.wasm", self.location.origin);
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error("WASM fetch failed: " + response.status);
  const wasmBinary = await response.arrayBuffer();
  const runtime = await self.createSherpaEmbedAsr({
    wasmBinary,
    locateFile: (name) => new URL("/build-wasm-threaded/" + name, self.location.origin).toString(),
    print: () => {},
    printErr: (message) => self.postMessage({ type: "runtime-log", message })
  });
  const report = {
    crossOriginIsolated: self.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    sharedMemory: runtime.HEAPU8.buffer instanceof SharedArrayBuffer,
    threadedBuild: runtime._wasm_asr_threading_enabled() === 1,
    workerScriptExpected: "sherpa_embed_asr_wasm.worker.js"
  };
  runtime._wasm_asr_destroy();
  self.postMessage({ type: "ready", report });
})().catch(error => self.postMessage({ type: "error", message: String(error && error.stack || error) }));

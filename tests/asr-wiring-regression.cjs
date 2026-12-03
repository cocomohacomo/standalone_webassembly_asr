const assert = require("node:assert/strict");
const fs = require("node:fs");

const app = fs.readFileSync("app.js", "utf8");
const worker = fs.readFileSync("web/wasm/asr-worker.js", "utf8");
const exportsCpp = fs.readFileSync("src/wasm_exports.cpp", "utf8");
const serviceWorker = fs.readFileSync("sw.js", "utf8");

// Speaker labels must update both rendered text offsets and the logical cursor.
assert.match(app, /function applySpeakerLabelToTranscript\(data\)[\s\S]*?transcriptLogicalLength\s*\+=\s*delta/);
assert.match(app, /if\(data\.type==="speaker-labeled"\)\{applySpeakerLabelToTranscript\(data\)/);
assert.match(app, /if\(event\.type===9\)\{applySpeakerLabelToTranscript\(event\)/);

// Explicit speaker assignment must return the identity and media interval to the UI.
assert.match(worker, /type:"speaker-labeled",count:rc,t0:Number\(data\.t0\),t1:Number\(data\.t1\),speaker:String\(data\.id\|\|""\),speakerName:String\(data\.name\|\|""\)/);

// Rename and delete both persist the updated voiceprint database before reporting success.
const renameCase = worker.slice(worker.indexOf('case "speaker-rename"'), worker.indexOf('case "speaker-delete"'));
const deleteCase = worker.slice(worker.indexOf('case "speaker-delete"'), worker.indexOf('case "speaker-label"'));
assert.match(renameCase, /await persistVoiceprints\(\)/);
assert.match(deleteCase, /await persistVoiceprints\(\)/);

// WASM wrappers normalize error state rather than exposing stale/empty errors.
assert.match(exportsCpp, /int EngineResult\(int rc,const char\* fallback\)/);
for (const name of ["rename_speaker", "voiceprint_delete", "label_speaker", "merge_speakers", "relabel", "voiceprint_save"]) {
  assert.match(exportsCpp, new RegExp("EngineResult\\([^;]*" + name));
}

// Service worker cache writes are awaited in both network-first and cache-first paths.
assert.equal((serviceWorker.match(/await cache\.put\(/g) || []).length, 2);
assert.match(serviceWorker, /fetch\(request, \{ cache: "no-cache" \}\)/);

console.log("ASR_WIRING_REGRESSION_SUCCESS");

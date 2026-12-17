#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const fixture = process.argv[2];
const output = process.argv[3] || null;
if (!fixture || !fs.existsSync(fixture)) throw new Error("Usage: node tests/wasm-threaded-benchmark-matrix.cjs <fixture.wav> [output.json]");

const outputDir = path.join(root, ".cache", "threaded-benchmark");
fs.mkdirSync(outputDir, { recursive: true });
const benchmark = path.join(__dirname, "wasm-library-benchmark.cjs");
const summaries = [];

for (const threads of [1, 2, 4]) {
  const reportPath = path.join(outputDir, "threads-" + threads + ".json");
  const child = spawnSync(process.execPath, [benchmark, fixture, reportPath], {
    cwd: root,
    env: {
      ...process.env,
      ASR_BENCH_BUILD_DIR: "build-wasm-threaded",
      ASR_BENCH_THREADS: String(threads),
      ASR_BENCH_ITERATIONS: process.env.ASR_BENCH_ITERATIONS || "3"
    },
    stdio: "inherit"
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error("Benchmark failed for " + threads + " threads (exit " + child.status + ")");
  summaries.push(JSON.parse(fs.readFileSync(reportPath, "utf8")));
}

const baseline = summaries[0];
for (const current of summaries.slice(1)) {
  if (current.workloadSignature !== baseline.workloadSignature) {
    throw new Error("Workload counters changed at " + current.threadCount + " threads");
  }
  if (current.eventSignatureSha256 !== baseline.eventSignatureSha256) {
    throw new Error("Transcript/speaker event signature changed at " + current.threadCount + " threads");
  }
}
const result = {
  fixture: path.basename(fixture),
  audioSec: baseline.audioSec,
  iterations: baseline.iterations,
  workloadSignature: baseline.workloadSignature,
  transcriptSpeakerSignatureSha256: baseline.eventSignatureSha256,
  profiles: summaries.map(item => ({
    threadCount: item.threadCount,
    medianRtf: item.engineRtfMedian,
    minRtf: item.engineRtfMin,
    maxRtf: item.engineRtfMax,
    medianWallMs: item.engineWallMedianMs,
    initMedianMs: item.runs.map(run => run.initMs).sort((a,b)=>a-b)[Math.floor(item.runs.length/2)],
    speedupVsOneThread: baseline.engineRtfMedian / item.engineRtfMedian
  }))
};
console.log("THREADED_ASR_BENCHMARK_MATRIX " + JSON.stringify(result));
if (output) fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n");

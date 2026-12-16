#!/usr/bin/env node
"use strict";

const { chromium } = require("playwright");

const target = process.env.WASM_THREADING_TEST_URL ||
  "https://cocomohacomo.github.io/standalone_webassembly_asr/";

async function inspect(page, phase) {
  return page.evaluate((phase) => {
    let sharedMemory = false;
    let sharedMemoryError = null;
    try {
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
      sharedMemory = memory.buffer instanceof SharedArrayBuffer;
    } catch (error) {
      sharedMemoryError = String(error && error.message || error);
    }
    return {
      phase,
      href: location.href,
      crossOriginIsolated: globalThis.crossOriginIsolated === true,
      sharedArrayBuffer: typeof SharedArrayBuffer === "function",
      sharedMemory,
      sharedMemoryError,
      atomics: typeof Atomics === "object",
      atomicsWaitAsync: typeof Atomics === "object" && typeof Atomics.waitAsync === "function",
      hardwareConcurrency: navigator.hardwareConcurrency || null,
      serviceWorkerControlled: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller)
    };
  }, phase);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: "allow" });
    const page = await context.newPage();
    const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60000 });
    if (!response || !response.ok()) {
      throw new Error("Pages probe navigation failed: " + (response && response.status()));
    }

    const results = [await inspect(page, "initial-navigation")];

    // Allow the app to register/activate its service worker. Then test a
    // navigation handled by that controller as a separate hosting condition.
    try {
      await page.evaluate(async () => {
        if (!("serviceWorker" in navigator)) return;
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise(resolve => setTimeout(resolve, 5000))
        ]);
      });
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      results.push(await inspect(page, "service-worker-reload"));
    } catch (error) {
      results.push({ phase: "service-worker-reload", error: String(error) });
    }

    const report = {
      target,
      browserVersion: browser.version(),
      results,
      threadedWasmPrerequisitesMet: results.some(result =>
        result.crossOriginIsolated && result.sharedArrayBuffer && result.sharedMemory)
    };
    console.log("WASM_THREADING_CAPABILITY " + JSON.stringify(report));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

const root = process.cwd();
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json"
};

(async () => {
  const server = http.createServer((request, response) => {
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
    if (pathname === "/") {
      response.writeHead(200, { "content-type": mime[".html"] });
      response.end(`<!doctype html><meta charset="utf-8"><title>Threaded WASM smoke</title>
        <script>
          window.smoke = new Promise((resolve) => {
            const worker = new Worker("/tests/wasm-threaded-smoke-worker.js");
            worker.onmessage = ({data}) => {
              if (data.type === "ready" || data.type === "error") resolve(data);
            };
            worker.onerror = (event) => resolve({type:"error",message:event.message});
          });
        </script>`);
      return;
    }
    const file = path.resolve(root, "." + pathname);
    if (!file.startsWith(root + path.sep)) {
      response.writeHead(403); response.end("Forbidden"); return;
    }
    fs.readFile(file, (error, bytes) => {
      if (error) { response.writeHead(404); response.end("Not found"); return; }
      response.writeHead(200, { "content-type": mime[path.extname(file)] || "application/octet-stream" });
      response.end(bytes);
    });
  });

  await new Promise(resolve => server.listen(4174, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:4174/", { waitUntil: "load" });
    const result = await page.evaluate(() => Promise.race([
      window.smoke,
      new Promise(resolve => setTimeout(() => resolve({type:"error",message:"threaded WASM startup timed out"}), 120000))
    ]));
    console.log("THREADED_WASM_SMOKE " + JSON.stringify(result));
    if (result.type !== "ready" ||
        !result.report.crossOriginIsolated ||
        !result.report.sharedArrayBuffer ||
        !result.report.sharedMemory ||
        !result.report.threadedBuild) {
      throw new Error("Threaded WASM smoke test failed: " + JSON.stringify(result));
    }
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

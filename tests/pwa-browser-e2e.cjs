const { chromium } = require("playwright");
const path = require("node:path");

const root = process.env.PWA_TEST_URL || "http://127.0.0.1:4173/";
const wav = process.env.PWA_TEST_WAV || path.resolve(__dirname, "../.cache/ja-model/sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01/test_wavs/1.wav");

async function waitForTranscript(page, label, previousText) {
  // A previous session's queued characters can still increase textarea length.
  // Wait for a newly finalized segment instead of treating any text growth as new ASR.
  await page.waitForFunction(previousLength => {
    const segments = JSON.parse(localStorage.getItem("vnnTranscriptSegments") || "[]");
    const text = document.querySelector("#text")?.value || "";
    return segments.some(segment =>
      Number.isFinite(Number(segment.start)) &&
      Number.isFinite(Number(segment.end)) &&
      Number(segment.start) >= previousLength &&
      Number(segment.end) > Number(segment.start) &&
      text.length >= Number(segment.end)
    );
  }, previousText.length, { timeout: 240000 });
  const result = await page.evaluate(previousLength => {
    const text = document.querySelector("#text")?.value || "";
    const segments = JSON.parse(localStorage.getItem("vnnTranscriptSegments") || "[]");
    const segment = segments.find(item =>
      Number(item.start) >= previousLength && Number(item.end) > Number(item.start) &&
      text.length >= Number(item.end)
    );
    return segment ? { text: text.slice(Number(segment.start), Number(segment.end)), segment } : null;
  }, previousText.length);
  if (!result || !/[ぁ-んァ-ヶ一-龯]/u.test(result.text)) {
    throw new Error(label + ": no new Japanese ASR segment; result=" + JSON.stringify(result));
  }
  console.log(label + "_TRANSCRIPT=" + result.text.replace(/\s+/g, " "));
}


async function verifyTappedChunkPlayback(page) {
  const segment = await page.evaluate(() => {
    const area = document.querySelector("#text");
    area.focus();
    const valid = transcriptSegments.find(item =>
      Number.isFinite(Number(item.t0)) && Number.isFinite(Number(item.t1)) &&
      Number(item.t1) > Number(item.t0) && Number(item.end) > Number(item.start)
    );
    if (!valid) return null;
    // The fixture's ASR utterance begins at t=0. Shift the in-memory test
    // segment to exercise a real non-zero seek, not merely play from file start.
    valid.t0 = 1.25;
    valid.t1 = 2.25;
    area.setSelectionRange(Number(valid.start), Number(valid.start) + 1);
    return { t0: Number(valid.t0), t1: Number(valid.t1), visible: !document.querySelector("#playToggle").hidden, paused: document.querySelector("#audio").paused };
  });
  if (!segment || !segment.visible || segment.t0 <= 0) throw new Error("PLAYBACK_E2E: no valid non-zero tapped-chunk playback segment");
  await page.waitForTimeout(250);
  const pausedBeforeMode = await page.locator("#audio").evaluate(audio => audio.paused);
  if (!pausedBeforeMode) throw new Error("PLAYBACK_E2E: selection/caret movement started playback while paused");
  await page.locator("#playToggle").click();
  const modeActive = await page.locator("#playToggle").getAttribute("aria-pressed");
  if (modeActive !== "true") throw new Error("PLAYBACK_E2E: playback mode did not activate");
  await page.locator("#text").evaluate(area => {
    area.setSelectionRange(0, 0);
    area.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForFunction(start => {
    const audio = document.querySelector("#audio");
    return audio && audio.currentTime >= Math.max(0, start - 0.08) && !audio.paused;
  }, segment.t0, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector("#audio")?.paused, undefined, { timeout: 15000 });
  const stopped = await page.evaluate(() => ({
    currentTime: document.querySelector("#audio").currentTime,
    duration: document.querySelector("#audio").duration
  }));
  if (stopped.currentTime < segment.t0 - 0.12 || stopped.currentTime > segment.t1 + 0.15 ||
      (Number.isFinite(stopped.duration) && stopped.duration < segment.t1 - 0.15)) {
    throw new Error("PLAYBACK_E2E: unexpected stop position " + JSON.stringify({ segment, stopped }));
  }
  console.log("PLAYBACK_E2E_SUCCESS tapped_chunk_seek_and_stop " + JSON.stringify({ segment, stopped }));
}


async function verifyTranscriptModeControls(page) {
  const initial = await page.evaluate(() => ({
    fixed: getComputedStyle(document.querySelector("#modeToggle").parentElement).position,
    view: document.querySelector("#text").readOnly,
    hasInsertSetting: !!document.querySelector("#insertPositionSetting"),
    hasModeSetting: !!document.querySelector("#transcriptModeSetting")
  }));
  if (initial.fixed !== "fixed" || !initial.view || !initial.hasInsertSetting || !initial.hasModeSetting) {
    throw new Error("TRANSCRIPT_MODE_E2E: invalid initial controls " + JSON.stringify(initial));
  }
  await page.locator("#modeToggle").click();
  const editing = await page.locator("#text").evaluate(area => !area.readOnly);
  if (!editing) throw new Error("TRANSCRIPT_MODE_E2E: edit mode did not enable editing");
  await page.locator("#modeToggle").click();
  const viewing = await page.locator("#text").evaluate(area => area.readOnly);
  if (!viewing) throw new Error("TRANSCRIPT_MODE_E2E: view mode did not disable keyboard editing");
  console.log("TRANSCRIPT_MODE_E2E_SUCCESS " + JSON.stringify(initial));
}

async function verifyTranscriptInsertionOrder(page) {
  const result = await page.evaluate(async () => {
    const area = document.querySelector("#text");
    const saved = {
      value: area.value,
      logicalLength: transcriptLogicalLength,
      segments: JSON.parse(JSON.stringify(transcriptSegments)),
      position: settings.insertPosition
    };
    const run = async (position, text) => {
      area.value = "既存文";
      transcriptLogicalLength = area.value.length;
      transcriptSegments = [];
      transcriptQueue.length = 0;
      settings.insertPosition = position;
      enqueueTranscriptUtterance("", "", text, { t0: 1, t1: 2 });
      await new Promise(resolve => {
        const check = () => transcriptQueue.length ? setTimeout(check, 0) : setTimeout(resolve, 0);
        check();
      });
      return { value: area.value, segment: transcriptSegments[0] };
    };
    const top = await run("top", "新しい文");
    const bottom = await run("bottom", "追加文");
    area.value = saved.value;
    transcriptLogicalLength = saved.logicalLength;
    transcriptSegments = saved.segments;
    settings.insertPosition = saved.position;
    fitTranscriptArea();
    flushTranscriptPersistence();
    updatePlaybackAvailability();
    return { top, bottom };
  });
  if (result.top.value !== "新しい文\n既存文" ||
      result.bottom.value !== "既存文\n追加文" ||
      result.top.segment.start !== 0 || result.bottom.segment.start !== "既存文\n".length) {
    throw new Error("TRANSCRIPT_INSERTION_E2E: wrong order or segment offsets " + JSON.stringify(result));
  }
  console.log("TRANSCRIPT_INSERTION_E2E_SUCCESS");
}

async function verifyFloatingPlaybackButton(page) {
  const result = await page.evaluate(() => {
    const button = document.querySelector("#playToggle");
    audioBlob = new Blob(["playback-ui-test"], { type: "audio/webm" });
    updatePlaybackAvailability();
    const visibleWithAudio = !button.hidden;
    const position = getComputedStyle(button.parentElement).position;
    audioBlob = null;
    updatePlaybackAvailability();
    return { visibleWithAudio, position, hiddenWithoutAudio: button.hidden };
  });
  if (!result.visibleWithAudio || result.position !== "fixed" || !result.hiddenWithoutAudio) {
    throw new Error("PLAYBACK_UI_E2E: floating control invalid " + JSON.stringify(result));
  }
  console.log("PLAYBACK_UI_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifySystemAudioCaptureOptions(page) {
  const result = await page.evaluate(async () => {
    const mediaDevices = navigator.mediaDevices;
    const original = mediaDevices.getDisplayMedia;
    const OriginalMediaStream = window.MediaStream;
    let requested = null;
    window.MediaStream = class {
      constructor(tracks) { this.tracks = tracks; }
      getAudioTracks() { return this.tracks; }
    };
    mediaDevices.getDisplayMedia = async options => {
      requested = options;
      const track = () => ({ addEventListener() {}, stop() {} });
      const audioTrack = track();
      const videoTrack = track();
      return { getAudioTracks: () => [audioTrack], getTracks: () => [videoTrack, audioTrack] };
    };
    try {
      const source = new VnnAudioSources.BrowserTabAudioSource();
      const stream = await source.start();
      const hasAudioOnlyStream = stream.getAudioTracks().length === 1;
      await source.stop();
      return { requested, hasAudioOnlyStream };
    } finally {
      mediaDevices.getDisplayMedia = original;
      window.MediaStream = OriginalMediaStream;
    }
  });
  if (!result.hasAudioOnlyStream || result.requested?.systemAudio !== "include" ||
      result.requested?.windowAudio !== "system" || result.requested?.audio !== true) {
    throw new Error("SYSTEM_AUDIO_E2E: system audio was not requested " + JSON.stringify(result));
  }
  console.log("SYSTEM_AUDIO_E2E_SUCCESS " + JSON.stringify(result));
}

async function startAndRecognize(page, label) {
  const previousText = await page.locator("#text").inputValue();
  await page.locator("#recordBtn").click();
  try {
    await page.waitForFunction(() => {
      const record = document.querySelector("#recordBtn");
      const stop = document.querySelector("#stopBtn");
      const status = document.querySelector("#statusText")?.textContent || "";
      return (!record?.disabled && !stop?.disabled) ||
        status.includes("開始エラー") || status.includes("ASRエラー") ||
        status.includes("Workerエラー") || status.includes("タイムアウト");
    }, undefined, { timeout: 240000 });
  } catch (error) {
    const diagnostic = await page.evaluate(() => ({
      status: document.querySelector("#statusText")?.textContent || "",
      recordDisabled: document.querySelector("#recordBtn")?.disabled,
      stopDisabled: document.querySelector("#stopBtn")?.disabled,
      online: navigator.onLine,
      controlled: !!navigator.serviceWorker?.controller,
      modelReady: localStorage.getItem("vnnAsrModelReady"),
      transcriptLength: document.querySelector("#text")?.value?.length || 0
    }));
    throw new Error(label + ": startup wait timed out; " + JSON.stringify(diagnostic) + "; " + error.message);
  }
  const state = await page.evaluate(() => ({
    status: document.querySelector("#statusText")?.textContent || "",
    recordDisabled: document.querySelector("#recordBtn")?.disabled,
    stopDisabled: document.querySelector("#stopBtn")?.disabled
  }));
  if (state.stopDisabled) {
    throw new Error(label + ": ASR startup failed: " + state.status + " state=" + JSON.stringify(state));
  }
  await page.waitForTimeout(7000);
  // The stop control is visually hidden in the compact test viewport; trigger its real DOM handler.
  await page.locator("#stopBtn").evaluate(button => button.click());
  await waitForTranscript(page, label, previousText);
  await page.waitForFunction(() => !document.querySelector("#recordBtn")?.disabled, undefined, { timeout: 30000 });
  // Wait until every recognized segment has been fully typed into the textarea.
  await page.waitForFunction(() => {
    const textLength = document.querySelector("#text")?.value?.length || 0;
    const segments = JSON.parse(localStorage.getItem("vnnTranscriptSegments") || "[]");
    return segments.length > 0 && segments.every(segment => Number(segment.end) <= textLength);
  }, undefined, { timeout: 30000 });
}
(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--use-file-for-fake-audio-capture=" + wav,
      "--autoplay-policy=no-user-gesture-required"
    ]
  });
  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  page.on("pageerror", error => console.error("PAGE_ERROR", error.message));
  // The app intentionally asks for first-run model-download consent. Playwright
  // dismisses dialogs by default when no listener is registered, which makes
  // the recording button silently return to idle and causes a false timeout.
  page.on("dialog", async dialog => {
    const dialogType = dialog.type();
    console.log("BROWSER_DIALOG", dialogType, dialog.message());
    if (dialogType === "confirm") await dialog.accept();
    else await dialog.dismiss();
  });
  page.on("console", message => { if (message.type() === "error") console.error("CONSOLE_ERROR", message.text()); });

  try {
    await page.goto(root, { waitUntil: "networkidle" });
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: "networkidle" });
    await verifyFloatingPlaybackButton(page);
    await verifyTranscriptModeControls(page);
    await verifyTranscriptInsertionOrder(page);
    await verifySystemAudioCaptureOptions(page);
    await startAndRecognize(page, "ONLINE");
    await verifyTappedChunkPlayback(page);
    await startAndRecognize(page, "ONLINE_SECOND_SESSION");
    await verifyTappedChunkPlayback(page);

    // Isolate the offline run from the online transcript. The application persists
    // recognized text across reloads, so comparing against a partially streamed
    // online result can mistake restored text for newly recognized offline output.
    await page.locator("#clearBtn").click();
    await page.waitForFunction(() =>
      document.querySelector("#text")?.value === "" &&
      localStorage.getItem("vnnTranscript") === ""
    , undefined, { timeout: 10000 });

    await context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!document.querySelector("#recordBtn"));
    await startAndRecognize(page, "OFFLINE_RELAUNCH");
    console.log("PWA_BROWSER_E2E_SUCCESS online_and_offline_relaunch");
  } finally {
    await context.close();
    await browser.close();
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

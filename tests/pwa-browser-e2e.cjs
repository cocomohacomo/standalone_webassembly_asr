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
  const segments = await page.evaluate(() => {
    const area = document.querySelector("#text");
    area.focus();
    const valid = transcriptSegments.find(item =>
      Number.isFinite(Number(item.t0)) && Number.isFinite(Number(item.t1)) &&
      Number(item.t1) > Number(item.t0) && Number(item.end) - Number(item.start) >= 2
    );
    if (!valid) return [];
    // Split one real segment into two adjacent text ranges. Both chunks then
    // belong to the same recording Blob, so this tests tap replacement without
    // mixing timestamps from separate recording sessions.
    const originalEnd = Number(valid.end);
    const middle = Number(valid.start) + Math.floor((originalEnd - Number(valid.start)) / 2);
    if (middle <= Number(valid.start) || middle >= originalEnd) return [];
    const second = { ...valid, start: middle, end: originalEnd, t0: 2.5, t1: 3.5 };
    valid.end = middle;
    valid.t0 = 1.25;
    valid.t1 = 2.25;
    const index = transcriptSegments.indexOf(valid);
    transcriptSegments.splice(index + 1, 0, second);
    return [valid, second].map(item => ({
      start: Number(item.start), end: Number(item.end),
      t0: Number(item.t0), t1: Number(item.t1)
    }));
  });
  if (segments.length !== 2 || segments[0].t0 <= 0 || segments[1].t0 <= segments[0].t0) {
    throw new Error("PLAYBACK_E2E: one recording must provide two adjacent timed text chunks " + JSON.stringify(segments));
  }

  // Playback mode is persistent. Make the test idempotent instead of blindly
  // toggling an already-active mode off.
  const modeActive = await page.locator("#playToggle").getAttribute("aria-pressed");
  if (modeActive !== "true") await page.locator("#playToggle").click();
  if (await page.locator("#playToggle").getAttribute("aria-pressed") !== "true") {
    throw new Error("PLAYBACK_E2E: playback mode did not activate");
  }

  const tapAt = async position => page.locator("#text").evaluate((area, point) => {
    area.setSelectionRange(point, point);
    area.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }, position);

  await page.waitForTimeout(150);
  if (!await page.locator("#audio").evaluate(audio => audio.paused)) {
    throw new Error("PLAYBACK_E2E: selection/caret movement started playback while paused");
  }

  await tapAt(segments[0].start);
  await page.waitForFunction(start => {
    const audio = document.querySelector("#audio");
    return audio && !audio.paused && audio.currentTime >= start - 0.08;
  }, segments[0].t0, { timeout: 15000 });

  // A second tap during the first chunk must replace its playback request.
  await tapAt(segments[1].start);
  await page.waitForFunction(start => {
    const audio = document.querySelector("#audio");
    return audio && !audio.paused && audio.currentTime >= start - 0.08 &&
      audio.currentTime <= start + 0.35;
  }, segments[1].t0, { timeout: 15000 });

  await page.waitForFunction(() => document.querySelector("#audio")?.paused, undefined, { timeout: 15000 });
  const stopped = await page.evaluate(() => ({
    currentTime: document.querySelector("#audio").currentTime,
    duration: document.querySelector("#audio").duration
  }));
  if (stopped.currentTime < segments[1].t1 - 0.15 || stopped.currentTime > segments[1].t1 + 0.15 ||
      (Number.isFinite(stopped.duration) && stopped.duration < segments[1].t1 - 0.15)) {
    throw new Error("PLAYBACK_E2E: rapid-tap chunk did not stop at its own end " + JSON.stringify({ segments, stopped }));
  }
  console.log("PLAYBACK_E2E_SUCCESS rapid_tap_cancels_previous_chunk " + JSON.stringify({ segments, stopped }));
}

async function verifyFileSettingsSteppers(page) {
  await page.locator("#settingsBtn").click();
  await page.locator('[data-settings-category="recognition"]').click();
  await page.locator("#settingsBack").click();
  await page.locator('[data-settings-category="recognition"]').click();
  const order = await page.evaluate(() => {
    const before = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return {
      candidate: before(document.querySelector("#maxPaths"), document.querySelector("#maxPathsMinus")) &&
        before(document.querySelector("#maxPathsMinus"), document.querySelector("#maxPathsPlus")),
      speakers: before(document.querySelector("#speakerCountSetting"), document.querySelector("#speakerCountMinus")) &&
        before(document.querySelector("#speakerCountMinus"), document.querySelector("#speakerCountPlus")),
      candidateAlign: getComputedStyle(document.querySelector("#maxPathsCounter")).justifyContent,
      speakerAlign: getComputedStyle(document.querySelector("#speakerCountSetting").parentElement).justifyContent
    };
  });
  if (!order.candidate || !order.speakers || !["flex-start", "flow-start", "start"].includes(order.candidateAlign) || !["flex-start", "flow-start", "start"].includes(order.speakerAlign)) {
    throw new Error("SETTINGS_STEPPER_E2E: wrong order or alignment " + JSON.stringify(order));
  }
  const candidate = page.locator("#maxPaths"), speakers = page.locator("#speakerCountSetting");
  const beforeCandidate = Number(await candidate.inputValue()), beforeSpeakers = Number(await speakers.inputValue());
  await page.locator("#maxPathsPlus").click();
  await page.locator("#settingsBack").click();
  await page.locator('[data-settings-category="speakers"]').click();
  await page.locator("#speakerCountPlus").click();
  const increased = await page.evaluate(() => ({
    candidate: Number(document.querySelector("#maxPaths").value),
    speakers: Number(document.querySelector("#speakerCountSetting").value),
    speakerSetting: Number(settings.speakerCount)
  }));
  await page.locator("#settingsBack").click();
  await page.locator('[data-settings-category="recognition"]').click();
  await page.locator("#maxPathsMinus").click();
  await page.locator("#settingsBack").click();
  await page.locator('[data-settings-category="speakers"]').click();
  await page.locator("#speakerCountMinus").click();
  const persisted = await page.evaluate(() => ({
    ...JSON.parse(localStorage.getItem("vnnSettings") || "{}"),
    liveSpeakerSetting: Number(settings.speakerCount)
  }));
  if (increased.candidate !== beforeCandidate + 1 || increased.speakers !== beforeSpeakers + 1 || increased.speakerSetting !== beforeSpeakers + 1 ||
      Number(await candidate.inputValue()) !== beforeCandidate || Number(await speakers.inputValue()) !== beforeSpeakers ||
      String(persisted.maxPaths) !== String(beforeCandidate) || Number(persisted.speakerCount) !== beforeSpeakers ||
      persisted.liveSpeakerSetting !== beforeSpeakers) {
    throw new Error("SETTINGS_STEPPER_E2E: values did not increment/decrement/persist " + JSON.stringify({ beforeCandidate, beforeSpeakers, increased, persisted }));
  }
  await page.locator("#settingsClose").click();
  console.log("SETTINGS_STEPPER_E2E_SUCCESS " + JSON.stringify(order));
}


// Check settings geometry at narrow, standard, tablet and short landscape sizes.
async function verifyResponsiveSettingsLayout(page) {
  const viewports = [
    { width: 320, height: 720, label: "compact" },
    { width: 360, height: 800, label: "small" },
    { width: 390, height: 844, label: "standard" },
    { width: 430, height: 932, label: "large" },
    { width: 768, height: 1024, label: "tablet" },
    { width: 667, height: 375, label: "landscape" }
  ];
  const categories = ["top", "audio", "transcription", "recognition", "dictionary", "speakers"];
  await page.locator("#settingsBtn").click();
  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const category of categories) {
      if (category === "top") {
        if (!await page.locator("#settingsTopView").isVisible()) {
          await page.locator("#settingsBack").click();
        }
      } else {
        if (await page.locator("#settingsBack").isVisible()) await page.locator("#settingsBack").click();
        await page.locator('[data-settings-category="' + category + '"]').click();
      }
      const result = await page.evaluate(() => {
        const sheet = document.querySelector("#settingsSheet");
        const panel = document.querySelector("#settingsPanel");
        const active = category => category === "top"
          ? document.querySelector("#settingsTopView")
          : document.querySelector('[data-settings-view="' + category + '"]');
        const visible = [...document.querySelectorAll("#settingsSheet button, #settingsSheet input, #settingsSheet select, #settingsSheet textarea")]
          .filter(node => !node.closest("[hidden]") && node.getClientRects().length);
        const bounds = visible.map(node => {
          const rect = node.getBoundingClientRect();
          return { id: node.id || node.textContent.trim().slice(0, 16), left: rect.left, right: rect.right, width: rect.width };
        });
        return {
          viewportWidth: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          sheetWidth: sheet.clientWidth,
          sheetScrollWidth: sheet.scrollWidth,
          panelVisible: getComputedStyle(panel).display !== "none",
          sheetHeight: sheet.clientHeight,
          sheetScrollHeight: sheet.scrollHeight,
          badBounds: bounds.filter(rect => rect.left < sheet.getBoundingClientRect().left - 1 || rect.right > sheet.getBoundingClientRect().right + 1),
          headerHeight: document.querySelector(".settings-head").getBoundingClientRect().height
        };
      });
      if (!result.panelVisible || result.documentWidth > viewport.width + 1 ||
          result.sheetScrollWidth > result.sheetWidth + 1 || result.badBounds.length) {
        throw new Error("SETTINGS_RESPONSIVE_E2E: layout overflow at " + viewport.label + "/" + category + " " + JSON.stringify(result));
      }
      if (result.headerHeight < 44) {
        throw new Error("SETTINGS_RESPONSIVE_E2E: header/touch target collapsed at " + viewport.label + "/" + category + " " + JSON.stringify(result));
      }
    }
    console.log("SETTINGS_RESPONSIVE_VIEWPORT_OK " + viewport.label + " " + viewport.width + "x" + viewport.height);
  }
  if (await page.locator("#settingsBack").isVisible()) await page.locator("#settingsBack").click();
  await page.locator("#settingsClose").click();
  await page.setViewportSize({ width: 390, height: 844 });
  console.log("SETTINGS_RESPONSIVE_E2E_SUCCESS viewport_matrix=" + viewports.length + " categories=" + categories.length);
}

async function verifySettingsCategoryNavigationAndDictionary(page) {
  await page.locator("#settingsBtn").click();
  const top = await page.evaluate(() => ({
    title: document.querySelector("#settingsTitle")?.textContent,
    frequent: ["#audioInputModeSetting", "#timestampSetting", "#speakerDisplaySetting", "#saveAudioSetting", "#vadSensitivity"].every(selector => {
      const node = document.querySelector(selector);
      return !!node && !node.closest("[hidden]");
    }),
    categories: [...document.querySelectorAll("[data-settings-category]")].map(node => node.dataset.settingsCategory)
  }));
  if (top.title !== "設定" || !top.frequent ||
      ["audio", "transcription", "recognition", "dictionary", "speakers"].some(key => !top.categories.includes(key))) {
    throw new Error("SETTINGS_CATEGORY_E2E: top view is incomplete " + JSON.stringify(top));
  }
  await page.locator('[data-settings-category="dictionary"]').click();
  const dictionaryVisible = await page.locator("#dictionaryEntries").isVisible();
  if (!dictionaryVisible) throw new Error("SETTINGS_CATEGORY_E2E: dictionary detail did not open");
  await page.locator("#dictionaryEntries").fill("檸檬　れもん　レモン、Lemon\n珈琲 こーひー コーヒー,Coffee\n不正行");
  await page.locator("#dictionaryAdd").click();
  const imported = await page.evaluate(() => ({
    dictionary: settings.dictionary.filter(item => ["檸檬", "珈琲"].includes(item.word)),
    status: document.querySelector("#dictionaryImportStatus")?.textContent,
    persisted: JSON.parse(localStorage.getItem("vnnSettings") || "{}").dictionary || []
  }));
  const lemon = imported.dictionary.find(item => item.word === "檸檬");
  const coffee = imported.dictionary.find(item => item.word === "珈琲");
  if (!lemon || lemon.reading !== "れもん" || lemon.variants.join("|") !== "レモン|Lemon" ||
      !coffee || coffee.reading !== "こーひー" || coffee.variants.join("|") !== "コーヒー|Coffee" ||
      !imported.status.includes("2件を登録") || !imported.status.includes("3行目") ||
      !imported.persisted.some(item => item.word === "檸檬")) {
    throw new Error("DICTIONARY_BULK_IMPORT_E2E: parser or persistence failed " + JSON.stringify(imported));
  }
  await page.locator("#settingsBack").click();
  const backToTop = await page.locator("#settingsTopView").isVisible();
  await page.locator('[data-settings-category="transcription"]').click();
  const transcriptionVisible = await page.locator("#insertPositionSetting").isVisible();
  await page.locator("#settingsBack").click();
  await page.locator("#settingsClose").click();
  if (!backToTop || !transcriptionVisible) throw new Error("SETTINGS_CATEGORY_E2E: back navigation failed");
  console.log("SETTINGS_CATEGORY_DICTIONARY_E2E_SUCCESS " + JSON.stringify({top, imported: imported.status}));
}

async function verifyFilePreviewAndTranscription(page) {
  await page.locator("#audioFileInput").setInputFiles({
    name: "audio-only.webm", mimeType: "audio/webm", buffer: Buffer.from("mime classification fixture")
  });
  const audioKind = await page.evaluate(() => ({
    kind: document.querySelector("#filePreviewKind")?.textContent,
    audioHidden: document.querySelector("#fileAudioPreview")?.hidden,
    videoHidden: document.querySelector("#videoPreview")?.hidden
  }));
  if (audioKind.kind !== "音声" || audioKind.audioHidden || !audioKind.videoHidden) {
    throw new Error("FILE_PREVIEW_E2E: audio/webm was not treated as audio " + JSON.stringify(audioKind));
  }

  await page.locator("#audioFileInput").setInputFiles({
    name: "clip.mp4", mimeType: "video/mp4", buffer: Buffer.from("video preview fixture")
  });
  const videoKind = await page.evaluate(() => ({
    kind: document.querySelector("#filePreviewKind")?.textContent,
    audioHidden: document.querySelector("#fileAudioPreview")?.hidden,
    videoHidden: document.querySelector("#videoPreview")?.hidden,
    enabled: !document.querySelector("#fileTranscribeBtn")?.disabled
  }));
  if (videoKind.kind !== "動画" || !videoKind.audioHidden || videoKind.videoHidden || !videoKind.enabled) {
    throw new Error("FILE_PREVIEW_E2E: video preview did not switch cleanly " + JSON.stringify(videoKind));
  }

  const previousText = await page.locator("#text").inputValue();
  await page.locator("#audioFileInput").setInputFiles(wav);
  const selected = await page.evaluate(() => ({
    kind: document.querySelector("#filePreviewKind")?.textContent,
    audioHidden: document.querySelector("#fileAudioPreview")?.hidden,
    videoHidden: document.querySelector("#videoPreview")?.hidden,
    enabled: !document.querySelector("#fileTranscribeBtn")?.disabled
  }));
  if (selected.kind !== "音声" || selected.audioHidden || !selected.videoHidden || !selected.enabled) {
    throw new Error("FILE_PREVIEW_E2E: audio file selection did not restore audio preview " + JSON.stringify(selected));
  }
  // The pinned library now decodes supported audio files through its
  // streaming AudioReader in the dedicated Worker. Browser OfflineAudioContext
  // decoding is only a fallback, so assert the selected path through job metrics
  // below rather than requiring the legacy browser decoder.
  await page.locator("#fileTranscribeBtn").click();
  await waitForTranscript(page, "AUDIO_FILE", previousText);
  await page.waitForFunction(() =>
    (document.querySelector("#statusText")?.textContent || "").includes("音声ファイルの文字起こしが完了しました"),
    undefined, { timeout: 240000 }
  );
  await page.waitForFunction(() => !document.querySelector("#fileTranscribeBtn")?.disabled, undefined, { timeout: 30000 });
  const fileMetrics = await page.evaluate(() => window.__lastFileMetrics || null);
  if (!fileMetrics || fileMetrics.state !== "completed" ||
      !(fileMetrics.mediaDurationSeconds > 0) || !(fileMetrics.submittedPcm > 0) ||
      !((fileMetrics.decodeMs > 0) || (fileMetrics.libraryFileMs > 0)) ||
      !(fileMetrics.asrMs > 0) || !Number.isFinite(fileMetrics.maxQueue) ||
      fileMetrics.maxQueue < 0 || !Number.isFinite(fileMetrics.rtf)) {
    throw new Error("AUDIO_FILE_METRICS_E2E: incomplete file pipeline metrics " + JSON.stringify(fileMetrics));
  }
  if (!(fileMetrics.libraryFileMs > 0) || !(fileMetrics.libraryWorkerMs > 0) ||
      !fileMetrics.audioReaderFormat || !(fileMetrics.audioSourceSampleRate > 0) ||
      !(fileMetrics.audioSourceChannels > 0)) {
    throw new Error("AUDIO_READER_PATH_E2E: updated library AudioReader path was not confirmed " + JSON.stringify(fileMetrics));
  }
  let effectiveEngineOptions;\n  try { effectiveEngineOptions = JSON.parse(fileMetrics.libraryEngineOptionsEffective || "{}"); }\n  catch (error) { throw new Error("AUDIO_FILE_OPTIONS_E2E: invalid effective options JSON " + String(error)); }\n  if (!effectiveEngineOptions || typeof effectiveEngineOptions !== "object" || Array.isArray(effectiveEngineOptions)) {\n    throw new Error("AUDIO_FILE_OPTIONS_E2E: effective engine options were not captured " + String(fileMetrics.libraryEngineOptionsEffective));\n  }\n  const stageMetricKeys = [
    "libraryDispatchOverheadMs", "libraryInputWriteMs", "libraryReaderOpenMs",
    "libraryReaderReadMs", "libraryPcmCopyMs", "libraryPcmPushMs",
    "libraryResampleMs", "libraryYieldMs", "libraryFlushMs", "libraryWorkerOtherMs",
    "libraryPcmPushMeanMs", "libraryPcmPushP50Ms", "libraryPcmPushP95Ms",
    "libraryPcmPushMaxMs", "libraryAsrEventBridgeMs", "libraryAsrEventBridgeMaxMs"
  ];
  if (stageMetricKeys.some(key => !Number.isFinite(fileMetrics[key]) || fileMetrics[key] < 0) ||
      !(fileMetrics.libraryReaderReadCalls > 0) || fileMetrics.libraryAudioReaderBlockFrames !== 8192 || !(fileMetrics.libraryPcmPushCalls > 0) || !(fileMetrics.libraryPcmPushSampleCount > 0) || fileMetrics.libraryPcmPushSampleCount > 2048 || fileMetrics.libraryPcmPushCalls < fileMetrics.libraryPcmPushSampleCount || !(fileMetrics.libraryPcmPushSamples > 0) ||
      !(fileMetrics.libraryPcmPushMeanMs >= 0) || !(fileMetrics.libraryPcmPushP95Ms >= fileMetrics.libraryPcmPushP50Ms) ||
      !(fileMetrics.libraryPcmPushMaxMs >= fileMetrics.libraryPcmPushP95Ms) ||
      !(fileMetrics.libraryAsrEventCount >= 0) || !fileMetrics.libraryAsrEventCountsByType) {
    throw new Error("AUDIO_FILE_STAGE_METRICS_E2E: missing or invalid app-side stage timings " + JSON.stringify(fileMetrics));
  }
  console.log("AUDIO_FILE_METRICS_E2E_SUCCESS " + JSON.stringify(fileMetrics));
  await page.locator("#settingsBtn").click();
  const beforeBackfill = await page.evaluate(() => ({
    segments: transcriptSegments.map(segment => ({
      t0: Number(segment.t0), t1: Number(segment.t1),
      text: textArea.value.slice(Number(segment.start), Number(segment.end))
    })),
    speakerCount: Number(settings.speakerCount),
    text: textArea.value
  }));
  if (!beforeBackfill.segments.length) throw new Error("SPEAKER_BACKFILL_E2E: no transcript segments to reprocess");
  await page.evaluate(() => {
    transcriptSegments.forEach(segment => { segment.speaker = ""; segment.speakerName = ""; });
    window.__speakerBackfillCaptureTimes = [];
    window.__speakerBackfillExpectedSpeakers = [];
    window.__speakerBackfillOriginalPostMessage = asrWorker.postMessage;
    asrWorker.postMessage = function (message, transfer) {
      if (message?.type === "speaker-backfill" && message.segments?.[0]) {
        window.__speakerBackfillCaptureTimes.push(Number(message.segments[0].t0));
      }
      if (message?.type === "speaker-backfill-start") {
        window.__speakerBackfillExpectedSpeakers.push(Number(message.expectedSpeakers));
      }
      return window.__speakerBackfillOriginalPostMessage.call(this, message, transfer);
    };
    const checkbox = document.querySelector("#speakerDisplaySetting");
    checkbox.checked = false;
    window.__backfillDecodeAudioDataCalls = 0;
    window.__backfillBaseAudioContextPrototype = Object.getPrototypeOf(AudioContext.prototype);
    window.__backfillOriginalBaseDecodeAudioData = window.__backfillBaseAudioContextPrototype.decodeAudioData;
    window.__backfillBaseAudioContextPrototype.decodeAudioData = function (...args) {
      if (this instanceof AudioContext) window.__backfillDecodeAudioDataCalls++;
      return window.__backfillOriginalBaseDecodeAudioData.apply(this, args);
    };
  });
  await page.locator("#speakerDisplaySetting").check();
  await page.waitForFunction(() =>
    (document.querySelector("#statusText")?.textContent || "").includes("既存チャンクの話者IDを更新しました"),
    undefined, { timeout: 180000 }
  );
  const backfillDecodeCalls = await page.evaluate(() => {
    const calls = window.__backfillDecodeAudioDataCalls;
    window.__backfillBaseAudioContextPrototype.decodeAudioData = window.__backfillOriginalBaseDecodeAudioData;
    return calls;
  });
  if (backfillDecodeCalls !== 0) {
    throw new Error("SPEAKER_BACKFILL_E2E: speaker backfill used whole-file decodeAudioData " + backfillDecodeCalls);
  }
  const afterBackfill = await page.evaluate(() => {
    asrWorker.postMessage = window.__speakerBackfillOriginalPostMessage;
    return {
      segments: transcriptSegments.map(segment => ({
        t0: Number(segment.t0), t1: Number(segment.t1), speaker: segment.speaker || "",
        text: textArea.value.slice(Number(segment.start), Number(segment.end))
      })),
      captureTimes: window.__speakerBackfillCaptureTimes,
      expectedSpeakers: window.__speakerBackfillExpectedSpeakers
    };
  });
  if (afterBackfill.segments.length !== beforeBackfill.segments.length ||
      afterBackfill.segments.some((segment, index) =>
        segment.t0 !== beforeBackfill.segments[index].t0 ||
        segment.t1 !== beforeBackfill.segments[index].t1 ||
        segment.text !== beforeBackfill.segments[index].text
      )) {
    throw new Error("SPEAKER_BACKFILL_E2E: speaker-only reprocessing changed transcript text or timestamps " +
      JSON.stringify({ before: beforeBackfill.segments, after: afterBackfill.segments }));
  }
  if (!afterBackfill.segments.some(segment => segment.speaker)) {
    throw new Error("SPEAKER_BACKFILL_E2E: no speaker IDs were attached to existing chunks");
  }
  const expectedCaptureStarts = beforeBackfill.segments.map(segment => Math.max(0, segment.t0 - 0.12));
  if (!afterBackfill.captureTimes.length ||
      afterBackfill.captureTimes.some(time => !expectedCaptureStarts.some(expected => Math.abs(time - expected) < 0.15))) {
    throw new Error("SPEAKER_BACKFILL_E2E: segment-local PCM was not passed with its absolute media timestamp " +
      JSON.stringify({ expectedCaptureStarts, actual: afterBackfill.captureTimes }));
  }
  if (!afterBackfill.expectedSpeakers.includes(beforeBackfill.speakerCount)) {
    throw new Error("SPEAKER_BACKFILL_E2E: expected speaker count setting was not forwarded " +
      JSON.stringify({ expected: beforeBackfill.speakerCount, actual: afterBackfill.expectedSpeakers }));
  }
  await page.locator("#settingsClose").click();
  console.log("SPEAKER_BACKFILL_STREAM_E2E_SUCCESS " + JSON.stringify({
    decodeAudioDataCalls: backfillDecodeCalls,
    segmentCount: afterBackfill.segments.length,
    labeledSegments: afterBackfill.segments.filter(segment => segment.speaker).length,
    timestampsAndTextPreserved: true
  }));
  console.log("FILE_TRANSCRIPTION_E2E_SUCCESS");
}

async function verifyFileCancellationRollback(page) {
  await page.locator("#audioFileInput").setInputFiles(wav);
  await page.evaluate(() => {
    textArea.value = "CANCEL_ROLLBACK_SENTINEL";
    transcriptLogicalLength = textArea.value.length;
    transcriptSegments = [{
      t0: 1, t1: 2, start: 0, end: textArea.value.length,
      labelStart: 0, labelEnd: 0, speaker: "", speakerName: ""
    }];
    flushTranscriptPersistence();
    // The current file path streams through the library AudioReader worker.
    // Hold that request instead of intercepting the retired OfflineAudioContext decoder.
    if (!asrWorker) throw new Error("FILE_CANCEL_CLEAR_E2E: ASR worker is not initialized");
    const worker = asrWorker;
    const originalPostMessage = worker.postMessage.bind(worker);
    window.__cancelAudioFileStarted = false;
    window.__cancelAudioFileRequestId = null;
    window.__cancelAudioFileOriginalPostMessage = originalPostMessage;
    worker.postMessage = (message, transfer) => {
      if (message?.type === "audio-file") {
        window.__cancelAudioFileStarted = true;
        window.__cancelAudioFileRequestId = message.requestId;
        return;
      }
      if (message?.type === "audio-file-cancel" &&
          message.requestId === window.__cancelAudioFileRequestId) {
        queueMicrotask(() => worker.dispatchEvent(new MessageEvent("message", {
          data: { type: "audio-file-cancelled", requestId: message.requestId }
        })));
        return;
      }
      return originalPostMessage(message, transfer);
    };
  });
  try {
    await page.locator("#fileTranscribeBtn").click();
    await page.waitForFunction(() => window.__cancelAudioFileStarted === true, undefined, { timeout: 30000 });
    await page.locator("#clearBtn").click();
    await page.waitForFunction(() => !activeFileJob && !fileTranscriptionRunning, undefined, { timeout: 30000 });
    const result = await page.evaluate(() => ({
      text: textArea.value,
      persistedText: localStorage.getItem("vnnTranscript"),
      segmentCount: transcriptSegments.length,
      persistedSegments: JSON.parse(localStorage.getItem("vnnTranscriptSegments") || "[]").length,
      activeJob: !!activeFileJob,
      running: fileTranscriptionRunning,
      pendingAcks: offlinePcmTransport.pendingCount,
      workerReady: asrReady,
      buttonEnabled: !document.querySelector("#fileTranscribeBtn")?.disabled
    }));
    if (result.text || result.persistedText || result.segmentCount || result.persistedSegments ||
        result.activeJob || result.running || result.pendingAcks !== 0 ||
        !result.workerReady || !result.buttonEnabled) {
      throw new Error("FILE_CANCEL_CLEAR_E2E: cancellation/clear did not settle cleanly " + JSON.stringify(result));
    }
    console.log("FILE_CANCEL_CLEAR_E2E_SUCCESS " + JSON.stringify(result));
  } finally {
    await page.evaluate(() => {
      if (asrWorker && window.__cancelAudioFileOriginalPostMessage) {
        asrWorker.postMessage = window.__cancelAudioFileOriginalPostMessage;
      }
    });
  }
}

async function verifySpeakerBackfillChronologicalOrder(page) {
  const result = await page.evaluate(() => {
    const saved = transcriptSegments;
    transcriptSegments = [
      { t0: 30, t1: 31, speaker: "" },
      { t0: 10, t1: 11, speaker: "" },
      { t0: 20, t1: 21, speaker: "" }
    ];
    const ordered = getSpeakerBackfillTargets().map(item => item.id);
    transcriptSegments = saved;
    return ordered;
  });
  if (result.join(",") !== "1,2,0") {
    throw new Error("SPEAKER_BACKFILL_ORDER_E2E: expected chronological order, got " + JSON.stringify(result));
  }
  console.log("SPEAKER_BACKFILL_ORDER_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifySpeakerCaptureOverflowFails(page) {
  const result = await page.evaluate(async () => {
    const originalConnect = connectLivePcmSource;
    const originalStop = stopLivePcm;
    let cleanupCalled = false;
    const media = {
      currentTime: 0, duration: 5,
      pause() {},
      play() { return Promise.resolve(); },
      addEventListener() {},
      removeEventListener() {}
    };
    const expected = new Error("PCM queue limit exceeded");
    connectLivePcmSource = async (_source, _onPcm, _media, onPcmError) => {
      onPcmError(expected);
    };
    stopLivePcm = async () => { cleanupCalled = true; };
    try {
      let message = "";
      try {
        await captureSpeakerSegmentPcm(media, {}, { id: "overflow", t0: 0.12, t1: 1 });
      } catch (error) {
        message = error.message;
      }
      return { message, cleanupCalled };
    } finally {
      connectLivePcmSource = originalConnect;
      stopLivePcm = originalStop;
    }
  });
  if (result.message !== "PCM queue limit exceeded" || !result.cleanupCalled) {
    throw new Error("SPEAKER_CAPTURE_OVERFLOW_E2E: overflow was not propagated/cleaned " + JSON.stringify(result));
  }
  console.log("SPEAKER_CAPTURE_OVERFLOW_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifySpeakerBackfillLocksTranscriptEditing(page) {
  const result = await page.evaluate(async () => {
    const saved = {
      audioBlob, audioUrl, audioContext, transcriptSegments, ensureAsr,
      readOnly: textArea.readOnly, modeDisabled: document.querySelector("#modeToggle").disabled,
      recorder, activeAudioSource, recordingFinalizing, fileTranscriptionRunning,
      workletNode, speakerBackfillRunning
    };
    let rejectInitialization;
    try {
      audioBlob = new Blob(["test"], { type: "audio/webm" });
      audioUrl = "blob:speaker-backfill-lock-test";
      audioContext = { state: "running", resume: () => Promise.resolve() };
      transcriptSegments = [{ t0: 1, t1: 2, speaker: "", labelStart: 0, labelEnd: 0 }];
      ensureAsr = () => new Promise((_resolve, reject) => { rejectInitialization = reject; });
      textArea.readOnly = false;
      document.querySelector("#modeToggle").disabled = false;
      recorder = null; activeAudioSource = null; recordingFinalizing = false;
      fileTranscriptionRunning = false; workletNode = null; speakerBackfillRunning = false;
      const pending = reprocessMissingSpeakers();
      await new Promise(resolve => setTimeout(resolve, 0));
      const locked = textArea.readOnly && document.querySelector("#modeToggle").disabled;
      rejectInitialization(new Error("intentional E2E cancellation"));
      await pending;
      return { locked, restored: !textArea.readOnly && !document.querySelector("#modeToggle").disabled };
    } finally {
      audioBlob = saved.audioBlob; audioUrl = saved.audioUrl; audioContext = saved.audioContext;
      transcriptSegments = saved.transcriptSegments; ensureAsr = saved.ensureAsr;
      textArea.readOnly = saved.readOnly; document.querySelector("#modeToggle").disabled = saved.modeDisabled;
      recorder = saved.recorder; activeAudioSource = saved.activeAudioSource;
      recordingFinalizing = saved.recordingFinalizing; fileTranscriptionRunning = saved.fileTranscriptionRunning;
      workletNode = saved.workletNode; speakerBackfillRunning = saved.speakerBackfillRunning;
    }
  });
  if (!result.locked || !result.restored) {
    throw new Error("SPEAKER_BACKFILL_EDIT_LOCK_E2E: transcript edit lock/restore failed " + JSON.stringify(result));
  }
  console.log("SPEAKER_BACKFILL_EDIT_LOCK_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifySpeakerBackfillMultiChunkOffsets(page) {
  const result = await page.evaluate(() => {
    const saved = {
      value: textArea.value,
      logicalLength: transcriptLogicalLength,
      segments: JSON.parse(JSON.stringify(transcriptSegments)),
      storedText: localStorage.getItem(TRANSCRIPT_KEY),
      storedSegments: localStorage.getItem("vnnTranscriptSegments")
    };
    const original = "[00:00:01] alpha\n[00:00:02] beta\n[00:00:03] gamma";
    try {
      textArea.value = original;
      transcriptLogicalLength = original.length;
      transcriptSegments = [
        { t0: 1, t1: 1.5, start: 11, end: 16, labelStart: 0, labelEnd: 11, speaker: "" },
        { t0: 2, t1: 2.5, start: 28, end: 32, labelStart: 17, labelEnd: 28, speaker: "" },
        { t0: 3, t1: 3.5, start: 44, end: 49, labelStart: 33, labelEnd: 44, speaker: "" }
      ];
      applySpeakerBackfill([
        { id: "2", speaker: "S3" },
        { id: "0", speaker: "S1" },
        { id: "1", speaker: "S2" }
      ]);
      return {
        text: textArea.value,
        logicalLength: transcriptLogicalLength,
        actualLength: textArea.value.length,
        timestamps: transcriptSegments.map(segment => [segment.t0, segment.t1]),
        rangesValid: transcriptSegments.every(segment =>
          textArea.value.slice(segment.start, segment.end) ===
          ["alpha", "beta", "gamma"][transcriptSegments.indexOf(segment)]
        )
      };
    } finally {
      textArea.value = saved.value;
      transcriptLogicalLength = saved.logicalLength;
      transcriptSegments = saved.segments;
      if (transcriptPersistTimer) clearTimeout(transcriptPersistTimer);
      transcriptPersistTimer = 0;
      if (saved.storedText === null) localStorage.removeItem(TRANSCRIPT_KEY);
      else localStorage.setItem(TRANSCRIPT_KEY, saved.storedText);
      if (saved.storedSegments === null) localStorage.removeItem("vnnTranscriptSegments");
      else localStorage.setItem("vnnTranscriptSegments", saved.storedSegments);
    }
  });
  const expected = "[00:00:01] [S1] alpha\n[00:00:02] [S2] beta\n[00:00:03] [S3] gamma";
  if (result.text !== expected || result.logicalLength !== result.actualLength ||
      JSON.stringify(result.timestamps) !== JSON.stringify([[1, 1.5], [2, 2.5], [3, 3.5]]) ||
      !result.rangesValid) {
    throw new Error("SPEAKER_BACKFILL_MULTI_CHUNK_E2E: text/offset/timestamp integrity failed " + JSON.stringify(result));
  }
  console.log("SPEAKER_BACKFILL_MULTI_CHUNK_E2E_SUCCESS");
}

async function verifySpeakerLabelPreservesTimestamp(page) {
  const result = await page.evaluate(() => {
    const saved = {
      value: textArea.value, segments: transcriptSegments, logicalLength: transcriptLogicalLength,
      storedText: localStorage.getItem(TRANSCRIPT_KEY),
      storedSegments: localStorage.getItem("vnnTranscriptSegments")
    };
    textArea.value = "[12:34:56] 元の本文";
    transcriptLogicalLength = textArea.value.length;
    transcriptSegments = [{ id: "timestamp-test", t0: 4.25, t1: 5.75, start: 11, end: 15, labelStart: 0, labelEnd: 11, speaker: "", speakerName: "" }];
    applySpeakerBackfill([{ id: "0", speaker: "speaker_0" }]);
    const segment = transcriptSegments[0];
    const actual = { text: textArea.value, t0: segment.t0, t1: segment.t1, body: textArea.value.slice(segment.start, segment.end) };
    textArea.value = saved.value;
    transcriptSegments = saved.segments;
    transcriptLogicalLength = saved.logicalLength;
    if (saved.storedText === null) localStorage.removeItem(TRANSCRIPT_KEY);
    else localStorage.setItem(TRANSCRIPT_KEY, saved.storedText);
    if (saved.storedSegments === null) localStorage.removeItem("vnnTranscriptSegments");
    else localStorage.setItem("vnnTranscriptSegments", saved.storedSegments);
    fitTranscriptArea();
    updatePlaybackAvailability();
    return actual;
  });
  if (result.text !== "[12:34:56] [speaker_0] 元の本文" || result.t0 !== 4.25 || result.t1 !== 5.75 || result.body !== "元の本文") {
    throw new Error("SPEAKER_LABEL_TIMESTAMP_E2E: label insertion changed timestamp or utterance text " + JSON.stringify(result));
  }
  console.log("SPEAKER_LABEL_TIMESTAMP_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifyVideoSeekToStart(page) {
  const result = await page.evaluate(async () => {
    const listeners = new Map();
    const media = {
      readyState: 1,
      duration: 30,
      seeking: false,
      _time: 18,
      addEventListener(type, callback) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(callback);
      },
      removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
      get currentTime() { return this._time; },
      set currentTime(value) {
        this._time = Number(value);
        this.seeking = true;
        queueMicrotask(() => {
          this.seeking = false;
          for (const callback of [...(listeners.get("seeked") || [])]) callback();
        });
      }
    };
    await seekMediaToStart(media);
    return { currentTime: media.currentTime, seeking: media.seeking };
  });
  if (result.currentTime !== 0 || result.seeking) {
    throw new Error("VIDEO_SEEK_START_E2E: transcription did not wait for the source-start seek " + JSON.stringify(result));
  }
  console.log("VIDEO_SEEK_START_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifyVideoPlaybackAudioRoute(page) {
  const result = await page.evaluate(async () => {
    const saved = { context: audioContext, source: videoSourceNode, connected: videoPlaybackConnected, promise: videoPlaybackConnectionPromise, worklet: workletNode, node: sourceNode };
    const calls = [];
    const fakeContext = { state: "suspended", destination: {}, resume: async function () { this.state = "running"; } };
    const fakeSource = { connect(target) { calls.push(target); }, disconnect() { calls.push("disconnect"); } };
    audioContext = fakeContext;
    videoSourceNode = fakeSource;
    videoPlaybackConnected = false;
    videoPlaybackConnectionPromise = null;
    workletNode = null;
    sourceNode = null;
    await ensureVideoPlaybackOutput();
    const actual = { connected: videoPlaybackConnected, contextResumed: fakeContext.state === "running", destinationConnected: calls[0] === fakeContext.destination };
    audioContext = saved.context; videoSourceNode = saved.source; videoPlaybackConnected = saved.connected;
    videoPlaybackConnectionPromise = saved.promise; workletNode = saved.worklet; sourceNode = saved.node;
    return actual;
  });
  if (!result.connected || !result.contextResumed || !result.destinationConnected) {
    throw new Error("VIDEO_PLAYBACK_AUDIO_ROUTE_E2E: video source was not reconnected to audible output " + JSON.stringify(result));
  }
  console.log("VIDEO_PLAYBACK_AUDIO_ROUTE_E2E_SUCCESS " + JSON.stringify(result));
}

async function verifyVideoFileTranscription(page) {
  const videoFixturePath = process.env.PWA_TEST_VIDEO;
  if (!videoFixturePath) throw new Error("VIDEO_FILE_E2E: PWA_TEST_VIDEO must point to a finalized WebM fixture");
  const buffer = require("node:fs").readFileSync(videoFixturePath);
  const fixture = { size: buffer.length, mimeType: "video/webm" };
  if (!buffer.length) throw new Error("VIDEO_FILE_E2E: generated WebM fixture is empty");
  await page.locator("#audioFileInput").setInputFiles({
    name: "file-pipeline-e2e.webm", mimeType: fixture.mimeType, buffer
  });
  try {
    await page.waitForFunction(() => {
      const video = document.querySelector("#videoPreview");
      return video && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0;
    }, undefined, { timeout: 30000 });
  } catch (error) {
    const mediaState = await page.evaluate(() => {
      const video = document.querySelector("#videoPreview");
      return { exists: !!video, readyState: video?.readyState, networkState: video?.networkState,
        duration: video?.duration, errorCode: video?.error?.code, errorMessage: video?.error?.message,
        source: video?.currentSrc, fileSelected: typeof videoFile !== "undefined" && !!videoFile, fileName: typeof videoFile !== "undefined" ? videoFile?.name : null,
        previewHidden: video?.hidden };
    });
    throw new Error("VIDEO_FILE_E2E: video metadata did not load: " + JSON.stringify(mediaState) + "; " + error.message);
  }
  const prepared = await page.evaluate(async () => {
    const video = document.querySelector("#videoPreview");
    video.currentTime = Math.min(0.6, video.duration / 2);
    if (video.seeking) await new Promise(resolve => video.addEventListener("seeked", resolve, { once: true }));
    window.__videoPcmBlocks = 0;
    window.__videoTimelineSegments = [];
    window.__videoPlayStartTime = null;
    window.__videoOriginalPostMessage = asrWorker.postMessage;
    asrWorker.postMessage = function (message, transfer) {
      if (message?.type === "audio") window.__videoPcmBlocks++;
      return window.__videoOriginalPostMessage.call(this, message, transfer);
    };
    window.__videoOriginalPlay = video.play;
    video.play = function (...args) {
      window.__videoPlayStartTime = this.currentTime;
      return window.__videoOriginalPlay.apply(this, args);
    };
    window.__videoOriginalTimelineAppend = filePcmTimeline.append;
    filePcmTimeline.append = function (segment) {
      window.__videoTimelineSegments.push({ ...segment });
      return window.__videoOriginalTimelineAppend.call(this, segment);
    };
    return { duration: video.duration, beforeStart: video.currentTime };
  });
  if (prepared.beforeStart < 0.1) throw new Error("VIDEO_FILE_E2E: fixture did not enter a non-zero seek position");
  await page.locator("#fileTranscribeBtn").click();
  await page.waitForFunction(() =>
    (document.querySelector("#statusText")?.textContent || "").includes("動画の文字起こしが完了しました"),
    undefined, { timeout: 120000 }
  );
  await page.waitForFunction(() => !document.querySelector("#fileTranscribeBtn")?.disabled, undefined, { timeout: 30000 });
  const result = await page.evaluate(() => {
    const video = document.querySelector("#videoPreview");
    const actual = {
      pcmBlocks: window.__videoPcmBlocks,
      playStartTime: window.__videoPlayStartTime,
      duration: video.duration,
      currentTime: video.currentTime,
      playbackRate: video.playbackRate,
      timeline: window.__videoTimelineSegments,
      workerReady: !!asrWorker && asrReady,
      pendingAcks: offlinePcmTransport.pendingCount,
      workletReleased: workletNode === null && sourceNode === null
    };
    if (asrWorker && window.__videoOriginalPostMessage) asrWorker.postMessage = window.__videoOriginalPostMessage;
    if (window.__videoOriginalPlay) video.play = window.__videoOriginalPlay;
    if (window.__videoOriginalTimelineAppend) filePcmTimeline.append = window.__videoOriginalTimelineAppend;
    return actual;
  });
  if (result.pcmBlocks < 1 || result.playStartTime > 0.05 ||
      result.currentTime < result.duration - 0.12 || result.playbackRate !== 1 ||
      !result.timeline.length || !result.workerReady || result.pendingAcks !== 0 ||
      !result.workletReleased) {
    throw new Error("VIDEO_FILE_E2E: playback capture, source-start seek, timeline, or cleanup failed " + JSON.stringify(result));
  }
  const timelineCheck = await page.evaluate(segments => {
    const timeline = new VnnFilePipeline.MediaTimeline();
    segments.forEach(segment => timeline.append(segment));
    return {
      first: timeline.map(segments[0].pcmStart),
      last: timeline.map(segments[segments.length - 1].pcmEnd),
      monotonic: segments.every((segment, index) => index === 0 ||
        segment.pcmStart >= segments[index - 1].pcmEnd - 0.001)
    };
  }, result.timeline);
  if (timelineCheck.first > 0.1 || timelineCheck.last < result.duration - 0.25 || !timelineCheck.monotonic) {
    throw new Error("VIDEO_FILE_E2E: PCM-to-media timeline mapping failed " + JSON.stringify({ result, timelineCheck }));
  }
  console.log("VIDEO_FILE_TRANSCRIPTION_E2E_SUCCESS " + JSON.stringify({
    fixtureBytes: fixture.size, pcmBlocks: result.pcmBlocks,
    sourceStartedAt: result.playStartTime, duration: result.duration,
    timelineSegments: result.timeline.length, cleanup: result.workletReleased
  }));
}

async function verifyVideoChunkPlayback(page) {
  const result = await page.evaluate(async () => {
    const video = document.querySelector("#videoPreview");
    const original = { play: video.play, pause: video.pause, file: videoFile, audio: audioBlob, segments: transcriptSegments };
    let time = 0, paused = true;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => time, set: value => { time = Number(value); video.dispatchEvent(new Event("seeked")) } });
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    video.play = async () => { paused = false };
    video.pause = () => { paused = true };
    videoFile = new File(["video"], "fixture.mp4", { type: "video/mp4" });
    audioBlob = null;
    transcriptSegments = [{ id: "video-test", start: 0, end: 5, labelStart: 0, labelEnd: 0, t0: 1, t1: 2, speaker: "" }];
    updatePlaybackAvailability();
    await playTappedChunk(1);
    const started = !video.paused && Math.abs(video.currentTime - 1) < 0.01;
    stopChunkPlayback();
    const cancelled = video.paused && chunkPlaybackEnd === null;
    await playTappedChunk(1);
    video.currentTime = 2.1;
    video.dispatchEvent(new Event("timeupdate"));
    const stopped = video.paused && chunkPlaybackEnd === null;
    video.play = original.play; video.pause = original.pause;
    delete video.currentTime; delete video.paused;
    videoFile = original.file; audioBlob = original.audio; transcriptSegments = original.segments;
    updatePlaybackAvailability();
    return { started, cancelled, stopped };
  });
  if (!result.started || !result.cancelled || !result.stopped) throw new Error("VIDEO_CHUNK_PLAYBACK_E2E: video chunk did not start/stop " + JSON.stringify(result));
  console.log("VIDEO_CHUNK_PLAYBACK_E2E_SUCCESS " + JSON.stringify(result));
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
    area.value = "後発話";
    transcriptLogicalLength = area.value.length;
    transcriptSegments = [{ t0: 10, t1: 11, start: 0, end: 3, labelStart: 0, labelEnd: 0, speaker: "", speakerName: "" }];
    transcriptQueue.length = 0;
    settings.insertPosition = "time";
    enqueueTranscriptUtterance("", "", "先行文", { t0: 5, t1: 6 });
    await new Promise(resolve => {
      const check = () => transcriptQueue.length ? setTimeout(check, 0) : setTimeout(resolve, 0);
      check();
    });
    const time = { value: area.value, earlier: transcriptSegments.find(segment => segment.t0 === 5), later: transcriptSegments.find(segment => segment.t0 === 10) };
    area.value = saved.value;
    transcriptLogicalLength = saved.logicalLength;
    transcriptSegments = saved.segments;
    settings.insertPosition = saved.position;
    fitTranscriptArea();
    flushTranscriptPersistence();
    updatePlaybackAvailability();
    return { top, bottom, time };
  });
  if (result.top.value !== "新しい文\n既存文" ||
      result.bottom.value !== "既存文\n追加文" ||
      result.top.segment.start !== 0 || result.bottom.segment.start !== "既存文\n".length ||
      result.time.value !== "先行文\n後発話" ||
      result.time.earlier.start !== 0 || result.time.later.start !== "先行文\n".length) {
    throw new Error("TRANSCRIPT_INSERTION_E2E: wrong order or segment offsets " + JSON.stringify(result));
  }
  console.log("TRANSCRIPT_INSERTION_E2E_SUCCESS");
}

async function verifyServiceWorkerShellRevision(page) {
  const state = await page.evaluate(async () => {
    const names = await caches.keys();
    const current = await caches.open("voice-memo-shell-v43");
    const requests = await current.keys();
    const paths = requests.map(request => new URL(request.url).pathname);
    return {
      controller: !!navigator.serviceWorker?.controller,
      names,
      hasApp: paths.some(path => path.endsWith("/app.js")),
      hasWorker: paths.some(path => path.endsWith("/web/wasm/asr-worker.js")),
      hasAudioSource: paths.some(path => path.endsWith("/web/audio/audio-source.js")),
      hasFilePipeline: paths.some(path => path.endsWith("/web/audio/file-pipeline.js")),
      hasAudioResampler: paths.some(path => path.endsWith("/web/audio/audio-resampler.js")),
      pipelineRuntime: !!window.VnnFilePipeline?.PcmAckTransport
    };
  });
  if (!state.controller || !state.names.includes("voice-memo-shell-v43") ||
      state.names.includes("voice-memo-shell-v42") || !state.hasApp ||
      !state.hasWorker || !state.hasAudioSource || !state.hasFilePipeline || !state.hasAudioResampler || !state.pipelineRuntime) {
    throw new Error("SERVICE_WORKER_SHELL_E2E: stale or incomplete shell cache " + JSON.stringify(state));
  }
  console.log("SERVICE_WORKER_SHELL_E2E_SUCCESS " + JSON.stringify(state));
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

async function verifySelectableSharing(page) {
  const result = await page.evaluate(async () => {
    const saved = {
      text: textArea.value,
      segments: transcriptSegments,
      audioBlob,
      videoFile,
      share: navigator.share,
      canShare: navigator.canShare
    };
    let captured = null;
    try {
      textArea.value = "共有テスト";
      transcriptSegments = [{ t0: 1.25, t1: 2.5, start: 0, end: 5, labelStart: 0, labelEnd: 0, speaker: "S1", speakerName: "話者1" }];
      audioBlob = new Blob(["audio"], { type: "audio/webm" });
      videoFile = new File(["video"], "clip.mp4", { type: "video/mp4" });
      navigator.canShare = () => true;
      navigator.share = async payload => { captured = payload; };
      document.querySelector("#shareBtn").click();
      const dialogOpen = document.querySelector("#shareDialog").classList.contains("open");
      for (const input of document.querySelectorAll("[data-share-kind]")) input.checked = true;
      document.querySelector("#shareConfirm").click();
      await new Promise(resolve => setTimeout(resolve, 0));
      return {
        dialogOpen,
        names: captured?.files?.map(file => file.name) || [],
        srt: await captured?.files?.find(file => file.name.endsWith(".srt"))?.text()
      };
    } finally {
      document.querySelector("#shareDialog").classList.remove("open");
      textArea.value = saved.text;
      transcriptSegments = saved.segments;
      audioBlob = saved.audioBlob;
      videoFile = saved.videoFile;
      navigator.share = saved.share;
      navigator.canShare = saved.canShare;
    }
  });
  const expected = ["transcription.txt", "transcription.srt", "recording.webm", "clip.mp4", "transcription-data.json"];
  if (!result.dialogOpen || expected.some(name => !result.names.includes(name)) ||
      !result.srt?.includes("00:00:01,250 --> 00:00:02,500") || !result.srt.includes("話者1: 共有テスト")) {
    throw new Error("SHARE_FORMAT_E2E: wrong selection or generated file content " + JSON.stringify(result));
  }
  console.log("SHARE_FORMAT_E2E_SUCCESS");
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
  // Capture the staged stop/finalization feedback while triggering the real stop handler.
  await page.evaluate(() => {
    window.__stopStages = [];
    const target = document.querySelector("#statusText");
    window.__stopStatusObserver = new MutationObserver(() => window.__stopStages.push(target?.textContent || ""));
    window.__stopStatusObserver.observe(target, { subtree: true, childList: true, characterData: true });
  });
  await page.locator("#stopBtn").evaluate(button => button.click());
  await waitForTranscript(page, label, previousText);
  await page.waitForFunction(() => !document.querySelector("#recordBtn")?.disabled, undefined, { timeout: 30000 });
  // Wait until every recognized segment has been fully typed into the textarea.
  await page.waitForFunction(() => {
    const textLength = document.querySelector("#text")?.value?.length || 0;
    const segments = JSON.parse(localStorage.getItem("vnnTranscriptSegments") || "[]");
    return segments.length > 0 && segments.every(segment => Number(segment.end) <= textLength);
  }, undefined, { timeout: 30000 });
  const stopStages = await page.evaluate(() => {
    window.__stopStatusObserver?.disconnect();
    return window.__stopStages || [];
  });
  if (!stopStages.some(value => value.includes("入力を停止しています")) ||
      !stopStages.some(value => value.includes("ASRが最後の認識結果を確定しています")) ||
      !stopStages.some(value => value.includes("音声データを保存しています"))) {
    throw new Error(label + ": stop progress stages missing: " + JSON.stringify(stopStages));
  }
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
    await verifyServiceWorkerShellRevision(page);
    await verifyFloatingPlaybackButton(page);
    await verifyFileSettingsSteppers(page);
    await verifyResponsiveSettingsLayout(page);
    await verifySettingsCategoryNavigationAndDictionary(page);
    await verifyTranscriptModeControls(page);
    await verifyTranscriptInsertionOrder(page);
    await verifySystemAudioCaptureOptions(page);
    await verifyVideoSeekToStart(page);
    await verifySelectableSharing(page);
    await startAndRecognize(page, "ONLINE");
    await verifyFilePreviewAndTranscription(page);
    // The playback test needs the recording and transcript produced above.
    // Cancellation/Clear deliberately removes both, so exercise chunk playback first.
    await verifyTappedChunkPlayback(page);
    await verifyFileCancellationRollback(page);
    await verifySpeakerLabelPreservesTimestamp(page);
    await verifySpeakerBackfillChronologicalOrder(page);
    await verifySpeakerCaptureOverflowFails(page);
    await verifySpeakerBackfillLocksTranscriptEditing(page);
    await verifySpeakerBackfillMultiChunkOffsets(page);
    await verifyVideoPlaybackAudioRoute(page);
    await verifyVideoFileTranscription(page);
    await verifyVideoChunkPlayback(page);
    await startAndRecognize(page, "ONLINE_SECOND_SESSION");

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

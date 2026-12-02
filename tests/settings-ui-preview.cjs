const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

(async () => {
  const out = path.join(process.cwd(), "settings-ui-preview");
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const viewports = [
    { name: "narrow-320", width: 320, height: 720 },
    { name: "mobile-390", width: 390, height: 844 },
    { name: "tablet-768", width: 768, height: 1024 },
    { name: "landscape-667", width: 667, height: 375 }
  ];
  const categories = [
    { key: "top", label: "設定トップ" },
    { key: "audio", label: "音声入力" },
    { key: "transcription", label: "文字起こし" },
    { key: "recognition", label: "認識設定" },
    { key: "dictionary", label: "辞書管理" },
    { key: "speakers", label: "話者管理" }
  ];
  const gallery = [];
  for (const viewport of viewports) {
    const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1 });
    await page.goto("http://127.0.0.1:4173/", { waitUntil: "domcontentloaded" });
    await page.locator("#settingsBtn").click();
    await page.locator("#settingsPanel.open").waitFor();
    for (const category of categories) {
      if (category.key === "top") {
        if (!(await page.locator("#settingsTopView").isVisible())) {
          await page.locator("#settingsBack").click();
        }
      } else {
        if (await page.locator("#settingsBack").isVisible()) await page.locator("#settingsBack").click();
        await page.locator('[data-settings-category="' + category.key + '"]').click();
        await page.locator('[data-settings-view="' + category.key + '"]:not([hidden])').waitFor();
      }
      const name = viewport.name + "-" + category.key + ".png";
      const target = path.join(out, name);
      await page.screenshot({ path: target, fullPage: false });
      const metrics = await page.evaluate(() => {
        const sheet = document.querySelector("#settingsSheet");
        const rect = sheet.getBoundingClientRect();
        return {
          viewport: innerWidth + "x" + innerHeight,
          documentWidth: document.documentElement.scrollWidth,
          sheetWidth: sheet.clientWidth,
          sheetScrollWidth: sheet.scrollWidth,
          sheetHeight: sheet.clientHeight,
          sheetScrollHeight: sheet.scrollHeight,
          horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1 || sheet.scrollWidth > sheet.clientWidth + 1,
          sheetBounds: { left: Math.round(rect.left), right: Math.round(rect.right) }
        };
      });
      gallery.push({ file: name, viewport: viewport.name, category: category.label, metrics });
      if (metrics.horizontalOverflow) {
        console.warn("VISUAL_OVERFLOW " + name + " " + JSON.stringify(metrics));
      }
    }
    await page.close();
  }
  const rows = gallery.map(item =>
    '<section><h2>' + item.viewport + ' / ' + item.category + '</h2><img src="' + item.file + '"><pre>' +
    JSON.stringify(item.metrics, null, 2) + '</pre></section>'
  ).join("\n");
  const html = '<!doctype html><meta charset="utf-8"><title>Settings UI Preview</title>' +
    '<style>body{font:14px system-ui;margin:20px;background:#f3f3f3;color:#222}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px}section{background:white;padding:12px;border-radius:12px;min-width:0}img{width:100%;height:auto;border:1px solid #ddd;border-radius:8px}pre{white-space:pre-wrap;font-size:11px}</style>' +
    '<h1>Settings UI Preview</h1><p>Preview only. Not deployed to GitHub Pages.</p><main>' + rows + '</main>';
  fs.writeFileSync(path.join(out, "index.html"), html);
  fs.writeFileSync(path.join(out, "metrics.json"), JSON.stringify(gallery, null, 2));
  const dictionaryPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await dictionaryPage.goto("http://127.0.0.1:4173/", { waitUntil: "domcontentloaded" });
  await dictionaryPage.locator("#settingsBtn").click();
  await dictionaryPage.locator('[data-settings-category="dictionary"]').click();
  const dictionaryLayout = await dictionaryPage.evaluate(() => {
    const textarea = document.querySelector("#dictionaryEntries").getBoundingClientRect();
    const importButton = document.querySelector("#dictionaryAdd").getBoundingClientRect();
    const nounButton = document.querySelector("#dictionaryExtractNouns").getBoundingClientRect();
    return {
      textareaWidth: Math.round(textarea.width),
      importButtonWidth: Math.round(importButton.width),
      nounButtonWidth: Math.round(nounButton.width),
      nounButtonHeight: Math.round(nounButton.height),
      correctionButtonRemoved: !document.querySelector("#dictionaryAddCorrection")
    };
  });
  if (dictionaryLayout.importButtonWidth !== dictionaryLayout.textareaWidth ||
      dictionaryLayout.nounButtonWidth < dictionaryLayout.textareaWidth - 32 ||
      dictionaryLayout.nounButtonHeight < 44 || !dictionaryLayout.correctionButtonRemoved) {
    throw new Error("Dictionary action sizing is inconsistent: " + JSON.stringify(dictionaryLayout));
  }
  await dictionaryPage.locator("#settingsClose").click();
  await dictionaryPage.locator("#modeToggle").click();
  await dictionaryPage.locator("#text").fill("神戸市の音声認識を確認します。神戸市で音声認識をテストします。");
  await dictionaryPage.locator("#settingsBtn").click();
  await dictionaryPage.locator("#settingsPanel.open").waitFor();
  await dictionaryPage.locator('[data-settings-category="dictionary"]').click();
  await dictionaryPage.locator("#dictionaryExtractNouns").click();
  const nounCandidateCount = await dictionaryPage.locator("#dictionaryNounCandidates input[type=checkbox]").count();
  if (nounCandidateCount < 1) throw new Error("Japanese noun candidate extraction returned no candidates");
  await dictionaryPage.locator("#dictionaryNounCandidates button").click();
  const nounRegistration = await dictionaryPage.evaluate(() => JSON.parse(localStorage.getItem("vnnSettings") || "{}").dictionary || []);
  if (!nounRegistration.length || nounRegistration.some(item => !item.word || item.reading !== "")) {
    throw new Error("Noun candidate registration failed: " + JSON.stringify(nounRegistration));
  }
  await dictionaryPage.locator("#dictionaryList .dictionary-actions button").first().click();
  await dictionaryPage.locator("#dictionaryList .dictionary-edit").waitFor();
  await dictionaryPage.locator("#dictionaryList .dictionary-editor button").first().click();
  if (await dictionaryPage.locator("#dictionaryList .dictionary-edit").count()) {
    throw new Error("Extracted noun entry could not be saved before adding its reading");
  }
  await dictionaryPage.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("vnnSettings") || "{}");
    settings.dictionary = [];
    localStorage.setItem("vnnSettings", JSON.stringify(settings));
  });
  await dictionaryPage.reload({ waitUntil: "domcontentloaded" });
  await dictionaryPage.locator("#settingsBtn").click();
  await dictionaryPage.locator('[data-settings-category="dictionary"]').click();
  await dictionaryPage.locator("#settingsBack").click();
  await dictionaryPage.locator('[data-settings-category="speakers"]').click();
  const speakerLayout = await dictionaryPage.evaluate(() => {
    const input = document.querySelector("#speakerInput").getBoundingClientRect();
    const add = document.querySelector("#speakerAdd").getBoundingClientRect();
    return { inputRight: Math.round(input.right), buttonLeft: Math.round(add.left), buttonRight: Math.round(add.right), viewport: innerWidth };
  });
  if (speakerLayout.buttonRight > speakerLayout.viewport + 1 || speakerLayout.inputRight > speakerLayout.buttonLeft + 2) {
    throw new Error("Speaker controls overlap or overflow: " + JSON.stringify(speakerLayout));
  }
  await dictionaryPage.locator("#settingsBack").click();
  await dictionaryPage.locator('[data-settings-category="dictionary"]').click();
  await dictionaryPage.locator("#dictionaryEntries").fill("檸檬　れもん　レモン、Lemon\n珈琲:こーひー,コーヒー/Coffee\n不正な行");
  await dictionaryPage.locator("#dictionaryAdd").focus();
  const normalizedDictionaryInput = await dictionaryPage.locator("#dictionaryEntries").inputValue();
  if (normalizedDictionaryInput !== "檸檬:れもん,レモン/Lemon\n珈琲:こーひー,コーヒー/Coffee\n不正な行") {
    throw new Error("Dictionary legacy format normalization failed: " + normalizedDictionaryInput);
  }
  await dictionaryPage.locator("#dictionaryAdd").click();
  const dictionaryCheck = await dictionaryPage.evaluate(() => ({
    entries: JSON.parse(localStorage.getItem("vnnSettings") || "{}").dictionary || [],
    remainingInput: document.querySelector("#dictionaryEntries").value
  }));
  if (dictionaryCheck.entries.length !== 2 ||
      dictionaryCheck.entries[0].word !== "檸檬" ||
      dictionaryCheck.entries[0].reading !== "れもん" ||
      dictionaryCheck.entries[0].variants.join("|") !== "レモン|Lemon" ||
      dictionaryCheck.entries[1].word !== "珈琲" ||
      dictionaryCheck.remainingInput !== "不正な行") {
    throw new Error("Dictionary import regression: " + JSON.stringify(dictionaryCheck));
  }
  const workerSource = fs.readFileSync(path.join(process.cwd(), "web/wasm/asr-worker.js"), "utf8");
  if (!workerSource.includes('dictionary=/data/terms.json;hotwords_score=1.5') ||
      !workerSource.includes('runtime.FS.writeFile("/data/terms.json"')) {
    throw new Error("ASR worker dictionary bridge is missing");
  }
  await dictionaryPage.close();
  await browser.close();
  console.log("DICTIONARY_IMPORT_AND_WORKER_BRIDGE_PASS entries=" + dictionaryCheck.entries.length);
  console.log("SETTINGS_UI_PREVIEW_COMPLETE screenshots=" + gallery.length);
})().catch(error => { console.error(error); process.exit(1); });

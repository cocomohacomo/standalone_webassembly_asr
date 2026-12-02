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
  await browser.close();
  console.log("SETTINGS_UI_PREVIEW_COMPLETE screenshots=" + gallery.length);
})().catch(error => { console.error(error); process.exit(1); });

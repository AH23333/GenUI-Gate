// Brand asset renderer: renders the static brand sources in site/assets/
// (logo / favicon / og card / README hero banner) with the Playwright
// Chromium the e2e suite already uses. Static HTML only - no servers.
//
// Modes:
//   node render-brand.mjs candidates <html> <png>   - one-off candidate sheet
//   node render-brand.mjs final                     - render all brand assets
//
// "final" renders (into site/assets/):
//   favicon.png  64x64   fallback for browsers without SVG favicons
//   og.png       1200x630 social share card (from og.html)
//   hero.png     1280x640 README banner (from hero.html; same framing the
//                shoot-assets.mjs pipeline uses, minus the server screenshots)
import { chromium } from "@playwright/test";
import { resolve } from "node:path";

const assetsDir = resolve(import.meta.dirname, "../../../site/assets");

async function render(page, htmlPath, pngPath, width, height, scale = 1) {
  await page.setViewportSize({ width, height });
  await page.goto("file:///" + resolve(htmlPath).replaceAll("\\", "/"));
  await page.waitForTimeout(120);
  await page.screenshot({ path: resolve(pngPath) });
  console.log(`wrote ${resolve(pngPath)} (${width}x${height}@${scale})`);
}

const browser = await chromium.launch();

if (process.argv[2] === "candidates") {
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 800 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("file:///" + resolve(process.argv[3]).replaceAll("\\", "/"));
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(process.argv[4]), fullPage: true });
  console.log(`wrote ${resolve(process.argv[4])}`);
  await ctx.close();
} else if (process.argv[2] === "final") {
  // favicon fallback (64x64 @2x for crispness, declared sizes="64x64" is fine at 128px actual)
  const favCtx = await browser.newContext({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 2 });
  await render(await favCtx.newPage(), `${assetsDir}/favicon.svg`, `${assetsDir}/favicon.png`, 64, 64, 2);
  await favCtx.close();
  // social card
  const ogCtx = await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await render(await ogCtx.newPage(), `${assetsDir}/og.html`, `${assetsDir}/og.png`, 1200, 630, 1);
  await ogCtx.close();
  // README hero banner (framing identical to shoot-assets.mjs)
  const heroCtx = await browser.newContext({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 2 });
  await render(await heroCtx.newPage(), `${assetsDir}/hero.html`, `${assetsDir}/hero.png`, 1280, 640, 2);
  await heroCtx.close();
} else {
  console.error("usage: node render-brand.mjs candidates <html> <png> | final");
  process.exitCode = 1;
}

await browser.close();

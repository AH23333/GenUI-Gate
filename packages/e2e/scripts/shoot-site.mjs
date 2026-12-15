// Screenshot the marketing site pages for visual QA.
// Mirrors the pages.yml Assemble layout: run check-site preview dir first,
// or point --root at any assembled _site.
// Usage: node shoot-site.mjs --root <assembled-site-dir> --out <shot-dir>
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const argOf = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const root = resolve(argOf("--root") ?? "../site");
const outDir = resolve(argOf("--out") ?? "../../../../../Temp/deveco/site-shots");
mkdirSync(outDir, { recursive: true });

const pages = [
  { file: "index.html", shot: "site-home.png" },
  { file: "cli.html", shot: "site-cli.png" },
  { file: "runtime.html", shot: "site-runtime.png" },
  { file: "gqf.html", shot: "site-gqf.png" },
];

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();

for (const { file, shot } of pages) {
  await page.goto("file://" + resolve(root, file).replaceAll("\\", "/"), { waitUntil: "load" });
  // let entrance animations (rise/tl) finish; longest tl chain is ~3.7s
  await page.waitForTimeout(4600);
  // force scroll-reveals visible (below-fold .reveal would stay opacity:0 in a static shot)
  await page.evaluate(() => {
    document.querySelectorAll(".reveal").forEach((el) => el.classList.add("in"));
  });
  await page.waitForTimeout(1100);
  const errors = [];
  const badImgs = await page.evaluate(() =>
    [...document.images].filter((img) => !img.complete || img.naturalWidth === 0).map((img) => img.getAttribute("src"))
  );
  if (badImgs.length) errors.push("broken images: " + badImgs.join(", "));
  const failedReq = [];
  page.on("requestfailed", (req) => failedReq.push(req.url()));
  await page.screenshot({ path: resolve(outDir, shot) });
  if (errors.length) console.log(`FAIL ${file}: ${errors.join("; ")}`);
  else console.log(`OK   ${file} -> ${shot}`);
}

await browser.close();

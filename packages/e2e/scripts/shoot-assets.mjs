// Promotional asset generator: renders site/assets/hero.html and shoots
// high-DPI product screenshots of the playground and the demo app with
// Playwright (the Chromium install already used by the e2e suite).
//
// Usage: node packages/e2e/scripts/shoot-assets.mjs
// - expects `pnpm playground` (4175) and `pnpm demo` (4173) servers;
//   spawns them when the ports are not answering, kills what it spawned.
// - writes PNGs into site/assets/ (repo root).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { chromium } from '@playwright/test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const assetsDir = path.join(repoRoot, 'site', 'assets');
const PLAYGROUND_PORT = 4175;
const DEMO_PORT = 4173;

const spawned = [];

function log(msg) {
  process.stdout.write(`[shoot] ${msg}\n`);
}

async function portAnswers(port) {
  try {
    const res = await fetch(`http://localhost:${port}/`);
    return res.ok || res.status === 301 || res.status === 302;
  } catch {
    return false;
  }
}

function spawnServer(task) {
  const child = spawn('pnpm', [task], { cwd: repoRoot, shell: true, stdio: 'ignore', detached: false });
  spawned.push(child);
  return child;
}

async function ensureServer(port, task) {
  if (await portAnswers(port)) {
    log(`port ${port} already serving, reusing`);
    return;
  }
  log(`spawning \`pnpm ${task}\` for port ${port}`);
  spawnServer(task);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (await portAnswers(port)) {
      log(`port ${port} is up`);
      return;
    }
  }
  throw new Error(`port ${port} did not come up within 60s`);
}

async function shootPlayground(page) {
  await page.goto(`http://localhost:${PLAYGROUND_PORT}/`, { waitUntil: 'networkidle' });
  await page.setViewportSize({ width: 1280, height: 900 });

  const scenarios = [
    { label: 'Passing spec', out: 'playground-pass.png', policy: null },
    { label: 'Blocked: 33-deep chain', out: 'playground-blocked.png', policy: null },
    { label: 'Dark pattern: fake urgency', out: 'playground-dark-pattern.png', policy: 'dark-pattern' },
  ];
  for (const scenario of scenarios) {
    await page.getByRole('button', { name: scenario.label }).click();
    if (scenario.policy) {
      await page.locator('#policy-select').selectOption(scenario.policy);
    }
    await page.locator('#audit-button').click();
    await page.waitForFunction(() => {
      const line = document.querySelector('#verdict-line');
      return line !== null && line.textContent !== null && line.textContent.length > 0;
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(assetsDir, scenario.out), fullPage: true });
    log(`wrote ${scenario.out}`);
  }
}

async function shootDemo(page) {
  await page.goto(`http://localhost:${DEMO_PORT}/`, { waitUntil: 'networkidle' });
  await page.setViewportSize({ width: 1280, height: 900 });

  // 1) pending-inert state: propose a goal, the preview renders inert.
  await page.locator('nav button[data-goal]').first().click();
  await page.waitForFunction(() => {
    const empty = document.querySelector('[data-testid="demo-empty"]');
    return empty === null;
  });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(assetsDir, 'demo-pending-inert.png'), fullPage: true });
  log('wrote demo-pending-inert.png');

  // 2) applied state: confirm the pending proposal.
  const apply = page.getByRole('button', { name: /^Apply$/ });
  if (await apply.count() > 0) {
    await apply.first().click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(assetsDir, 'demo-applied.png'), fullPage: true });
    log('wrote demo-applied.png');
  } else {
    log('no Apply button found, skipped demo-applied.png');
  }
}

async function shootHero(page) {
  const heroUrl = `file:///${path.join(assetsDir, 'hero.html').replaceAll('\\', '/')}`;
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.goto(heroUrl);
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(assetsDir, 'hero.png'), fullPage: false });
  log('wrote hero.png');
}

async function main() {
  fs.mkdirSync(assetsDir, { recursive: true });
  const browser = await chromium.launch();
  try {
    await ensureServer(PLAYGROUND_PORT, 'playground');
    await ensureServer(DEMO_PORT, 'demo');

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await shootPlayground(page);
    await shootDemo(page);
    await ctx.close();

    const heroCtx = await browser.newContext({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 2 });
    const heroPage = await heroCtx.newPage();
    await shootHero(heroPage);
    await heroCtx.close();
  } finally {
    await browser.close();
    for (const child of spawned) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
    log('done');
  }
}

main().catch((error) => {
  process.stderr.write(`[shoot] failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

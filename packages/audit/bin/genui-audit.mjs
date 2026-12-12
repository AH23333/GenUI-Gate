#!/usr/bin/env node
// Launcher: runs the bundled dist/main.mjs when present (published package),
// otherwise falls back to the TypeScript sources via tsx (dev workspace).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const args = process.argv.slice(2);

const distEntry = fileURLToPath(new URL('../dist/main.mjs', import.meta.url));
if (existsSync(distEntry)) {
  const child = spawnSync(process.execPath, [distEntry, ...args], { stdio: 'inherit' });
  process.exit(child.status ?? 1);
}

// Dev fallback: run the TypeScript entry via `node --import tsx`.
const require = createRequire(import.meta.url);
let tsxEntry;
try {
  tsxEntry = require.resolve('tsx');
} catch {
  console.error('genui-audit: "tsx" is not installed. Run `pnpm install` first.');
  process.exit(1);
}

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const child = spawnSync(
  process.execPath,
  ['--import', pathToFileURL(tsxEntry).href, entry, ...args],
  { stdio: 'inherit' },
);

process.exit(child.status ?? 1);

import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * CDN bundle build: esbuild bundles src/index.ts into a single minified
 * IIFE that assigns the audit pipeline to one global (`GenUIGate`), so any
 * page can drop it in with a plain <script> tag - zero install, zero
 * network after fetch. Same pure browser-safe pipeline the playground
 * bundles (KAN-005: core packages carry no runtime dependencies).
 */

export const GLOBAL_NAME = 'GenUIGate';
export const BUNDLE_FILENAME = 'genui-gate.iife.js';

const BANNER =
  '/*! GenUI Gate single-file bundle (Apache-2.0) - https://github.com/AH23333/GenUI-Gate */';

/** Build the bundle into `outDir` (created if missing); returns the output path. */
export async function buildCdnBundle(outDir: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const outfile = join(outDir, BUNDLE_FILENAME);
  await build({
    entryPoints: [join(dirname(fileURLToPath(import.meta.url)), 'index.ts')],
    outfile,
    bundle: true,
    format: 'iife',
    globalName: GLOBAL_NAME,
    platform: 'browser',
    target: 'es2020',
    minify: true,
    banner: { js: BANNER },
    sourcemap: false,
    logLevel: 'silent',
  });
  return outfile;
}

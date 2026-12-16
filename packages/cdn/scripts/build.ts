import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCdnBundle } from '../src/bundle';

/** Production build: single minified IIFE at dist/genui-gate.iife.js (global `GenUIGate`). */

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = await buildCdnBundle(join(packageRoot, 'dist'));
process.stdout.write(`cdn bundle built: ${outfile}\n`);

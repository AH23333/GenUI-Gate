import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Production build: esbuild bundle src/main.ts -> dist/main.js + copy index.html. Static, zero network. */

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(packageRoot, 'dist');

mkdirSync(distDir, { recursive: true });

await build({
  entryPoints: [join(packageRoot, 'src', 'main.ts')],
  outfile: join(distDir, 'main.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2020',
  minify: true,
  sourcemap: false,
  logLevel: 'info',
});

copyFileSync(join(packageRoot, 'index.html'), join(distDir, 'index.html'));
process.stdout.write(`playground built: ${join(distDir, 'index.html')} + main.js\n`);

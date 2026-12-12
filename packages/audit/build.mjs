import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/main.mjs',
  packages: 'bundle',
  legalComments: 'none',
  sourcemap: false,
  minify: false,
});

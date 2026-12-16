import { build } from 'esbuild';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** e2e harness server: esbuild bundles harness/src/{main,demo-main}.tsx -> dist/ + node:http static service.
 *  Also serves the built playground (../playground/dist) under /playground and the
 *  built CDN bundle (../cdn/dist) under /cdn so the shipped artifacts - the same
 *  files Pages deploys - are what e2e exercises. */

const PORT = 4174;
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playgroundDist = resolve(packageRoot, '..', 'playground', 'dist');
const cdnDist = resolve(packageRoot, '..', 'cdn', 'dist');

if (!existsSync(join(playgroundDist, 'index.html'))) {
  process.stderr.write('e2e serve: playground dist missing - run `pnpm --filter @genui/playground build` first\n');
  process.exit(1);
}

if (!existsSync(join(cdnDist, 'genui-gate.iife.js'))) {
  process.stderr.write('e2e serve: cdn bundle missing - run `pnpm --filter @genui/cdn build` first\n');
  process.exit(1);
}

mkdirSync(join(packageRoot, 'dist'), { recursive: true });

await build({
  entryPoints: [
    join(packageRoot, 'harness', 'src', 'main.tsx'),
    join(packageRoot, 'harness', 'src', 'demo-main.tsx'),
  ],
  outdir: join(packageRoot, 'dist'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  sourcemap: true,
  logLevel: 'info',
});

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const server = createServer((request, respondRaw) => {
  const respond = (status: number, body: string, type: string): void => {
    respondRaw.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
    respondRaw.end(body);
  };
  const url = request.url ?? '/';
  if (url === '/' || url === '/index.html') {
    respond(200, readFileSync(join(packageRoot, 'harness', 'index.html'), 'utf-8'), contentTypes['.html']!);
    return;
  }
  if (url === '/demo' || url === '/demo.html') {
    respond(200, readFileSync(join(packageRoot, 'harness', 'demo.html'), 'utf-8'), contentTypes['.html']!);
    return;
  }
  if (url === '/playground') {
    // Redirect so relative asset URLs in index.html (<script src="./main.js">)
    // resolve under /playground/ instead of the server root.
    respondRaw.writeHead(301, { location: '/playground/' });
    respondRaw.end();
    return;
  }
  if (url === '/playground/' || url === '/playground/index.html') {
    respond(200, readFileSync(join(playgroundDist, 'index.html'), 'utf-8'), contentTypes['.html']!);
    return;
  }
  if (url.startsWith('/cdn/')) {
    const relative = url.slice('/cdn/'.length);
    if (relative.includes('..')) {
      respond(400, 'bad request', 'text/plain; charset=utf-8');
      return;
    }
    try {
      const body = readFileSync(join(cdnDist, relative));
      const type = contentTypes[relative.slice(relative.lastIndexOf('.'))] ?? 'application/octet-stream';
      respondRaw.writeHead(200, { 'content-type': type, 'content-length': body.byteLength });
      respondRaw.end(body);
    } catch {
      respond(404, 'cdn asset not found - run `pnpm --filter @genui/cdn build` first', 'text/plain; charset=utf-8');
    }
    return;
  }
  if (url.startsWith('/playground/')) {
    const relative = url.slice('/playground/'.length);
    if (relative.includes('..')) {
      respond(400, 'bad request', 'text/plain; charset=utf-8');
      return;
    }
    try {
      const body = readFileSync(join(playgroundDist, relative));
      const type = contentTypes[relative.slice(relative.lastIndexOf('.'))] ?? 'application/octet-stream';
      respondRaw.writeHead(200, { 'content-type': type, 'content-length': body.byteLength });
      respondRaw.end(body);
    } catch {
      respond(404, 'playground asset not found - run `pnpm --filter @genui/playground build` first', 'text/plain; charset=utf-8');
    }
    return;
  }
  const relative = url.replace(/^\/+/, '');
  if (relative.includes('..')) {
    respond(400, 'bad request', 'text/plain; charset=utf-8');
    return;
  }
  try {
    const body = readFileSync(join(packageRoot, relative));
    const type = contentTypes[relative.slice(relative.lastIndexOf('.'))] ?? 'application/octet-stream';
    respondRaw.writeHead(200, { 'content-type': type, 'content-length': body.byteLength });
    respondRaw.end(body);
  } catch {
    respond(404, 'not found', 'text/plain; charset=utf-8');
  }
});

server.listen(PORT, () => {
  process.stdout.write(`e2e harness listening on http://localhost:${PORT}/\n`);
});

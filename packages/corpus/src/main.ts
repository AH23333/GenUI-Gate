import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliIo, CliPaths } from './cli';
import { runCorpusCli } from './cli';
import type { CorpusRoots } from './load';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(packageDir, '..', '..');

const roots: CorpusRoots = {
  officialRoot: join(repoRoot, 'packages', 'adapter-a2ui', 'test', 'fixtures', 'official'),
  communityRoot: join(packageDir, 'corpus'),
  officialDisplay: 'packages/adapter-a2ui/test/fixtures/official',
  communityDisplay: 'packages/corpus/corpus',
};

const paths: CliPaths = {
  manifestPath: join(packageDir, 'manifest.json'),
  distDir: join(packageDir, 'dist'),
};

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

/** Recursive POSIX-relative file listing under dir, sorted. */
function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const nested of walk(join(dir, entry.name))) {
        files.push(`${entry.name}/${nested}`);
      }
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
  }
  files.sort();
  return files;
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version;
  } catch {
    // fall through to placeholder
  }
  return '0.0.0';
}

const io: CliIo = {
  read(path) {
    return readFileSync(path, 'utf8');
  },
  list(dir) {
    return walk(dir);
  },
  exists(path) {
    return existsSync(path);
  },
  write(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  },
  writeExclusive(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' });
  },
  stdout(text) {
    process.stdout.write(text);
  },
  stderr(text) {
    process.stderr.write(text);
  },
};

process.exitCode = runCorpusCli(io, roots, paths, readVersion(), process.argv.slice(2));

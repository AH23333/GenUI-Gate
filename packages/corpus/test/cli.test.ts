import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildManifest, buildSite, renderManifestJson } from '../src/build';
import type { CliIo, CliPaths } from '../src/cli';
import { USAGE, runCorpusCli } from '../src/cli';
import type { CorpusRoots } from '../src/load';
import { loadCorpus } from '../src/load';
import type { CorpusSpecimen } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, '..');
const repoRoot = join(packageDir, '..', '..');

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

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

const ROOTS: CorpusRoots = {
  officialRoot: join(repoRoot, 'packages', 'adapter-a2ui', 'test', 'fixtures', 'official'),
  communityRoot: join(packageDir, 'corpus'),
  officialDisplay: 'packages/adapter-a2ui/test/fixtures/official',
  communityDisplay: 'packages/corpus/corpus',
};

const PATHS: CliPaths = {
  manifestPath: 'manifest.json',
  distDir: 'dist',
};

const VERSION = '0.1.0-test';

interface TestIo {
  io: CliIo;
  writes: Map<string, string>;
  files: Map<string, string>;
  out: string[];
  err: string[];
}

/**
 * Real corpus content, in-memory io: reads serve the 53 official fixtures from
 * disk; writes land in a capture map so build outputs can be asserted without
 * touching the real dist/.
 */
function makeIo(): TestIo {
  const files = new Map<string, string>();
  for (const root of [ROOTS.officialRoot, ROOTS.communityRoot]) {
    for (const rel of walk(root)) {
      files.set(toPosix(join(root, rel)), readFileSync(join(root, rel), 'utf8'));
    }
  }
  const writes = new Map<string, string>();
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    read(path) {
      const key = toPosix(path);
      const content = files.get(key);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    },
    list(dir) {
      const prefix = `${toPosix(dir)}/`;
      return [...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)).sort();
    },
    exists(path) {
      return files.has(toPosix(path));
    },
    write(path, content) {
      writes.set(toPosix(path), content);
    },
    stdout(text) {
      out.push(text);
    },
    stderr(text) {
      err.push(text);
    },
  };
  return { io, writes, files, out, err };
}

describe('corpus CLI', () => {
  const base = makeIo();
  const specimens: CorpusSpecimen[] = loadCorpus(base.io, ROOTS);

  it('lists all 53 specimens with the corpus count line', () => {
    const t = makeIo();
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['list']);
    expect(code).toBe(0);
    const text = t.out.join('');
    expect(text).toContain('GenUI Gate corpus');
    expect(text).toContain('spec-cases-contact_form_v1_0');
    expect(text).toContain('53 specimen(s)');
    expect(t.err).toHaveLength(0);
  });

  it('validates a manifest that matches the loaded corpus', () => {
    const t = makeIo();
    t.files.set(PATHS.manifestPath, renderManifestJson(buildManifest(specimens)));
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['validate']);
    expect(code).toBe(0);
    expect(t.out.join('')).toContain('OK: manifest matches the loaded corpus (53 specimen(s))');
  });

  it('exits 1 on manifest drift and points at the fix', () => {
    const t = makeIo();
    t.files.set(
      PATHS.manifestPath,
      renderManifestJson(buildManifest(specimens)).replace('"version": 1', '"version": 2'),
    );
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['validate']);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('manifest drift at manifest.json');
    expect(t.err.join('')).toContain('pnpm corpus build');
  });

  it('exits 1 when the manifest is missing', () => {
    const t = makeIo();
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['validate']);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('manifest missing at manifest.json');
  });

  it('builds manifest.json and the full site deterministically', () => {
    const first = makeIo();
    const codeA = runCorpusCli(first.io, ROOTS, PATHS, VERSION, ['build']);
    expect(codeA).toBe(0);
    expect(first.out.join('')).toContain('53 specimen(s)');
    expect(first.writes.get('manifest.json')).toBe(renderManifestJson(buildManifest(specimens)));
    expect(first.writes.get('dist/manifest.json')).toBe(renderManifestJson(buildManifest(specimens)));
    expect(first.writes.get('dist/index.html')).toContain('GenUI Gate corpus');
    expect(first.writes.get('dist/specimens/spec-cases-contact_form_v1_0.html')).toContain(
      'GenUI Gate audit report',
    );
    expect(first.writes.size).toBe(1 + 2 + 53); // manifest + dist manifest + index + 53 pages

    const second = makeIo();
    const codeB = runCorpusCli(second.io, ROOTS, PATHS, VERSION, ['build']);
    expect(codeB).toBe(0);
    expect([...second.writes.entries()]).toEqual([...first.writes.entries()]);
  });

  it('matches buildSite output file-for-file (lib/CLI agreement)', () => {
    const t = makeIo();
    runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['build']);
    const site = buildSite(specimens);
    for (const file of site) {
      expect(t.writes.get(`dist/${file.path}`)).toBe(file.content);
    }
  });

  it('fails loud on a community specimen without a sidecar', () => {
    const t = makeIo();
    t.files.set(toPosix(join(ROOTS.communityRoot, 'rogue.json')), 'garbage');
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['list']);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('corpus: community specimen rogue.json');
    expect(t.err.join('')).toContain('missing provenance sidecar');
  });

  it('rejects usage errors', () => {
    const cases: string[][] = [[], ['frobnicate'], ['list', 'extra']];
    for (const args of cases) {
      const t = makeIo();
      const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, args);
      expect(code).toBe(1);
      expect(t.err.join('')).toContain('Usage: pnpm corpus');
    }
  });

  it('answers --help and --version', () => {
    const t = makeIo();
    expect(runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['--help'])).toBe(0);
    expect(t.out.join('')).toBe(USAGE);
    expect(runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['--version'])).toBe(0);
    expect(t.out.join('')).toContain(VERSION);
  });
});

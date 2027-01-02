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
  exclusiveWrites: number;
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
  let exclusiveWrites = 0;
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
    writeExclusive(path, content) {
      const key = toPosix(path);
      if (files.has(key) || writes.has(key)) throw new Error('EEXIST: ' + path);
      exclusiveWrites += 1;
      writes.set(key, content);
    },
    stdout(text) {
      out.push(text);
    },
    stderr(text) {
      err.push(text);
    },
  };
  return { io, writes, files, out, err, get exclusiveWrites() { return exclusiveWrites; } };
}

function legacyCliIo(io: CliIo): CliIo {
  return {
    read: io.read,
    list: io.list,
    exists: io.exists,
    write: io.write,
    stdout: io.stdout,
    stderr: io.stderr,
  };
}

describe('corpus CLI', () => {
  const base = makeIo();
  const specimens: CorpusSpecimen[] = loadCorpus(base.io, ROOTS);

  it('lists all 53 specimens with the corpus count line', () => {
    const t = makeIo();
    const code = runCorpusCli(legacyCliIo(t.io), ROOTS, PATHS, VERSION, ['list']);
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

  it('reports an unreadable manifest as a read error instead of missing', () => {
    const t = makeIo();
    t.files.set(PATHS.manifestPath, '{}');
    const baseRead = t.io.read.bind(t.io);
    const io: CliIo = {
      ...t.io,
      read(path) {
        if (path === PATHS.manifestPath) {
          throw Object.assign(new Error("EACCES: permission denied, open 'manifest.json'"), { code: 'EACCES' });
        }
        return baseRead(path);
      },
    };
    const code = runCorpusCli(io, ROOTS, PATHS, VERSION, ['validate']);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('cannot read manifest at manifest.json (EACCES: permission denied');
    expect(t.err.join('')).not.toContain('manifest missing');
  });

  it('builds manifest.json and the full site deterministically', () => {
    const first = makeIo();
    const codeA = runCorpusCli(legacyCliIo(first.io), ROOTS, PATHS, VERSION, ['build']);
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
    const codeB = runCorpusCli(legacyCliIo(second.io), ROOTS, PATHS, VERSION, ['build']);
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

  it('reports a clean error (exit 1) when build output cannot be written', () => {
    const t = makeIo();
    const failingIo: CliIo = {
      ...t.io,
      write: () => {
        throw new Error('EACCES: permission denied');
      },
    };
    const code = runCorpusCli(failingIo, ROOTS, PATHS, VERSION, ['build']);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('corpus: cannot write build output: EACCES: permission denied');
    expect(t.out.join('')).toBe('');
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

  it('rejects empty argv entries instead of silently dropping them', () => {
    const cases: string[][] = [
      [''],
      ['', '--version'],
      ['build', ''],
      ['list', ''],
      ['capture', '', 'input/spec.json', '--name', 'x', '--license', 'MIT'],
    ];
    for (const args of cases) {
      const t = makeIo();
      const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, args);
      expect(code, args.join(' ')).toBe(1);
      expect(t.err.join(''), args.join(' ')).toContain('empty argument is not allowed');
      expect(t.writes.size, args.join(' ')).toBe(0);
    }
  });

  it('answers --help and --version', () => {
    const t = makeIo();
    expect(runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['--help'])).toBe(0);
    expect(t.out.join('')).toBe(USAGE);
    expect(runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['--version'])).toBe(0);
    expect(t.out.join('')).toContain(VERSION);
  });

  it('rejects blank or control-only CLI versions before producing output', () => {
    for (const version of ['', '   ', '\t\n', '\u0001\u0002']) {
      const t = makeIo();
      expect(() => runCorpusCli(t.io, ROOTS, PATHS, version, ['--version'])).toThrow(
        /version must be a non-empty string/,
      );
      expect(t.out).toEqual([]);
      expect(t.err).toEqual([]);
    }
  });
});

const CAPTURE_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 's0', components: [{ id: 'root', component: 'Text', text: 'hi' }] },
  },
]);

describe('corpus capture CLI', () => {
  function captureIo(inputRaw: string): TestIo {
    const t = makeIo();
    t.files.set('input/spec.json', inputRaw);
    return t;
  }

  it('fails before reading or writing when the CLI adapter lacks exclusive creation', () => {
    const t = captureIo(CAPTURE_SPEC);
    let reads = 0;
    const legacyIo: CliIo = {
      ...legacyCliIo(t.io),
      read(path) {
        reads += 1;
        return t.io.read(path);
      },
    };
    const code = runCorpusCli(legacyIo, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
    ]);

    expect(code).toBe(1);
    expect(t.err.join('')).toContain('capture requires io.writeExclusive');
    expect(reads).toBe(0);
    expect(t.writes.size).toBe(0);
    expect(t.out).toHaveLength(0);
  });

  it('preserves adapter this binding through both capture I/O snapshots', () => {
    const t = captureIo(CAPTURE_SPEC);
    interface BoundIoState {
      files: Map<string, string>;
      writes: Map<string, string>;
      out: string[];
      err: string[];
      exclusiveWrites: number;
    }
    const adapter: CliIo & BoundIoState = {
      files: t.files,
      writes: t.writes,
      out: t.out,
      err: t.err,
      exclusiveWrites: 0,
      read(this: BoundIoState, path) {
        const content = this.files.get(toPosix(path));
        if (content === undefined) throw new Error(`ENOENT: ${path}`);
        return content;
      },
      list(this: BoundIoState, dir) {
        const prefix = `${toPosix(dir)}/`;
        return [...this.files.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length))
          .sort();
      },
      exists(this: BoundIoState, path) {
        return this.files.has(toPosix(path));
      },
      write(this: BoundIoState, path, content) {
        this.writes.set(toPosix(path), content);
      },
      writeExclusive(this: BoundIoState, path, content) {
        const key = toPosix(path);
        if (this.files.has(key) || this.writes.has(key)) throw new Error(`EEXIST: ${path}`);
        this.exclusiveWrites += 1;
        this.writes.set(key, content);
      },
      stdout(this: BoundIoState, text) {
        this.out.push(text);
      },
      stderr(this: BoundIoState, text) {
        this.err.push(text);
      },
    };

    const code = runCorpusCli(adapter, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
    ]);

    expect(code).toBe(0);
    expect(adapter.exclusiveWrites).toBe(2);
    expect(adapter.writes.get(toPosix(join(ROOTS.communityRoot, 'spec.json')))).toBe(CAPTURE_SPEC);
    expect(adapter.out.join('')).toContain('GenUI Gate corpus capture');
  });

  it('captures a raw agent spec as a community specimen with next steps', () => {
    const t = captureIo(CAPTURE_SPEC);
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
    ]);
    expect(code).toBe(0);
    const text = t.out.join('');
    expect(text).toContain('GenUI Gate corpus capture');
    expect(text).toContain('id:      spec');
    expect(text).toContain('group:   community');
    expect(text).toContain('result:  PASS');
    expect(text).toContain('next: pnpm corpus build && pnpm corpus validate');
    expect(text).toContain('commit the specimen + sidecar + refreshed manifest.json together');
    expect(t.exclusiveWrites).toBe(2);
    expect(t.writes.get(toPosix(join(ROOTS.communityRoot, 'spec.json')))).toBe(CAPTURE_SPEC);
    expect(t.writes.get(toPosix(join(ROOTS.communityRoot, 'spec.json.meta.json')))).toBe(
      '{\n  "name": "agent-x demo",\n  "license": "MIT"\n}\n',
    );
    expect(t.err).toHaveLength(0);
  });

  it('supports --group, --out, --url and --captured-at', () => {
    const t = captureIo(CAPTURE_SPEC);
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
      '--url',
      'https://example.com/transcript',
      '--captured-at',
      '2026-12-16',
      '--group',
      'v0',
      '--out',
      'renamed.json',
    ]);
    expect(code).toBe(0);
    const text = t.out.join('');
    expect(text).toContain('id:      v0-renamed');
    expect(text).toContain('group:   v0');
    expect(t.writes.get(toPosix(join(ROOTS.communityRoot, 'v0', 'renamed.json')))).toBe(CAPTURE_SPEC);
    expect(t.writes.get(toPosix(join(ROOTS.communityRoot, 'v0', 'renamed.json.meta.json')))).toBe(
      '{\n  "name": "agent-x demo",\n  "url": "https://example.com/transcript",\n' +
        '  "license": "MIT",\n  "capturedAt": "2026-12-16"\n}\n',
    );
  });

  it('captures a BLOCK specimen (failures are corpus data too)', () => {
    const t = captureIo('{not json');
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'broken capture',
      '--license',
      'MIT',
    ]);
    expect(code).toBe(0);
    expect(t.out.join('')).toContain('result:  BLOCK (parse error');
    expect(t.writes.get(toPosix(join(ROOTS.communityRoot, 'spec.json')))).toBe('{not json');
  });

  it('refuses an id collision with an official specimen', () => {
    const t = captureIo(CAPTURE_SPEC);
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'dupe',
      '--license',
      'MIT',
      '--group',
      'basic-v1',
      '--out',
      '00_complex-layout.json',
    ]);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('already exists in the corpus');
    expect(t.writes.size).toBe(0);
  });

  it('refuses to overwrite an orphaned existing sidecar', () => {
    const t = captureIo(CAPTURE_SPEC);
    t.files.set(
      toPosix(join(ROOTS.communityRoot, 'spec.json.meta.json')),
      '{\n  "name": "orphan",\n  "license": "MIT"\n}\n',
    );
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
    ]);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('already exists');
    expect(t.writes.size).toBe(0);
  });

  it('fails when the input is unreadable', () => {
    const t = captureIo(CAPTURE_SPEC);
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/missing.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
    ]);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('cannot read capture input input/missing.json');
  });

  it('fails when the current corpus does not load', () => {
    const t = captureIo(CAPTURE_SPEC);
    t.files.set(toPosix(join(ROOTS.communityRoot, 'rogue.json')), 'garbage');
    const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, [
      'capture',
      'input/spec.json',
      '--name',
      'agent-x demo',
      '--license',
      'MIT',
    ]);
    expect(code).toBe(1);
    expect(t.err.join('')).toContain('does not load');
    expect(t.writes.size).toBe(0);
  });

  it('rejects capture usage errors', () => {
    const cases: string[][] = [
      ['capture'],
      ['capture', 'input/spec.json'],
      ['capture', 'input/spec.json', '--name', 'x'],
      ['capture', 'input/spec.json', '--name', 'x', '--license'],
      ['capture', 'input/spec.json', '--name', 'x', '--license', 'MIT', '--bogus', 'y'],
      ['capture', 'input/spec.json', '--name', 'x', '--name', 'y', '--license', 'MIT'],
      ['capture', 'input/spec.json', 'input/other.json', '--name', 'x', '--license', 'MIT'],
    ];
    for (const args of cases) {
      const t = captureIo(CAPTURE_SPEC);
      const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, args);
      expect(code, args.join(' ')).toBe(1);
      expect(t.err.join(''), args.join(' ')).toContain('Usage: pnpm corpus');
      expect(t.writes.size, args.join(' ')).toBe(0);
    }
  });

  it('reports an invalid capture output name as a CLI error instead of throwing', () => {
    const cases: string[][] = [
      ['capture', 'input/spec.json', '--name', 'x', '--license', 'MIT', '--out', 'Bad Name.json'],
      ['capture', 'input/spec.json', '--name', 'x', '--license', 'MIT', '--out', 'spec.meta.json'],
      ['capture', 'input/spec.json', '--name', 'x', '--license', 'MIT', '--group', 'Bad Group', '--out', 'spec.json'],
    ];
    for (const args of cases) {
      const t = captureIo(CAPTURE_SPEC);
      const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, args);
      expect(code, args.join(' ')).toBe(1);
      expect(t.err.join(''), args.join(' ')).toMatch(/capture: /);
      expect(t.writes.size, args.join(' ')).toBe(0);
    }
  });

  it('rejects a following flag as a capture option value without writing', () => {
    const cases: string[][] = [
      ['capture', 'input/spec.json', '--name', '--bogus', '--license', 'MIT'],
      ['capture', 'input/spec.json', '--name', '--help', '--license', 'MIT'],
      ['capture', 'input/spec.json', '--name', '-h', '--license', 'MIT'],
      ['capture', 'input/spec.json', '--name', 'x', '--license', '--bogus'],
      ['capture', 'input/spec.json', '--name', 'x', '--license', 'MIT', '--out', '--json'],
    ];
    for (const args of cases) {
      const t = captureIo(CAPTURE_SPEC);
      const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, args);
      expect(code, args.join(' ')).toBe(1);
      expect(t.err.join(''), args.join(' ')).toContain('missing value for');
      expect(t.writes.size, args.join(' ')).toBe(0);
    }
  });

  it('rejects unknown single-dash capture options instead of treating them as the input file', () => {
    const cases: string[][] = [
      ['capture', '-x', '--name', 'x', '--license', 'MIT'],
      ['capture', 'input/spec.json', '--name', 'x', '--license', 'MIT', '-x'],
    ];
    for (const args of cases) {
      const t = captureIo(CAPTURE_SPEC);
      const code = runCorpusCli(t.io, ROOTS, PATHS, VERSION, args);
      expect(code, args.join(' ')).toBe(1);
      expect(t.err.join(''), args.join(' ')).toContain('unknown flag "-x"');
      expect(t.writes.size, args.join(' ')).toBe(0);
    }
  });

  it('strips terminal control characters from input-derived output', () => {
    const t = makeIo();
    t.files.set(
      'evilroot/g\x1b[31m/demo.json',
      readFileSync(join(ROOTS.officialRoot, 'basic-v1', '00_simple-text.json'), 'utf8'),
    );
    const roots: CorpusRoots = {
      officialRoot: 'evilroot',
      communityRoot: 'empty',
      officialDisplay: 'evilroot',
      communityDisplay: 'empty',
    };
    const code = runCorpusCli(t.io, roots, PATHS, VERSION, ['list']);
    expect(code).toBe(0);
    const text = t.out.join('');
    expect(text).not.toMatch(/[\x00-\x09\x0B-\x1F\x7F]/);
    expect(text).toContain('g[31m-demo');

    const bad = makeIo();
    expect(runCorpusCli(bad.io, ROOTS, PATHS, VERSION, ['bogus\x1b[2J\nx'])).toBe(1);
    expect(bad.err.join('')).not.toMatch(/[\x00-\x09\x0B-\x1F\x7F]/);
  });
});

describe('corpus CLI control-character sanitization', () => {
  it('strips C1 control characters from untrusted CLI output (PIT-008 parity)', () => {
    const t = makeIo();
    expect(runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['bogus\u009b2J\u009d0;pwned'])).toBe(1);
    const err = t.err.join('');
    expect(err).not.toContain('\u009b');
    expect(err).not.toContain('\u009d');
    expect(err).toContain('bogus2J0;pwned');
  });

  it('sanitizes every stdout/stderr write path at the IO choke point (PIT-008)', () => {
    const t = makeIo();
    expect(runCorpusCli(t.io, ROOTS, PATHS, '1.0\t\u001b[31m\u009b2J\nFORGED', ['--version'])).toBe(0);
    expect(t.out.join('')).toBe('1.0[31m2JFORGED\n');

    const missing = makeIo();
    const paths: CliPaths = {
      manifestPath: 'manifest\t\u001b[31m\u009b2J\nFORGED.json',
      distDir: 'dist',
    };
    expect(runCorpusCli(missing.io, ROOTS, paths, VERSION, ['validate'])).toBe(1);
    expect(missing.err.join('')).toBe(
      'corpus: manifest missing at manifest[31m2JFORGED.json - run "pnpm corpus build" to create it\n',
    );
  });
});
describe('corpus CLI descriptor boundaries', () => {
  it('uses snapshotted io/roots/paths for internal handlers (Proxy get trap never runs)', () => {
    const t = makeIo();
    const localSpecimens = loadCorpus(t.io, ROOTS);
    t.files.set(PATHS.manifestPath, renderManifestJson(buildManifest(localSpecimens)));
    let gets = 0;
    const proxied = <T extends object>(target: T): T => new Proxy(target, {
      get() {
        gets += 1;
        throw new Error('proxy get trap must not run');
      },
    });
    const code = runCorpusCli(proxied(t.io), proxied({ ...ROOTS }), proxied({ ...PATHS }), VERSION, ['validate']);
    expect(code).toBe(0);
    expect(gets).toBe(0);
    expect(t.out.join('')).toContain('OK: manifest matches the loaded corpus');
  });
  it('rejects array-backed io, roots, and paths instead of accepting named properties', () => {
    const base = makeIo();
    const arrayIo = Object.assign([], base.io) as unknown as CliIo;
    expect(() => runCorpusCli(arrayIo, ROOTS, PATHS, VERSION, ['list'])).toThrow(/io must be an object/);
    const arrayRoots = Object.assign([], ROOTS) as unknown as CorpusRoots;
    expect(() => runCorpusCli(base.io, arrayRoots, PATHS, VERSION, ['list'])).toThrow(/own data object/);
    const arrayPaths = Object.assign([], PATHS) as unknown as CliPaths;
    expect(() => runCorpusCli(base.io, ROOTS, arrayPaths, VERSION, ['list'])).toThrow(/own data object/);
  });

  it('rejects non-plain io, roots, and paths records even with own data fields', () => {
    const base = makeIo();
    const dateIo = Object.assign(new Date(0), base.io);
    expect(() => runCorpusCli(dateIo as unknown as CliIo, ROOTS, PATHS, VERSION, ['--version'])).toThrow(
      /corpus: io must be an object/,
    );
    expect(base.out).toEqual([]);
    const dateRoots = Object.assign(new Date(0), ROOTS);
    expect(() =>
      runCorpusCli(base.io, dateRoots as unknown as CorpusRoots, PATHS, VERSION, ['--version']),
    ).toThrow(/corpus: roots must be an own data object/);
    const datePaths = Object.assign(new Date(0), PATHS);
    expect(() =>
      runCorpusCli(base.io, ROOTS, datePaths as unknown as CliPaths, VERSION, ['--version']),
    ).toThrow(/corpus: paths must be an own data object/);
    expect(base.out).toEqual([]);
  });

  it('rejects args arrays carrying extra named or symbol properties', () => {
    for (const enumerable of [true, false]) {
      const t = makeIo();
      const args = ['--version'];
      Object.defineProperty(args, 'extra', { value: 'list', enumerable, configurable: true });
      expect(() => runCorpusCli(t.io, ROOTS, PATHS, VERSION, args)).toThrow(RangeError);
      expect(t.out).toEqual([]);
    }
    const t = makeIo();
    const symbolArgs = ['--version'];
    (symbolArgs as unknown as Record<symbol, string>)[Symbol('extra')] = 'list';
    expect(() => runCorpusCli(t.io, ROOTS, PATHS, VERSION, symbolArgs)).toThrow(RangeError);
    expect(t.out).toEqual([]);
    expect(runCorpusCli(t.io, ROOTS, PATHS, VERSION, ['--version'])).toBe(0);
  });

  it('rejects sparse args proxies before scanning index descriptors', () => {
    const t = makeIo();
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(targetObject, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(targetObject, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: prop === '0' ? '--version' : 'x' };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => runCorpusCli(t.io, ROOTS, PATHS, VERSION, forged as unknown as string[])).toThrow(/must not be sparse/);
    expect(reads).toBe(0);
    expect(t.out).toEqual([]);
  });

  it('rejects blank roots and paths fields before handling even --help or --version', () => {
    for (const field of ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
        expect(() =>
          runCorpusCli(
            { ...makeIo().io, stdout() {} } as CliIo,
            { ...ROOTS, [field]: blank },
            PATHS,
            VERSION,
            ['--help'],
          ),
          `${field}=${JSON.stringify(blank)}`,
        ).toThrow(`corpus: roots.${field} must be a non-empty string`);
      }
    }
    for (const field of ['manifestPath', 'distDir'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
        expect(() =>
          runCorpusCli(
            { ...makeIo().io, stdout() {} } as CliIo,
            ROOTS,
            { ...PATHS, [field]: blank },
            VERSION,
            ['--version'],
          ),
          `${field}=${JSON.stringify(blank)}`,
        ).toThrow(`corpus: paths.${field} must be a non-empty string`);
      }
    }
  });

  it('rejects unknown, symbol, and hidden keys on roots and paths config', () => {
    const io = makeIo().io;
    expect(() => runCorpusCli(io, { ...ROOTS, officialRoots: 'typo' } as unknown as CorpusRoots, PATHS, VERSION, ['--version'])).toThrow(
      /corpus: roots has unknown key "officialRoots"/,
    );
    expect(() =>
      runCorpusCli(io, { ...ROOTS, [Symbol('extra')]: true } as unknown as CorpusRoots, PATHS, VERSION, ['--version']),
    ).toThrow(/corpus: roots has unknown key "Symbol\(extra\)"/);
    const hiddenRoots = { ...ROOTS };
    Object.defineProperty(hiddenRoots, 'hiddenExtra', { value: true, enumerable: false });
    expect(() => runCorpusCli(io, hiddenRoots, PATHS, VERSION, ['--version'])).toThrow(
      /corpus: roots has unknown key "hiddenExtra"/,
    );
    expect(() =>
      runCorpusCli(io, ROOTS, { ...PATHS, manifestPathh: 'typo' } as unknown as CliPaths, VERSION, ['--version']),
    ).toThrow(/corpus: paths has unknown key "manifestPathh"/);
    const hiddenPaths = { ...PATHS };
    Object.defineProperty(hiddenPaths, 'hiddenExtra', { value: true, enumerable: false });
    expect(() => runCorpusCli(io, ROOTS, hiddenPaths, VERSION, ['--version'])).toThrow(
      /corpus: paths has unknown key "hiddenExtra"/,
    );
  });

  it('reads io, roots, paths, args, and version via own descriptors without running getters', () => {
    let reads = 0;
    const base = makeIo();
    for (const method of ['read', 'list', 'exists', 'write', 'writeExclusive', 'stdout', 'stderr'] as const) {
      const hostile: Record<string, unknown> = { ...base.io };
      Object.defineProperty(hostile, method, {
        enumerable: true,
        get() {
          reads += 1;
          return base.io[method];
        },
      });
      expect(() => runCorpusCli(hostile as unknown as CliIo, ROOTS, PATHS, VERSION, ['list']), method).toThrow(/own data/);
    }
    const revokedIo = Proxy.revocable(base.io, {});
    revokedIo.revoke();
    expect(() => runCorpusCli(revokedIo.proxy, ROOTS, PATHS, VERSION, ['list'])).toThrow(/own data/);
    expect(() => runCorpusCli({ ...base.io, stdout: 'nope' } as unknown as CliIo, ROOTS, PATHS, VERSION, ['list'])).toThrow(/own data/);
    expect(() => runCorpusCli(null as unknown as CliIo, ROOTS, PATHS, VERSION, ['list'])).toThrow(/own data/);

    for (const field of ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const) {
      const hostile: Record<string, unknown> = { ...ROOTS };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          reads += 1;
          return ROOTS[field];
        },
      });
      expect(() => runCorpusCli(base.io, hostile as unknown as CorpusRoots, PATHS, VERSION, ['list']), field).toThrow(/own data/);
    }
    const revokedRoots = Proxy.revocable({ ...ROOTS }, {});
    revokedRoots.revoke();
    expect(() => runCorpusCli(base.io, revokedRoots.proxy, PATHS, VERSION, ['list'])).toThrow(/own data/);
    expect(() => runCorpusCli(base.io, { ...ROOTS, officialRoot: 1 } as unknown as CorpusRoots, PATHS, VERSION, ['list'])).toThrow(/own data/);

    for (const field of ['manifestPath', 'distDir'] as const) {
      const hostile: Record<string, unknown> = { ...PATHS };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          reads += 1;
          return PATHS[field];
        },
      });
      expect(() => runCorpusCli(base.io, ROOTS, hostile as unknown as CliPaths, VERSION, ['list']), field).toThrow(/own data/);
    }
    const revokedPaths = Proxy.revocable({ ...PATHS }, {});
    revokedPaths.revoke();
    expect(() => runCorpusCli(base.io, ROOTS, revokedPaths.proxy, VERSION, ['list'])).toThrow(/own data/);
    expect(() => runCorpusCli(base.io, ROOTS, { ...PATHS, distDir: 1 } as unknown as CliPaths, VERSION, ['list'])).toThrow(/own data/);

    const hostileArgs: unknown[] = ['list'];
    Object.defineProperty(hostileArgs, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return 'list';
      },
    });
    expect(() => runCorpusCli(base.io, ROOTS, PATHS, VERSION, hostileArgs as string[])).toThrow(/own data/);
    expect(() => runCorpusCli(base.io, ROOTS, PATHS, VERSION, ['list', 1 as unknown as string])).toThrow(/own data/);
    expect(() => runCorpusCli(base.io, ROOTS, PATHS, VERSION, new Array(1) as string[])).toThrow(/own data/);
    const revokedArgs = Proxy.revocable(['list'], {});
    revokedArgs.revoke();
    expect(() => runCorpusCli(base.io, ROOTS, PATHS, VERSION, revokedArgs.proxy)).toThrow(/own data/);
    expect(() => runCorpusCli(base.io, ROOTS, PATHS, 123 as unknown as string, ['list'])).toThrow(/own data/);
    expect(reads).toBe(0);

    const out: string[] = [];
    const boundIo: CliIo & { sink?: string[] } = {      read() {
        throw new Error('unused');
      },
      list() {
        return [];
      },
      exists() {
        return false;
      },
      write() {},
      writeExclusive() {},
      stdout(this: { sink?: string[] }, text: string) {
        (this.sink ??= []).push(text);
        out.push(...this.sink);
      },
      stderr() {},
    };
    boundIo.sink = [];
    expect(runCorpusCli(boundIo, ROOTS, PATHS, VERSION, ['--help'])).toBe(0);
    expect(out.join('')).toContain('Usage: pnpm corpus');
  });

  it('rejects a listed optional io method whose descriptor disappears after ownKeys', () => {
    const t = makeIo();
    const target = { ...t.io };
    const proxy = new Proxy(target, {
      ownKeys(object) {
        return Reflect.ownKeys(object);
      },
      getOwnPropertyDescriptor(object, key) {
        if (key === 'writeExclusive') return undefined;
        return Reflect.getOwnPropertyDescriptor(object, key);
      },
    });
    expect(() => runCorpusCli(proxy, ROOTS, PATHS, VERSION, ['--version'])).toThrow(
      /corpus: io\.writeExclusive must be an own data function/,
    );
    expect(() =>
      runCorpusCli(proxy, ROOTS, PATHS, VERSION, [
        'capture',
        'raw.json',
        '--name',
        'Demo',
        '--license',
        'MIT',
      ]),
    ).toThrow(/corpus: io\.writeExclusive must be an own data function/);
    const unreadableKeys = new Proxy(target, {
      ownKeys() {
        throw new Error('boom');
      },
    });
    expect(() => runCorpusCli(unreadableKeys, ROOTS, PATHS, VERSION, ['--version'])).toThrow(
      /corpus: io must be an object with own data methods/,
    );
    const symbolOnly = legacyCliIo(t.io);
    Object.defineProperty(symbolOnly, Symbol('ignored'), {
      value: () => undefined,
      enumerable: true,
    });
    expect(runCorpusCli(symbolOnly, ROOTS, PATHS, VERSION, ['--version'])).toBe(0);
  });

  it('formats hostile thrown objects without invoking coercion hooks or message getters', () => {
    const makeListIo = (list: () => string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = {
        read: () => '',
        list,
        exists: () => false,
        write: () => {},
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      };
      return { io, out, err };
    };

    let toStringGets = 0;
    let toStringCalls = 0;
    const hostile = {
      get toString() {
        toStringGets += 1;
        return () => {
          toStringCalls += 1;
          return 'PWNED';
        };
      },
    };
    const first = makeListIo(() => {
      throw hostile;
    });
    expect(runCorpusCli(first.io, ROOTS, PATHS, VERSION, ['list'])).toBe(1);
    expect(first.err.join('')).toBe('corpus: unknown error\n');
    expect(toStringGets).toBe(0);
    expect(toStringCalls).toBe(0);

    let messageGets = 0;
    const evilError = Object.create(Error.prototype) as Error;
    Object.defineProperty(evilError, 'message', {
      get() {
        messageGets += 1;
        return 'GETTER_MESSAGE';
      },
    });
    const second = makeListIo(() => {
      throw evilError;
    });
    expect(runCorpusCli(second.io, ROOTS, PATHS, VERSION, ['list'])).toBe(1);
    expect(second.err.join('')).toBe('corpus: unknown error\n');
    expect(messageGets).toBe(0);
  });
});

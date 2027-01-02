import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildManifest, buildSite, renderManifestJson } from '../src/build';
import type { CorpusIo, CorpusRoots } from '../src/load';
import { loadCorpus } from '../src/load';
import type { CorpusManifest, CorpusManifestEntry, CorpusSpecimen } from '../src/types';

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

const REAL_ROOTS: CorpusRoots = {
  officialRoot: join(repoRoot, 'packages', 'adapter-a2ui', 'test', 'fixtures', 'official'),
  communityRoot: join(packageDir, 'corpus'),
  officialDisplay: 'packages/adapter-a2ui/test/fixtures/official',
  communityDisplay: 'packages/corpus/corpus',
};

const realIo: CorpusIo = {
  read(path) {
    return readFileSync(path, 'utf8');
  },
  list(dir) {
    return walk(dir);
  },
  exists(path) {
    return existsSync(path);
  },
};

/**
 * 语料级锁（方向清单 ⑦ 第一片）：官方语料 53 件原地入册（ATTRIBUTION.md
 * 纪律：不得修改上游文件），manifest 提交入库并锁字节漂移，站点确定性
 * 生成。任何语料增删/审计语义变化都会让这里失败，强制重新校准。
 */
describe('corpus loader (official fixtures)', () => {
  const specimens = loadCorpus(realIo, REAL_ROOTS);

  it('locks the corpus at 53 official specimens across three groups', () => {
    expect(specimens).toHaveLength(53);
    const groups = new Map<string, number>();
    for (const specimen of specimens) {
      groups.set(specimen.group, (groups.get(specimen.group) ?? 0) + 1);
    }
    expect(groups.get('basic-v1')).toBe(43);
    expect(groups.get('eval-payloads')).toBe(8);
    expect(groups.get('spec-cases')).toBe(2);
    expect(specimens.filter((s) => s.source.kind === 'a2ui-official')).toHaveLength(53);
  });

  it('gives every specimen a unique, group-prefixed id and a repo-relative file path', () => {
    const ids = new Set(specimens.map((s) => s.id));
    expect(ids.size).toBe(53);
    for (const specimen of specimens) {
      expect(specimen.id.startsWith(`${specimen.group}-`)).toBe(true);
      expect(specimen.id).not.toContain('/');
      expect(specimen.file.startsWith('packages/adapter-a2ui/test/fixtures/official/')).toBe(true);
      expect(specimen.file.endsWith('.json') || specimen.file.endsWith('.jsonl')).toBe(true);
      expect(specimen.file.endsWith(`/${specimen.title}.json`) || specimen.file.endsWith(`/${specimen.title}.jsonl`)).toBe(true);
    }
  });

  it('audits the raw text so that inputSha256 matches a recomputed hash', () => {
    for (const specimen of specimens) {
      expect(createHash('sha256').update(specimen.raw, 'utf8').digest('hex')).toBe(
        specimen.report.inputSha256,
      );
      expect(specimen.raw.length).toBeGreaterThan(0);
    }
  });

  it('carries Apache-2.0 provenance and audits without a policy pack', () => {
    for (const specimen of specimens) {
      expect(specimen.source.license).toBe('Apache-2.0');
      expect(specimen.source.name).toBe('a2ui-project/a2ui');
      expect(specimen.source.url).toBe('https://github.com/a2ui-project/a2ui');
      expect(specimen.report.policy).toBeUndefined();
    }
  });

  it('passes the whole official corpus through the structural gate', () => {
    for (const specimen of specimens) {
      expect(specimen.report.parseError).toBe(false);
      expect(specimen.report.blockedSurfaceCount).toBe(0);
      expect(specimen.report.surfaceCount).toBeGreaterThan(0);
    }
  });

  it('returns specimens sorted by id (deterministic order)', () => {
    const ids = specimens.map((s) => s.id);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe('corpus manifest', () => {
  const specimens = loadCorpus(realIo, REAL_ROOTS);

  it('indexes all 53 specimens with audit facts', () => {
    const manifest = buildManifest(specimens);
    expect(manifest.version).toBe(1);
    expect(manifest.specimenCount).toBe(53);
    expect(manifest.specimens).toHaveLength(53);
    expect(manifest.specimens.map((entry) => entry.id)).toEqual(specimens.map((s) => s.id));
    const firstEntry = manifest.specimens[0];
    const firstSpec = specimens[0];
    if (firstEntry === undefined || firstSpec === undefined) {
      throw new Error('manifest unexpectedly empty');
    }
    expect(firstEntry.inputSha256).toBe(firstSpec.report.inputSha256);
    expect(firstEntry.inputBytes).toBe(firstSpec.report.inputBytes);
    expect(firstEntry.exitCode).toBe(0);
    expect(firstEntry.sourceKind).toBe('a2ui-official');
  });

  it('is deterministic: identical specimens build identical manifests', () => {
    const manifest = buildManifest(specimens);
    expect(buildManifest(specimens)).toEqual(manifest);
    expect(renderManifestJson(buildManifest(specimens))).toBe(renderManifestJson(manifest));
  });

  it('rejects unsafe or duplicate specimen ids instead of writing outside specimens/', () => {
    const base = structuredClone(specimens[0]!);
    for (const id of ['../escape', 'a/b', '..', '', 'sp ace', 'nul\u0000']) {
      const hostile = { ...structuredClone(base), id };
      expect(() => buildManifest([hostile])).toThrow(RangeError);
    }
    expect(() => buildSite([{ ...structuredClone(base), id: '../escape' }])).toThrow(RangeError);
    // duplicate ids would collapse two specimens onto one site page / manifest row
    expect(() => buildManifest([structuredClone(base), structuredClone(base)])).toThrow(RangeError);
    expect(() => buildSite([structuredClone(base), structuredClone(base)])).toThrow(RangeError);
  });

  it('rejects specimen arrays carrying extra own named or symbol properties', () => {
    const base = structuredClone(specimens[0]!);
    for (const enumerable of [true, false]) {
      const input = [structuredClone(base)];
      Object.defineProperty(input, 'extra', { value: 'hidden', enumerable, configurable: true });
      expect(() => buildManifest(input)).toThrow(RangeError);
      expect(() => buildSite(input)).toThrow(RangeError);
    }
    const symbolInput = [structuredClone(base)] as CorpusSpecimen[] & Record<symbol, unknown>;
    symbolInput[Symbol('extra')] = 'hidden';
    expect(() => buildManifest(symbolInput)).toThrow(RangeError);
    expect(() => buildSite(symbolInput)).toThrow(RangeError);
    expect(buildManifest([structuredClone(base)])).toBeDefined();
  });

  it('rejects sparse specimen proxies before scanning index descriptors', () => {
    const base = structuredClone(specimens[0]!);
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: base };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => buildManifest(forged as unknown as CorpusSpecimen[])).toThrow(/must not be sparse/);
    expect(() => buildSite(forged as unknown as CorpusSpecimen[])).toThrow(/must not be sparse/);
    expect(reads).toBe(0);
  });

  it('rejects a sparse manifest specimens proxy before scanning index descriptors', () => {
    const entry = buildManifest([specimens[0]!]).specimens[0]!;
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: { ...entry, id: `s${prop}` } };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() =>
      renderManifestJson({ version: 1, specimenCount: length, specimens: forged as never }),
    ).toThrow(/corpus manifest\.specimens must not be sparse/);
    expect(reads).toBe(0);
  });

  it('reads manifest specimen fields via own data descriptors without running getters', () => {
    const base = structuredClone(specimens[0]!);
    let reads = 0;
    const hostileSpecimen = structuredClone(base);
    Object.defineProperty(hostileSpecimen, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        return base.id;
      },
    });
    expect(() => buildManifest([hostileSpecimen])).toThrow(RangeError);

    const hostileSource = structuredClone(base);
    Object.defineProperty(hostileSource.source, 'name', {
      enumerable: true,
      get() {
        reads += 1;
        return base.source.name;
      },
    });
    expect(() => buildManifest([hostileSource])).toThrow(RangeError);

    const hostileReport = structuredClone(base);
    Object.defineProperty(hostileReport.report, 'parseError', {
      enumerable: true,
      get() {
        reads += 1;
        return base.report.parseError;
      },
    });
    expect(() => buildManifest([hostileReport])).toThrow(RangeError);

    const hostileArray: unknown[] = [base];
    Object.defineProperty(hostileArray, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return base;
      },
    });
    expect(() => buildManifest(hostileArray as unknown as CorpusSpecimen[])).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable([base], {});
    revoke();
    expect(() => buildManifest(revoked as unknown as CorpusSpecimen[])).toThrow(RangeError);
    expect(() => buildManifest([{} as unknown as CorpusSpecimen])).toThrow(RangeError);
    expect(() => buildManifest(null as unknown as CorpusSpecimen[])).toThrow(RangeError);
    expect(reads).toBe(0);

    const minimal = structuredClone(base);
    delete minimal.source.url;
    delete minimal.source.capturedAt;
    expect(buildManifest([minimal])).toEqual(buildManifest([base]));
  });

  it('validates the specimen raw field as an own data string', () => {
    const base = structuredClone(specimens[0]!);
    const missingRaw = structuredClone(base) as unknown as Record<string, unknown>;
    delete missingRaw['raw'];
    expect(() => buildManifest([missingRaw as unknown as CorpusSpecimen])).toThrow(
      /specimens\[0\]\.raw must be an own data property/,
    );
    expect(() => buildSite([missingRaw as unknown as CorpusSpecimen])).toThrow(
      /specimens\[0\]\.raw must be an own data property/,
    );

    const nonStringRaw = structuredClone(base) as unknown as Record<string, unknown>;
    nonStringRaw['raw'] = 7;
    expect(() => buildManifest([nonStringRaw as unknown as CorpusSpecimen])).toThrow(
      /specimens\[0\]\.raw must be a string/,
    );

    let reads = 0;
    const accessorRaw = structuredClone(base);
    Object.defineProperty(accessorRaw, 'raw', {
      enumerable: true,
      get() {
        reads += 1;
        return base.raw;
      },
    });
    expect(() => buildManifest([accessorRaw])).toThrow(/specimens\[0\]\.raw must be an own data property/);
    expect(reads).toBe(0);
  });

  it('rejects report inputSha256/inputBytes that do not match the specimen raw text', () => {
    const base = structuredClone(specimens[0]!);
    const forgedRaw = { ...structuredClone(base), raw: `${base.raw}\n<!-- forged -->` };
    expect(() => buildManifest([forgedRaw])).toThrow(/report\.inputSha256 must match raw/);
    expect(() => buildSite([forgedRaw])).toThrow(/report\.inputSha256 must match raw/);

    const forgedBytes = structuredClone(base);
    forgedBytes.report.inputBytes += 1;
    expect(() => buildManifest([forgedBytes])).toThrow(/report\.inputBytes must match raw UTF-8 byte length/);
    expect(() => buildSite([forgedBytes])).toThrow(/report\.inputBytes must match raw UTF-8 byte length/);
  });

  it('rejects blank specimen metadata and malformed manifest metadata', () => {
    const base = structuredClone(specimens[0]!);
    const cases: Array<[string, (specimen: CorpusSpecimen) => void]> = [
      ['group', (specimen) => { specimen.group = '   '; }],
      ['file', (specimen) => { specimen.file = '\t\n'; }],
      ['title', (specimen) => { specimen.title = '\u00a0'; }],
      ['source.name', (specimen) => { specimen.source.name = '   '; }],
      ['source.license', (specimen) => { specimen.source.license = '\u2003'; }],
      ['source.url', (specimen) => { specimen.source.url = ''; }],
      ['source.capturedAt', (specimen) => { specimen.source.capturedAt = ' '; }],
      ['raw', (specimen) => { specimen.raw = '   '; }],
    ];
    for (const [field, mutate] of cases) {
      const specimen = structuredClone(base);
      mutate(specimen);
      expect(() => buildManifest([specimen]), field).toThrow(/must be a non-empty string/);
      expect(() => buildSite([specimen]), field).toThrow(/must be a non-empty string/);
    }

    const manifest = buildManifest(specimens);
    const entry = manifest.specimens[0]!;
    for (const key of ['group', 'file', 'title', 'sourceName', 'license', 'inputSha256'] as const) {
      expect(
        () => renderManifestJson({ ...manifest, specimenCount: 1, specimens: [{ ...entry, [key]: '   ' }] }),
        key,
      ).toThrow(/must be a non-empty string/);
    }
    for (const hash of ['abc', 'A'.repeat(64), `${entry.inputSha256} `]) {
      expect(
        () => renderManifestJson({ ...manifest, specimenCount: 1, specimens: [{ ...entry, inputSha256: hash }] }),
        JSON.stringify(hash),
      ).toThrow(/64-hex sha256/);
    }
  });
  it('serializes manifests from own data descriptors without running getters or toJSON', () => {
    const manifest = buildManifest(specimens);
    const expected = renderManifestJson(manifest);
    let reads = 0;
    const withToJson = { ...manifest };
    Object.defineProperty(withToJson, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        return () => 'forged';
      },
    });
    expect(renderManifestJson(withToJson)).toBe(expected);

    const hostileManifest = { ...manifest };
    Object.defineProperty(hostileManifest, 'specimenCount', {
      enumerable: true,
      get() {
        reads += 1;
        return manifest.specimenCount;
      },
    });
    expect(() => renderManifestJson(hostileManifest)).toThrow(RangeError);

    const entry = manifest.specimens[0]!;
    const hostileEntry = { ...entry };
    Object.defineProperty(hostileEntry, 'inputSha256', {
      enumerable: true,
      get() {
        reads += 1;
        return entry.inputSha256;
      },
    });
    expect(() => renderManifestJson({ ...manifest, specimens: [hostileEntry] })).toThrow(RangeError);

    const hostileEntries: unknown[] = [entry];
    Object.defineProperty(hostileEntries, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return entry;
      },
    });
    expect(() => renderManifestJson({ ...manifest, specimens: hostileEntries as never })).toThrow(RangeError);
    const { proxy: revoked, revoke } = Proxy.revocable(manifest, {});
    revoke();
    expect(() => renderManifestJson(revoked)).toThrow(RangeError);
    expect(() => renderManifestJson({} as unknown as typeof manifest)).toThrow(RangeError);
    expect(() => renderManifestJson({ ...manifest, specimens: {} as never })).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(renderManifestJson({ version: 1, specimenCount: 0, specimens: [] })).toBe(
      '{\n  "version": 1,\n  "specimenCount": 0,\n  "specimens": []\n}\n',
    );
  });

  it('reads manifest keys from a single ownKeys view', () => {
    const manifest = buildManifest(specimens);
    let ownKeysCalls = 0;
    const proxied = new Proxy(manifest, {
      ownKeys(target) {
        ownKeysCalls += 1;
        if (ownKeysCalls > 1) throw new Error('stateful ownKeys trap');
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    expect(renderManifestJson(proxied)).toBe(renderManifestJson(manifest));
    expect(ownKeysCalls).toBe(1);
  });

  it('rejects unknown manifest and entry keys and array entries instead of dropping them', () => {
    const manifest = buildManifest(specimens);
    expect(() => renderManifestJson({ ...manifest, extra: true } as unknown as CorpusManifest)).toThrow(
      /unknown key "extra"/,
    );
    const entry = manifest.specimens[0]!;
    expect(() =>
      renderManifestJson({
        version: 1,
        specimenCount: 1,
        specimens: [{ ...entry, extra: true } as unknown as CorpusManifestEntry],
      }),
    ).toThrow(/unknown key "extra"/);
    const arrayEntry = Object.assign([], entry) as unknown as CorpusManifestEntry;
    expect(() =>
      renderManifestJson({ version: 1, specimenCount: 1, specimens: [arrayEntry] }),
    ).toThrow(/must be an object/);
    const dateManifest = Object.assign(new Date(), manifest) as unknown as CorpusManifest;
    expect(() => renderManifestJson(dateManifest)).toThrow(/corpus manifest must be a plain object/);
    const dateEntry = Object.assign(new Date(), entry) as unknown as CorpusManifestEntry;
    expect(() =>
      renderManifestJson({ version: 1, specimenCount: 1, specimens: [dateEntry] }),
    ).toThrow(/corpus manifest\.specimens\[0\] must be a plain object/);
  });

  it('rejects symbol own keys on manifest records, specimens and sources', () => {
    const manifest = buildManifest(specimens);
    const symbolicManifest = { ...manifest } as Record<PropertyKey, unknown>;
    symbolicManifest[Symbol('extra')] = true;
    expect(() => renderManifestJson(symbolicManifest as unknown as CorpusManifest)).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );

    const entry = manifest.specimens[0]!;
    const symbolicEntry = { ...entry } as Record<PropertyKey, unknown>;
    symbolicEntry[Symbol('extra')] = true;
    expect(() =>
      renderManifestJson({
        version: 1,
        specimenCount: 1,
        specimens: [symbolicEntry as unknown as CorpusManifestEntry],
      }),
    ).toThrow(/unknown key "Symbol\(extra\)"/);

    const symbolicSpecimen = structuredClone(specimens[0]!) as unknown as Record<PropertyKey, unknown>;
    symbolicSpecimen[Symbol('extra')] = true;
    expect(() => buildManifest([symbolicSpecimen as unknown as CorpusSpecimen])).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );

    const symbolicSource = { ...structuredClone(specimens[0]!.source) } as Record<PropertyKey, unknown>;
    symbolicSource[Symbol('extra')] = true;
    const specimenWithSymbolicSource = {
      ...structuredClone(specimens[0]!),
      source: symbolicSource as unknown as CorpusSpecimen['source'],
    };
    expect(() => buildManifest([specimenWithSymbolicSource])).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('rejects manifest entries whose ids are unsafe path segments or duplicated', () => {
    const manifest = buildManifest(specimens);
    const entry = manifest.specimens[0]!;
    for (const id of ['', '../escape', 'nested/id', '..', '.hidden']) {
      expect(
        () => renderManifestJson({ version: 1, specimenCount: 1, specimens: [{ ...entry, id }] }),
        id,
      ).toThrow(/safe path segment/);
    }
    const second = manifest.specimens[1]!;
    expect(() =>
      renderManifestJson({ version: 1, specimenCount: 2, specimens: [entry, { ...second, id: entry.id }] }),
    ).toThrow(/duplicate/);
  });

  it('rejects manifests with malformed field types or inconsistent counts', () => {
    const manifest = buildManifest(specimens);
    const entry = manifest.specimens[0]!;
    const badEntries: unknown[] = [
      { ...entry, id: 123 },
      { ...entry, inputSha256: null },
      { ...entry, sourceKind: 'other' },
      { ...entry, inputBytes: -1 },
      { ...entry, inputBytes: 1.5 },
      { ...entry, surfaceCount: Number.NaN },
      { ...entry, totalComponents: Number.POSITIVE_INFINITY },
      { ...entry, parseError: 'false' },
      { ...entry, exitCode: 1 },
    ];
    for (const bad of badEntries) {
      expect(() => renderManifestJson({ ...manifest, specimenCount: 1, specimens: [bad as never] })).toThrow(
        RangeError,
      );
    }
    expect(renderManifestJson({ ...manifest, specimenCount: 1, specimens: [entry] })).toContain(
      `"id": ${JSON.stringify(entry.id)}`,
    );
    expect(() => renderManifestJson({ ...manifest, version: 2 as never })).toThrow(RangeError);
    expect(() => renderManifestJson({ ...manifest, specimenCount: manifest.specimenCount + 1 })).toThrow(
      RangeError,
    );
    expect(() => renderManifestJson({ ...manifest, specimenCount: -1 })).toThrow(RangeError);

    const badKind = {
      ...specimens[0]!,
      source: { ...specimens[0]!.source, kind: 'other' },
    } as unknown as CorpusSpecimen;
    expect(() => buildManifest([badKind])).toThrow(RangeError);
  });

  it('rejects manifest entries whose summary counts and exitCode contradict each other', () => {
    const manifest = buildManifest(specimens);
    const entry = manifest.specimens.find((item) => item.surfaceCount > 0);
    expect(entry).toBeDefined();
    const base = entry!;
    const badEntries: unknown[] = [
      { ...base, parseError: true, exitCode: 0 },
      { ...base, exitCode: 2 },
      { ...base, surfaceCount: 0, liveSurfaceCount: 0, blockedSurfaceCount: 0, exitCode: 0 },
      { ...base, liveSurfaceCount: base.surfaceCount + 1, exitCode: 0 },
      { ...base, blockedSurfaceCount: base.liveSurfaceCount + 1, exitCode: 0 },
    ];
    for (const bad of badEntries) {
      expect(() => renderManifestJson({ ...manifest, specimenCount: 1, specimens: [bad as never] })).toThrow(
        RangeError,
      );
    }
  });

  it('rejects unknown specimen/source keys and array specimens instead of silently dropping provenance', () => {
    const base = structuredClone(specimens[0]!);
    expect(() =>
      buildManifest([{ ...structuredClone(base), extra: true } as unknown as CorpusSpecimen]),
    ).toThrow(/unknown key "extra"/);
    const badSource = structuredClone(base);
    (badSource.source as unknown as Record<string, unknown>)['licence'] = 'MIT';
    expect(() => buildManifest([badSource])).toThrow(/unknown key "licence"/);
    const arraySpecimen = Object.assign([], structuredClone(base)) as unknown as CorpusSpecimen;
    expect(() => buildManifest([arraySpecimen])).toThrow(/must be an object/);
  });
  it('rejects non-enumerable unknown specimen and source keys', () => {
    const base = structuredClone(specimens[0]!);
    const specimen = structuredClone(base) as unknown as Record<string, unknown>;
    Object.defineProperty(specimen, 'extra', { value: true, enumerable: false });
    expect(() => buildManifest([specimen as unknown as CorpusSpecimen])).toThrow(/unknown key "extra"/);
    const badSource = structuredClone(base);
    Object.defineProperty(badSource.source as unknown as Record<string, unknown>, 'licence', {
      value: 'MIT',
      enumerable: false,
    });
    expect(() => buildManifest([badSource])).toThrow(/unknown key "licence"/);
  });
  it('locks the committed manifest.json byte-for-byte (drift guard)', () => {
    const committed = readFileSync(join(packageDir, 'manifest.json'), 'utf8');
    expect(committed).toBe(renderManifestJson(buildManifest(specimens)));
  });
});

describe('corpus site', () => {
  const specimens = loadCorpus(realIo, REAL_ROOTS);
  const files = buildSite(specimens);
  const byPath = new Map(files.map((file) => [file.path, file.content]));

  it('emits manifest.json + index.html + one page per specimen', () => {
    expect(files).toHaveLength(2 + 53);
    expect(byPath.get('manifest.json')).toBe(renderManifestJson(buildManifest(specimens)));
    const index = byPath.get('index.html') ?? '';
    expect(index).toContain('<!DOCTYPE html>');
    expect(index).toContain('<title>GenUI Gate corpus</title>');
    expect(index).toContain('<dt>Specimens</dt><dd>53</dd>');
    for (const specimen of specimens) {
      expect(index).toContain(`specimens/${specimen.id}.html`);
      const page = byPath.get(`specimens/${specimen.id}.html`);
      expect(page).toBeDefined();
      const html = page ?? '';
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('<a href="../index.html">');
      expect(html).toContain('GenUI Gate audit report');
      expect(html).toContain('Apache-2.0');
      expect(html).toContain(toPosix(specimen.file));
    }
  });

  it('builds the site from one descriptor snapshot without invoking proxy get traps', () => {
    const base = structuredClone(specimens[0]!);
    let gets = 0;
    const proxied = new Proxy(base, {
      get(target, property, receiver) {
        gets += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(buildSite([proxied])).toEqual(buildSite([base]));
    expect(gets).toBe(0);
  });

  it('rejects source provenance optional keys whose descriptor vanishes instead of dropping them from specimen pages', () => {
    const base = structuredClone(specimens[0]!);
    const sourceTarget = {
      ...base.source,
      url: 'https://example.com/transcript',
      capturedAt: '2026-12-16',
    };
    for (const field of ['url', 'capturedAt'] as const) {
      const vanished = new Proxy(sourceTarget, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === field ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
      const specimen = { ...base, source: vanished } as unknown as CorpusSpecimen;
      expect(() => buildSite([specimen]), field).toThrow(
        `corpus specimens[0].source.${field} must be an own data property`,
      );
    }
    const explicitUndefined = {
      ...base,
      source: { ...base.source, url: undefined, capturedAt: undefined },
    } as unknown as CorpusSpecimen;
    expect(() => buildSite([explicitUndefined])).not.toThrow();
  });
  it('is deterministic and script-free: byte-reproducible, zero <script>', () => {
    expect(buildSite(specimens)).toEqual(files);
    for (const file of files) {
      expect(file.content).not.toContain('<script');
    }
  });
});

/** In-memory io for sidecar discipline tests: paths are map keys. */
function fakeIo(files: Record<string, string>): CorpusIo {
  return {
    read(path) {
      const content = files[toPosix(path)];
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    },
    list(dir) {
      const prefix = `${toPosix(dir)}/`;
      return Object.keys(files)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .sort();
    },
    exists(path) {
      return files[toPosix(path)] !== undefined;
    },
  };
}

const FAKE_ROOTS: CorpusRoots = {
  officialRoot: 'official-root',
  communityRoot: 'community-root',
  officialDisplay: 'packages/adapter-a2ui/test/fixtures/official',
  communityDisplay: 'packages/corpus/corpus',
};

const VALID_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 's0', components: [{ id: 'root', component: 'Text', text: 'hi' }] },
  },
]);

function communityFiles(spec: string, sidecar: string): Record<string, string> {
  return {
    'official-root/basic-v1/alpha.json': VALID_SPEC,
    'community-root/greeting.json': spec,
    'community-root/greeting.json.meta.json': sidecar,
  };
}

describe('community sidecar discipline (fail-loud provenance)', () => {
  it('loads a valid community specimen with its sidecar provenance', () => {
    const io = fakeIo(
      communityFiles(
        VALID_SPEC,
        '{"name":"agent-x demo","url":"https://example.com/x","license":"MIT","capturedAt":"2026-12-01"}',
      ),
    );
    const loaded = loadCorpus(io, FAKE_ROOTS);
    expect(loaded).toHaveLength(2);
    const community = loaded.find((s) => s.source.kind === 'community');
    expect(community).toBeDefined();
    expect(community?.id).toBe('greeting');
    expect(community?.group).toBe('community');
    expect(community?.file).toBe('packages/corpus/corpus/greeting.json');
    expect(community?.source.license).toBe('MIT');
    expect(community?.source.url).toBe('https://example.com/x');
    expect(community?.source.capturedAt).toBe('2026-12-01');
    expect(community?.report.parseError).toBe(false);
    const page = buildSite(loaded).find((file) => file.path === 'specimens/greeting.html')?.content ?? '';
    expect(page).toContain('<dt>Upstream</dt><dd>https://example.com/x</dd>');
    expect(page).toContain('<dt>Captured</dt><dd>2026-12-01</dd>');
  });

  it('rejects a community specimen without a sidecar', () => {
    const io = fakeIo({
      'community-root/greeting.json': VALID_SPEC,
    });
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/missing provenance sidecar greeting\.json\.meta\.json/);
  });

  it('rejects a malformed sidecar (not valid JSON)', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{oops'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/sidecar greeting\.json\.meta\.json is not valid JSON/);
  });

  it('reports an unreadable sidecar as a read error, not invalid JSON', () => {
    const base = fakeIo(communityFiles(VALID_SPEC, '{"name":"x","license":"MIT"}'));
    const io: CorpusIo = {
      ...base,
      read(path) {
        if (path.endsWith('.meta.json')) {
          throw Object.assign(new Error("EACCES: permission denied, open 'greeting.json.meta.json'"), {
            code: 'EACCES',
          });
        }
        return base.read(path);
      },
    };
    let message = '';
    try {
      loadCorpus(io, FAKE_ROOTS);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('cannot read sidecar greeting.json.meta.json (EACCES: permission denied');
    expect(message).not.toContain('not valid JSON');
  });

  it('rejects a non-object sidecar', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '[]'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/sidecar must be a JSON object/);
  });

  it('rejects a sidecar without a license', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"x"}'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/"license" must be a non-empty string/);
  });

  it('rejects a sidecar without a name', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"license":"MIT"}'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/"name" must be a non-empty string/);
  });

  it('rejects unknown sidecar keys (typos fail loud)', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"x","license":"MIT","licence":"MIT"}'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/unknown sidecar key "licence"/);
  });

  it('rejects a non-string sidecar url', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"x","license":"MIT","url":7}'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/"url" must be a non-empty string when present/);
  });

  it('rejects a non-string sidecar capturedAt', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"x","license":"MIT","capturedAt":7}'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/"capturedAt" must be a non-empty string when present/);
  });

  it('rejects a sidecar capturedAt that is not a real ISO 8601 date (same contract as capture)', () => {
    for (const capturedAt of ['2026/12/16', '2026-12-1', '2026-02-30', '2026-13-01', '0000-01-01', 'yesterday']) {
      const io = fakeIo(communityFiles(VALID_SPEC, JSON.stringify({ name: 'x', license: 'MIT', capturedAt })));
      expect(() => loadCorpus(io, FAKE_ROOTS), capturedAt).toThrow(/"capturedAt" must be an ISO 8601 date \(YYYY-MM-DD\) when present/);
    }
  });

  it('rejects an empty sidecar license', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"x","license":""}'));
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/"license" must be a non-empty string/);
  });

  it('rejects whitespace-only sidecar provenance fields', () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ name: '   ', license: 'MIT' }, /"name" must be a non-empty string/],
      [{ name: 'x', license: '\t' }, /"license" must be a non-empty string/],
      [{ name: 'x', license: 'MIT', url: '  ' }, /"url" must be a non-empty string when present/],
      [{ name: 'x', license: 'MIT', capturedAt: ' ' }, /"capturedAt" must be a non-empty string when present/],
    ];
    for (const [sidecar, pattern] of cases) {
      const io = fakeIo(communityFiles(VALID_SPEC, JSON.stringify(sidecar)));
      expect(() => loadCorpus(io, FAKE_ROOTS), JSON.stringify(sidecar)).toThrow(pattern);
    }
  });

  it('rejects id collisions between roots', () => {
    const io = fakeIo({
      'official-root/basic-v1/dupe.json': VALID_SPEC,
      'community-root/basic-v1-dupe.json': VALID_SPEC,
      'community-root/basic-v1-dupe.json.meta.json': '{"name":"x","license":"MIT"}',
    });
    expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(/id collision: basic-v1-dupe/);
  });

  it('escapes hostile provenance strings in generated pages (PIT-008 discipline)', () => {
    const io = fakeIo(
      communityFiles(
        VALID_SPEC,
        '{"name":"<script>alert(1)</script>","license":"MIT","url":"https://ex.com/\\u003cscript\\u003e"}',
      ),
    );
    const loaded = loadCorpus(io, FAKE_ROOTS);
    const files = buildSite(loaded);
    for (const file of files) {
      if (!file.path.endsWith('.html')) continue; // manifest.json is data, not a rendered page
      expect(file.content).not.toContain('<script>alert');
    }
    const hostilePage = files.find((file) => file.path === 'specimens/greeting.html')?.content ?? '';
    const indexPage = files.find((file) => file.path === 'index.html')?.content ?? '';
    expect(hostilePage).toContain('&lt;script&gt;');
    expect(indexPage).toContain('&lt;script&gt;');
  });

  it('strips C0/C1 control characters from generated HTML pages (PIT-008 parity)', () => {
    const io = fakeIo(
      communityFiles(
        VALID_SPEC,
        '{"name":"evil\\u001b[31m\\u009b2J\\u009d0;pwned","license":"MIT\\u009cforged"}',
      ),
    );
    const loaded = loadCorpus(io, FAKE_ROOTS);
    const files = buildSite(loaded);
    let seen = 0;
    for (const file of files) {
      if (!file.path.endsWith('.html')) continue;
      seen += 1;
      expect(file.content).not.toMatch(/[\u001b\u009b\u009c\u009d]/u);
    }
    expect(seen).toBeGreaterThan(0);
  });
  it('renders a BLOCK row for a specimen that fails the structural gate', () => {
    const io = fakeIo(communityFiles('garbage', '{"name":"broken capture","license":"MIT"}'));
    const loaded = loadCorpus(io, FAKE_ROOTS);
    const community = loaded.find((s) => s.source.kind === 'community');
    expect(community?.report.parseError).toBe(true);
    const files = buildSite(loaded);
    const index = files.find((file) => file.path === 'index.html')?.content ?? '';
    expect(index).toContain('>BLOCK</td>');
    const manifest = buildManifest(loaded);
    const entry = manifest.specimens.find((e) => e.id === 'greeting');
    expect(entry?.exitCode).toBe(2);
    expect(entry?.parseError).toBe(true);
  });
});

describe('corpus loader descriptor boundaries', () => {
  it('rejects unknown roots keys (enumerable, non-enumerable, or symbol)', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"agent-x demo","license":"MIT"}'));
    expect(() => loadCorpus(io, { ...FAKE_ROOTS, extra: true } as unknown as CorpusRoots)).toThrow(
      /unknown key "extra"/,
    );
    const hidden: Record<string, unknown> = { ...FAKE_ROOTS };
    Object.defineProperty(hidden, 'extra', { value: true, enumerable: false });
    expect(() => loadCorpus(io, hidden as unknown as CorpusRoots)).toThrow(/unknown key "extra"/);
    const symbolic = { ...FAKE_ROOTS } as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    expect(() => loadCorpus(io, symbolic as unknown as CorpusRoots)).toThrow(/unknown key/);
    expect(loadCorpus(io, FAKE_ROOTS)).toHaveLength(2);
  });

  it('reads roots and io methods via own data descriptors without running getters', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"agent-x demo","license":"MIT"}'));
    let reads = 0;
    for (const field of ['read', 'list', 'exists'] as const) {
      const hostileIo = { ...io };
      Object.defineProperty(hostileIo, field, {
        enumerable: true,
        get() {
          reads += 1;
          return io[field];
        },
      });
      expect(() => loadCorpus(hostileIo, FAKE_ROOTS)).toThrow(RangeError);
    }
    for (const field of ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const) {
      const hostileRoots = { ...FAKE_ROOTS };
      Object.defineProperty(hostileRoots, field, {
        enumerable: true,
        get() {
          reads += 1;
          return FAKE_ROOTS[field];
        },
      });
      expect(() => loadCorpus(io, hostileRoots)).toThrow(RangeError);
    }
    const { proxy: revokedIo, revoke: revokeIo } = Proxy.revocable(io, {});
    revokeIo();
    expect(() => loadCorpus(revokedIo, FAKE_ROOTS)).toThrow(RangeError);
    const { proxy: revokedRoots, revoke: revokeRoots } = Proxy.revocable(FAKE_ROOTS, {});
    revokeRoots();
    expect(() => loadCorpus(io, revokedRoots)).toThrow(RangeError);
    expect(() => loadCorpus({ ...io, read: 'not-a-function' } as unknown as CorpusIo, FAKE_ROOTS)).toThrow(RangeError);
    expect(() => loadCorpus({ ...io, list: null } as unknown as CorpusIo, FAKE_ROOTS)).toThrow(RangeError);
    expect(() => loadCorpus({ ...io, exists: 42 } as unknown as CorpusIo, FAKE_ROOTS)).toThrow(RangeError);
    const missingIo = { ...io } as Record<string, unknown>;
    delete missingIo['read'];
    expect(() => loadCorpus(missingIo as unknown as CorpusIo, FAKE_ROOTS)).toThrow(RangeError);
    for (const field of ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const) {
      expect(() => loadCorpus(io, { ...FAKE_ROOTS, [field]: 42 } as unknown as CorpusRoots)).toThrow(RangeError);
      for (const blank of ['', '   ', '\t\n', '\u00a0']) {
        expect(() => loadCorpus(io, { ...FAKE_ROOTS, [field]: blank } as CorpusRoots)).toThrow(
          `corpus roots.${field} must be a non-empty string`,
        );
      }
    }
    expect(() => loadCorpus(Object.assign([], io) as unknown as CorpusIo, FAKE_ROOTS)).toThrow(RangeError);
    expect(() => loadCorpus(io, Object.assign([], FAKE_ROOTS) as unknown as CorpusRoots)).toThrow(RangeError);
    expect(() => loadCorpus(Object.assign(new Date(), io) as unknown as CorpusIo, FAKE_ROOTS)).toThrow(
      /corpus io must be a plain object/,
    );
    expect(() => loadCorpus(io, Object.assign(new Date(), FAKE_ROOTS) as unknown as CorpusRoots)).toThrow(
      /corpus roots must be a plain object/,
    );
    expect(reads).toBe(0);
    expect(loadCorpus(io, FAKE_ROOTS)).toHaveLength(2);
  });

  it('rejects io.list arrays carrying extra own named or symbol properties', () => {
    const base = fakeIo(communityFiles(VALID_SPEC, '{"name":"agent-x demo","license":"MIT"}'));
    const withList = (decorate: (paths: string[]) => void): CorpusIo => ({
      ...base,
      list(dir) {
        const paths = [...base.list(dir)];
        decorate(paths);
        return paths;
      },
    });
    for (const enumerable of [true, false]) {
      const io = withList((paths) => {
        Object.defineProperty(paths, 'extra', { value: 'hidden.json', enumerable, configurable: true });
      });
      expect(() => loadCorpus(io, FAKE_ROOTS)).toThrow(RangeError);
    }
    const symbolIo = withList((paths) => {
      (paths as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden.json';
    });
    expect(() => loadCorpus(symbolIo, FAKE_ROOTS)).toThrow(RangeError);
    expect(loadCorpus(base, FAKE_ROOTS)).toHaveLength(2);
  });

  it('rejects sparse io.list proxies before scanning index descriptors', () => {
    const base = fakeIo(communityFiles(VALID_SPEC, '{"name":"agent-x demo","license":"MIT"}'));
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: `skip-${prop}.txt` };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    const hostileIo: CorpusIo = {
      ...base,
      list: () => forged as unknown as string[],
    };
    expect(() => loadCorpus(hostileIo, FAKE_ROOTS)).toThrow(/must not be sparse/);
    expect(reads).toBe(0);
  });

  it('validates io.list results via own descriptors without running getters', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"agent-x demo","license":"MIT"}'));
    let reads = 0;
    const hostileList = [] as string[];
    Object.defineProperty(hostileList, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return 'alpha.json';
      },
    });
    hostileList.length = 1;
    for (const badList of [undefined, null, 42, {}, ['alpha.json', 42], hostileList]) {
      const hostileIo: CorpusIo = {
        ...io,
        list: () => badList as unknown as string[],
      };
      expect(() => loadCorpus(hostileIo, FAKE_ROOTS)).toThrow(RangeError);
    }
    expect(reads).toBe(0);
  });

  it('rejects io.list paths that escape roots or are not canonical relative paths', () => {
    const io = fakeIo(communityFiles(VALID_SPEC, '{"name":"agent-x demo","license":"MIT"}'));
    for (const badPath of ['../outside.json', '/abs.json', 'a/../b.json', 'a//b.json', 'a/./b.json', 'a\\b.json', '']) {
      const hostileIo: CorpusIo = {
        ...io,
        list: (dir) => (dir === FAKE_ROOTS.officialRoot ? [badPath] : []),
      };
      expect(() => loadCorpus(hostileIo, FAKE_ROOTS), JSON.stringify(badPath)).toThrow(
        /canonical POSIX relative path/,
      );
    }
  });
});
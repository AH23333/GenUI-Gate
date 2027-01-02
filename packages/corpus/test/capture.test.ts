import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { audit } from '../../audit/src/analyze';
import { captureSpecimen, captureSpecimenId } from '../src/capture';
import type { CaptureIo, CaptureRequest } from '../src/capture';
import type { CorpusIo, CorpusRoots } from '../src/load';
import { loadCorpus } from '../src/load';

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

const ROOTS: CorpusRoots = {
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

/** In-memory io: reads from `files`, writes back into it (write-then-read works). */
function makeIo(initial: Record<string, string> = {}): { io: CaptureIo; files: Record<string, string> } {
  const files: Record<string, string> = { ...initial };
  const io: CaptureIo = {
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
    writeExclusive(path, content) {
      const key = toPosix(path);
      if (Object.hasOwn(files, key)) throw new Error(`EEXIST: ${path}`);
      files[key] = content;
    },
  };
  return { io, files };
}

function makeRequest(overrides: Partial<CaptureRequest> = {}): CaptureRequest {
  return {
    raw: VALID_SPEC,
    file: 'agent-run.json',
    name: 'agent-x demo run 7',
    license: 'MIT',
    ...overrides,
  };
}

describe('captureSpecimen (real agent output -> community specimen)', () => {
  it('writes the raw verbatim plus a canonical minimal sidecar', () => {
    const { io, files } = makeIo();
    const result = captureSpecimen(io, ROOTS, makeRequest());
    expect(files['community-root/agent-run.json']).toBe(VALID_SPEC);
    expect(files['community-root/agent-run.json.meta.json']).toBe(
      '{\n  "name": "agent-x demo run 7",\n  "license": "MIT"\n}\n',
    );
    expect(result.specimenPath).toBe('community-root/agent-run.json');
    expect(result.sidecarPath).toBe('community-root/agent-run.json.meta.json');
  });

  it('renders the full sidecar in documented key order', () => {
    const { io, files } = makeIo();
    captureSpecimen(
      io,
      ROOTS,
      makeRequest({
        url: 'https://example.com/share/abc123',
        capturedAt: '2026-12-16',
      }),
    );
    expect(files['community-root/agent-run.json.meta.json']).toBe(
      '{\n  "name": "agent-x demo run 7",\n  "url": "https://example.com/share/abc123",\n' +
        '  "license": "MIT",\n  "capturedAt": "2026-12-16"\n}\n',
    );
  });

  it('reports the structural audit of the captured raw', () => {
    const { io } = makeIo();
    const result = captureSpecimen(io, ROOTS, makeRequest());
    expect(result.id).toBe('agent-run');
    expect(result.report).toEqual(audit(VALID_SPEC));
    expect(result.report.parseError).toBe(false);
    expect(result.report.surfaceCount).toBeGreaterThan(0);
  });

  it('captures into a group subdirectory and keeps the id slug rule', () => {
    const { io, files } = makeIo();
    const request = makeRequest({ file: 'run-2.jsonl', group: 'v0' });
    const result = captureSpecimen(io, ROOTS, request);
    expect(files['community-root/v0/run-2.jsonl']).toBe(VALID_SPEC);
    expect(files['community-root/v0/run-2.jsonl.meta.json']).toBeDefined();
    expect(result.id).toBe('v0-run-2');
    expect(result.id).toBe(captureSpecimenId(request));
  });

  it('captured specimen loads back through the loader with full provenance', () => {
    const { io } = makeIo();
    captureSpecimen(
      io,
      ROOTS,
      makeRequest({
        group: 'v0',
        url: 'https://example.com/transcript',
        capturedAt: '2026-12-16',
      }),
    );
    const loaded = loadCorpus(io, ROOTS);
    expect(loaded).toHaveLength(1);
    const specimen = loaded[0];
    expect(specimen).toBeDefined();
    expect(specimen?.id).toBe('v0-agent-run');
    expect(specimen?.group).toBe('v0');
    expect(specimen?.file).toBe('packages/corpus/corpus/v0/agent-run.json');
    expect(specimen?.raw).toBe(VALID_SPEC);
    expect(specimen?.source.kind).toBe('community');
    expect(specimen?.source.name).toBe('agent-x demo run 7');
    expect(specimen?.source.url).toBe('https://example.com/transcript');
    expect(specimen?.source.license).toBe('MIT');
    expect(specimen?.source.capturedAt).toBe('2026-12-16');
    expect(specimen?.report.parseError).toBe(false);
  });

  it('loads a community specimen whose sidecar starts with a UTF-8 BOM', () => {
    // Editors on Windows often save JSON with a leading BOM; the loader must
    // tolerate it like the audit/catalog/mcp read paths already do.
    const sidecar = '\uFEFF' + JSON.stringify({ name: 'agent bom', license: 'MIT' });
    const { io } = makeIo({
      'community-root/agent-run.json': VALID_SPEC,
      'community-root/agent-run.json.meta.json': sidecar,
    });
    const loaded = loadCorpus(io, ROOTS);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.source.name).toBe('agent bom');
    expect(loaded[0]?.source.license).toBe('MIT');
  });

  it('rejects empty and whitespace-only raw', () => {
    const empty = makeIo();
    expect(() => captureSpecimen(empty.io, ROOTS, makeRequest({ raw: '' }))).toThrow(/raw must not be empty/);
    const blank = makeIo();
    expect(() => captureSpecimen(blank.io, ROOTS, makeRequest({ raw: '  \n\t ' }))).toThrow(
      /raw must not be whitespace-only/,
    );
  });

  it('rejects unsafe or malformed file names', () => {
    const badNames = ['UPPER.json', 'foo.txt', 'a/b.json', '.hidden.json', 'x.meta.json', 'agent run.json', ''];
    for (const file of badNames) {
      const { io } = makeIo();
      expect(() => captureSpecimen(io, ROOTS, makeRequest({ file })), file).toThrow(/file name/);
    }
  });

  it('rejects malformed groups', () => {
    const badGroups = ['UP', 'a/b', '-a', ''];
    for (const group of badGroups) {
      const { io } = makeIo();
      expect(() => captureSpecimen(io, ROOTS, makeRequest({ group })), group).toThrow(/group/);
    }
  });

  it('rejects missing or malformed provenance', () => {
    const noName = makeIo();
    expect(() => captureSpecimen(noName.io, ROOTS, makeRequest({ name: '' }))).toThrow(/--name/);
    const noLicense = makeIo();
    expect(() => captureSpecimen(noLicense.io, ROOTS, makeRequest({ license: '' }))).toThrow(/--license/);
    const emptyUrl = makeIo();
    expect(() => captureSpecimen(emptyUrl.io, ROOTS, makeRequest({ url: '' }))).toThrow(/--url/);
    const badDate = makeIo();
    expect(() => captureSpecimen(badDate.io, ROOTS, makeRequest({ capturedAt: '2026/12/16' }))).toThrow(
      /--captured-at/,
    );
  });

  it('rejects whitespace-only provenance fields instead of writing blank sidecars', () => {
    for (const field of ['name', 'license', 'url'] as const) {
      const { io, files } = makeIo();
      expect(
        () => captureSpecimen(io, ROOTS, makeRequest({ [field]: '  \t ' } as Partial<CaptureRequest>)),
        field,
      ).toThrow(field === 'name' ? /--name/ : field === 'license' ? /--license/ : /--url/);
      expect(Object.keys(files), field).toEqual([]);
    }
  });

  it('rejects non-string request fields instead of writing a sidecar the loader will reject', () => {
    const cases: Array<[keyof CaptureRequest, unknown, RegExp]> = [
      ['raw', 42, /raw must be a string/],
      ['file', 42, /file name/],
      ['group', 42, /group/],
      ['name', undefined, /--name/],
      ['name', 42, /--name/],
      ['license', undefined, /--license/],
      ['license', 42, /--license/],
      ['url', 42, /--url/],
      ['capturedAt', 42, /--captured-at/],
    ];
    for (const [field, bad, pattern] of cases) {
      const { io, files } = makeIo();
      expect(() => captureSpecimen(io, ROOTS, makeRequest({ [field]: bad } as unknown as Partial<CaptureRequest>)), field).toThrow(pattern);
      expect(Object.keys(files), field).toEqual([]);
    }
  });

  it('rejects hostile non-string request values without coercing them in error messages', () => {
    let reads = 0;
    const hostile = {
      toString() {
        reads += 1;
        return 'agent-run.json';
      },
      valueOf() {
        reads += 1;
        return 'agent-run.json';
      },
      [Symbol.toPrimitive]() {
        reads += 1;
        return 'agent-run.json';
      },
    };
    const cases: Array<[keyof CaptureRequest, RegExp]> = [
      ['file', /file name <object>/],
      ['group', /group <object>/],
      ['capturedAt', /--captured-at <object>/],
    ];
    for (const [field, pattern] of cases) {
      const { io, files } = makeIo();
      const request = { ...makeRequest(), [field]: hostile } as unknown as CaptureRequest;
      expect(() => captureSpecimen(io, ROOTS, request), field).toThrow(pattern);
      expect(Object.keys(files), field).toEqual([]);
    }
    expect(reads).toBe(0);
  });

  it('rejects format-valid but impossible calendar dates and accepts leap day', () => {
    for (const capturedAt of ['2026-02-30', '2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '0000-01-01']) {
      const { io, files } = makeIo();
      expect(() => captureSpecimen(io, ROOTS, makeRequest({ capturedAt })), capturedAt).toThrow(
        /--captured-at/,
      );
      expect(Object.keys(files)).toEqual([]);
    }
    const leap = makeIo();
    const result = captureSpecimen(leap.io, ROOTS, makeRequest({ capturedAt: '2024-02-29' }));
    expect(result.sidecarPath).toContain('agent-run.json.meta.json');
    expect(JSON.parse(leap.files['community-root/agent-run.json.meta.json']!).capturedAt).toBe('2024-02-29');
  });

  it('rejects accessor or revoked-proxy request fields without running getters or writing', () => {
    let reads = 0;
    const accessorRequest = makeRequest();
    Object.defineProperty(accessorRequest, 'file', {
      enumerable: true,
      get() {
        reads += 1;
        // Validation can see a safe name repeatedly; path construction gets the escape.
        return reads <= 3 ? 'agent-run.json' : '../escape.json';
      },
    });
    const accessorIo = makeIo();
    expect(() => captureSpecimen(accessorIo.io, ROOTS, accessorRequest)).toThrow(/own data property/);
    expect(reads).toBe(0);
    expect(Object.keys(accessorIo.files)).toEqual([]);

    const revoked = Proxy.revocable(makeRequest(), {});
    revoked.revoke();
    const revokedIo = makeIo();
    expect(() => captureSpecimen(revokedIo.io, ROOTS, revoked.proxy)).toThrow(/own data property/);
    expect(Object.keys(revokedIo.files)).toEqual([]);
  });

  it('rejects array requests instead of writing specimens from array objects', () => {
    const { io, files } = makeIo();
    const arrayRequest = Object.assign([], makeRequest()) as unknown as CaptureRequest;
    expect(() => captureSpecimen(io, ROOTS, arrayRequest)).toThrow(/request must be an object/);
    expect(Object.keys(files)).toEqual([]);
    const arrayIdRequest = Object.assign([], { file: 'agent-run.json', group: 'my-group' }) as unknown as Pick<
      CaptureRequest,
      'file' | 'group'
    >;
    expect(() => captureSpecimenId(arrayIdRequest)).toThrow(/request must be an object/);
    const arrayIo = Object.assign([], makeIo().io) as unknown as CaptureIo;
    expect(() => captureSpecimen(arrayIo, ROOTS, makeRequest())).toThrow(/io must be an object/);
    const arrayRoots = Object.assign([], ROOTS) as unknown as CorpusRoots;
    expect(() => captureSpecimen(makeIo().io, arrayRoots, makeRequest())).toThrow(/roots must be an object/);
    const dateIo = Object.assign(new Date(), makeIo().io) as unknown as CaptureIo;
    expect(() => captureSpecimen(dateIo, ROOTS, makeRequest())).toThrow(/io must be a plain object/);
    const dateRoots = Object.assign(new Date(), ROOTS) as unknown as CorpusRoots;
    expect(() => captureSpecimen(makeIo().io, dateRoots, makeRequest())).toThrow(/roots must be a plain object/);
    expect(captureSpecimenId(makeRequest())).toBe('agent-run');
  });

  it('reads captureSpecimenId fields via own data descriptors without running getters', () => {
    let reads = 0;
    const request: Record<string, unknown> = { file: 'agent-run.json', group: 'my-group' };
    for (const field of ['file', 'group'] as const) {
      const hostile: Record<string, unknown> = { ...request };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          reads += 1;
          return request[field];
        },
      });
      expect(() => captureSpecimenId(hostile as unknown as Pick<CaptureRequest, 'file' | 'group'>)).toThrow(
        /own data property/,
      );
    }
    const { proxy: revoked, revoke } = Proxy.revocable(request, {});
    revoke();
    expect(() => captureSpecimenId(revoked as unknown as Pick<CaptureRequest, 'file' | 'group'>)).toThrow(
      /own data property/,
    );
    expect(reads).toBe(0);
    expect(() => captureSpecimenId(null as unknown as Pick<CaptureRequest, 'file' | 'group'>)).toThrow(
      /request must be an object/,
    );
    expect(captureSpecimenId({ file: 'agent-run.json' })).toBe('agent-run');
    expect(captureSpecimenId(request as unknown as Pick<CaptureRequest, 'file' | 'group'>)).toBe('my-group-agent-run');
  });
  it('validates captureSpecimenId field types before reading or coercing them', () => {
    let calls = 0;
    const fileHostile: Record<string, unknown> = {};
    Object.defineProperty(fileHostile, 'replace', {
      enumerable: true,
      get() {
        calls += 1;
        return () => 'x';
      },
    });
    expect(() =>
      captureSpecimenId({ file: fileHostile as unknown as string }),
    ).toThrow(/file must be a string/);
    expect(() => captureSpecimenId({} as unknown as Pick<CaptureRequest, 'file' | 'group'>)).toThrow(
      /file must be a string/,
    );
    expect(() => captureSpecimenId({ file: 123 as unknown as string })).toThrow(/file must be a string/);

    const groupHostile = {
      toString() {
        calls += 1;
        return 'g';
      },
      valueOf() {
        calls += 1;
        return 'g';
      },
    };
    expect(() =>
      captureSpecimenId({ file: 'agent-run.json', group: groupHostile as unknown as string }),
    ).toThrow(/group must be a string/);
    expect(calls).toBe(0);
    expect(captureSpecimenId({ file: 'agent-run.json', group: 'my-group' })).toBe('my-group-agent-run');
  });
  it('captureSpecimenId rejects unsafe file and group names before slugging', () => {
    for (const file of ['../escape.json', 'Agent.json', 'agent.txt', 'x.meta.json', '']) {
      expect(() => captureSpecimenId({ file }), file).toThrow(/capture:/);
    }
    for (const group of ['', '../x', 'My-Group', 'a/b', '-x']) {
      expect(() => captureSpecimenId({ file: 'agent-run.json', group }), group).toThrow(/capture:/);
    }
  });
  it('leaves the corpus loadable when the specimen write fails after the sidecar', () => {
    const { io, files } = makeIo();
    const failing: CaptureIo = {
      ...io,
      writeExclusive(path, content) {
        if (toPosix(path).endsWith('agent-run.json')) throw new Error('disk full');
        io.writeExclusive(path, content);
      },
    };
    expect(() => captureSpecimen(failing, ROOTS, makeRequest())).toThrow(/disk full/);
    expect(Object.keys(files)).toEqual(['community-root/agent-run.json.meta.json']);
    // The orphan sidecar must not break corpus loading (a specimen without provenance would).
    expect(loadCorpus(io, ROOTS)).toEqual([]);
  });

  it('refuses to overwrite existing files', () => {
    const specimenExists = makeIo({ 'community-root/agent-run.json': 'old' });
    expect(() => captureSpecimen(specimenExists.io, ROOTS, makeRequest())).toThrow(
      /already exists: community-root\/agent-run\.json/,
    );
    const sidecarExists = makeIo({ 'community-root/agent-run.json.meta.json': 'old' });
    expect(() => captureSpecimen(sidecarExists.io, ROOTS, makeRequest())).toThrow(
      /already exists: community-root\/agent-run\.json\.meta\.json/,
    );
  });

  it('requires an exclusive writer instead of falling back to an overwrite-capable write', () => {
    const { io, files } = makeIo();
    let ordinaryWrites = 0;
    const legacyIo = {
      read: io.read,
      list: io.list,
      exists: io.exists,
      write() {
        ordinaryWrites += 1;
      },
    } as unknown as CaptureIo;

    expect(() => captureSpecimen(legacyIo, ROOTS, makeRequest())).toThrow(/io\.writeExclusive must be an own data function/);
    expect(ordinaryWrites).toBe(0);
    expect(files).toEqual({});
  });

  it('preserves a specimen created after the preflight existence check', () => {
    const { io, files } = makeIo();
    const specimenPath = 'community-root/agent-run.json';
    let raced = false;
    const raceIo = {
      ...io,
      exists(path: string): boolean {
        if (path === specimenPath && !raced) {
          raced = true;
          files[specimenPath] = 'concurrent specimen';
          return false;
        }
        return Object.hasOwn(files, path);
      },
      writeExclusive(path: string, content: string): void {
        io.writeExclusive(path, content);
      },
    };

    expect(() => captureSpecimen(raceIo as CaptureIo, ROOTS, makeRequest())).toThrow(/EEXIST/);
    expect(files[specimenPath]).toBe('concurrent specimen');
  });
  it('reads capture io methods and roots via own data descriptors without running getters', () => {
    let reads = 0;
    const accessorIo: Record<string, unknown> = { ...makeIo().io };
    Object.defineProperty(accessorIo, 'exists', {
      enumerable: true,
      get() {
        reads += 1;
        return () => false;
      },
    });
    expect(() => captureSpecimen(accessorIo as unknown as CaptureIo, ROOTS, makeRequest())).toThrow(/own data/);
    expect(reads).toBe(0);

    const accessorWrite: Record<string, unknown> = { ...makeIo().io };
    Object.defineProperty(accessorWrite, 'writeExclusive', {
      enumerable: true,
      get() {
        reads += 1;
        return () => undefined;
      },
    });
    expect(() => captureSpecimen(accessorWrite as unknown as CaptureIo, ROOTS, makeRequest())).toThrow(/own data/);
    expect(reads).toBe(0);

    const revoked = Proxy.revocable(makeIo().io, {});
    revoked.revoke();
    expect(() => captureSpecimen(revoked.proxy, ROOTS, makeRequest())).toThrow(/own data/);

    const badIo = makeIo();
    expect(() => captureSpecimen({ ...badIo.io, exists: 'nope' } as unknown as CaptureIo, ROOTS, makeRequest())).toThrow(/own data/);
    expect(() => captureSpecimen({ read: badIo.io.read, list: badIo.io.list, exists: badIo.io.exists, writeExclusive: badIo.io.writeExclusive } as unknown as CaptureIo, { ...ROOTS, communityRoot: 123 } as unknown as CorpusRoots, makeRequest())).toThrow(/own data/);

    for (const field of ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const) {
      const hostileRoots: Record<string, unknown> = { ...ROOTS };
      Object.defineProperty(hostileRoots, field, {
        enumerable: true,
        get() {
          reads += 1;
          return ROOTS[field];
        },
      });
      expect(() => captureSpecimen(makeIo().io, hostileRoots as unknown as CorpusRoots, makeRequest()), field).toThrow(/own data/);
    }
    const revokedRoots = Proxy.revocable({ ...ROOTS }, {});
    revokedRoots.revoke();
    expect(() => captureSpecimen(makeIo().io, revokedRoots.proxy, makeRequest())).toThrow(/own data/);
    expect(reads).toBe(0);
  });

  it('rejects unknown roots keys (enumerable, non-enumerable, or symbol)', () => {
    const { io } = makeIo();
    expect(() =>
      captureSpecimen(io, { ...ROOTS, extra: true } as unknown as CorpusRoots, makeRequest()),
    ).toThrow(/unknown key "extra"/);
    const hidden: Record<string, unknown> = { ...ROOTS };
    Object.defineProperty(hidden, 'extra', { value: true, enumerable: false });
    expect(() => captureSpecimen(io, hidden as unknown as CorpusRoots, makeRequest())).toThrow(
      /unknown key "extra"/,
    );
    const symbolic = { ...ROOTS } as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    expect(() => captureSpecimen(io, symbolic as unknown as CorpusRoots, makeRequest())).toThrow(/unknown key/);
  });

  it('rejects blank roots fields instead of capturing under blank or filesystem-root paths', () => {
    for (const field of ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
        const { io, files } = makeIo();
        expect(
          () => captureSpecimen(io, { ...ROOTS, [field]: blank }, makeRequest()),
          `${field}=${JSON.stringify(blank)}`,
        ).toThrow(`capture: roots.${field} must be a non-empty string`);
        expect(files, `${field}=${JSON.stringify(blank)}`).toEqual({});
      }
    }
  });

  it('rejects unknown request keys instead of silently dropping provenance', () => {
    const { io, files } = makeIo();
    // "capturedat" (typo) used to be ignored: the specimen was written without
    // its capture date, losing provenance the host believed it supplied.
    expect(() =>
      captureSpecimen(io, ROOTS, { ...makeRequest(), capturedat: '2026-12-16' } as unknown as CaptureRequest),
    ).toThrow(/unknown key/);
    expect(() =>
      captureSpecimen(io, ROOTS, { ...makeRequest(), licence: 'MIT' } as unknown as CaptureRequest),
    ).toThrow(/unknown key/);
    expect(files).toEqual({});
  });

  it('rejects non-enumerable unknown request keys in captureSpecimen and captureSpecimenId', () => {
    const { io, files } = makeIo();
    const request = { ...makeRequest() } as Record<string, unknown>;
    Object.defineProperty(request, 'licence', { value: 'MIT', enumerable: false });
    expect(() => captureSpecimen(io, ROOTS, request as unknown as CaptureRequest)).toThrow(
      /unknown key "licence"/,
    );
    expect(() =>
      captureSpecimenId(request as unknown as Pick<CaptureRequest, 'file' | 'group'>),
    ).toThrow(/unknown key "licence"/);
    expect(files).toEqual({});
  });

  it('rejects non-plain request objects instead of silently dropping inherited group and provenance', () => {
    const { io, files } = makeIo();
    const inherited = Object.assign(
      Object.create({ group: 'ui', url: 'https://example.com/transcript', capturedAt: '2026-12-16' }),
      makeRequest(),
    ) as CaptureRequest;
    expect(() => captureSpecimenId(inherited)).toThrow(/capture: request must be a plain object/);
    expect(() => captureSpecimen(io, ROOTS, inherited)).toThrow(/capture: request must be a plain object/);
    expect(Object.keys(files)).toEqual([]);
    const throwingProto = new Proxy(makeRequest(), {
      getPrototypeOf() {
        throw new Error('boom');
      },
    });
    expect(() => captureSpecimenId(throwingProto)).toThrow(/capture: request must be an object/);
    expect(() => captureSpecimen(io, ROOTS, throwingProto)).toThrow(/capture: request must be an object/);
    const nullProto = Object.assign(Object.create(null), makeRequest(), { group: 'v0' }) as CaptureRequest;
    expect(captureSpecimenId(nullProto)).toBe('v0-agent-run');
    const nullProtoIo = makeIo();
    expect(captureSpecimen(nullProtoIo.io, ROOTS, nullProto).id).toBe('v0-agent-run');
  });

  it('rejects symbol own request keys in captureSpecimen and captureSpecimenId', () => {
    const { io, files } = makeIo();
    const request = { ...makeRequest() } as Record<PropertyKey, unknown>;
    request[Symbol('extra')] = 'hidden';
    expect(() => captureSpecimen(io, ROOTS, request as unknown as CaptureRequest)).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );
    expect(() =>
      captureSpecimenId(request as unknown as Pick<CaptureRequest, 'file' | 'group'>),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
    expect(files).toEqual({});
  });

  it('rejects listed optional request fields whose descriptor vanishes instead of dropping group and provenance', () => {
    for (const field of ['group', 'url', 'capturedAt'] as const) {
      const { io, files } = makeIo();
      const target = {
        ...makeRequest(),
        group: 'v0',
        url: 'https://example.com/transcript',
        capturedAt: '2026-12-16',
      };
      const vanished = new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === field ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
      expect(
        () => captureSpecimen(io, ROOTS, vanished as unknown as CaptureRequest),
        field,
      ).toThrow(`capture: request.${field} must be an own data property`);
      expect(Object.keys(files), field).toEqual([]);
    }
  });

  it('captureSpecimenId rejects a listed group whose descriptor vanishes', () => {
    const target = { file: 'agent-run.json', group: 'v0' };
    const vanished = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'group' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() =>
      captureSpecimenId(vanished as unknown as Pick<CaptureRequest, 'file' | 'group'>),
    ).toThrow(/capture: request\.group must be an own data property/);
    expect(
      captureSpecimenId({ file: 'agent-run.json', group: undefined } as unknown as Pick<
        CaptureRequest,
        'file' | 'group'
      >),
    ).toBe('agent-run');
  });

  it('rejects unknown keys in captureSpecimenId instead of silently dropping a misspelled group', () => {
    // "grop" used to be ignored: callers comparing ids saw an ungrouped slug
    // while the request carried a group name.
    expect(() =>
      captureSpecimenId({ file: 'agent-run.json', grop: 'my-group' } as unknown as Pick<CaptureRequest, 'file' | 'group'>),
    ).toThrow(/unknown key "grop"/);
    expect(() =>
      captureSpecimenId({ ...makeRequest(), capturedat: '2026-12-16' } as unknown as Pick<CaptureRequest, 'file' | 'group'>),
    ).toThrow(/unknown key "capturedat"/);
    let reads = 0;
    const hostile: Record<string, unknown> = { file: 'agent-run.json' };
    Object.defineProperty(hostile, 'grop', {
      enumerable: true,
      get() {
        reads += 1;
        return 'my-group';
      },
    });
    expect(() =>
      captureSpecimenId(hostile as unknown as Pick<CaptureRequest, 'file' | 'group'>),
    ).toThrow(/unknown key "grop"/);
    expect(reads).toBe(0);
  });
});

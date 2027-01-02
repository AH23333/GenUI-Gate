import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { audit, auditExitCode, runAudit } from '../src/analyze';
import { renderGithub } from '../src/github';
import type { AuditReport, RuleHit } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const officialFixtures = join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official');

function readOfficial(...segments: string[]): string {
  return readFileSync(join(officialFixtures, ...segments), 'utf8');
}

type Component = { id: string; component: string } & Record<string, unknown>;

function createSurface(
  surfaceId: string,
  components: Component[],
): string {
  return JSON.stringify([
    {
      version: '1.0',
      createSurface: { surfaceId, components },
    },
  ]);
}

function auditSpec(spec: string): AuditReport {
  return audit(spec);
}

describe('audit: hostile JSON own "__proto__" prop (PIT-009 end-to-end)', () => {
  // Raw JSON text (not an object literal) so JSON.parse yields a genuine own
  // "__proto__" data key rather than a prototype assignment.
  const SPEC =
    '[{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
    '{"id":"root","component":"Column","children":["t"]},' +
    '{"id":"t","component":"Text","text":"hi","__proto__":{"polluted":"yes"}}]}}]';

  it('audits it without prototype pollution and preserves the own prop in the IR', () => {
    const report = audit(SPEC);
    expect(report.parseError).toBe(false);
    expect(report.surfaceCount).toBe(1);
    // No global pollution.
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const ir = runAudit(SPEC).gateResults[0]!.ir;
    const child = ir.slots['children']![0]!;
    expect(Object.hasOwn(child.props, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(child.props)).toBe(Object.prototype);
    expect((child.props as Record<string, unknown>)['__proto__']).toEqual({ polluted: 'yes' });
  });
});

describe('audit: official fixtures', () => {
  it('reports a passing basic-v1 example', () => {
    const report = audit(readOfficial('basic-v1', '00_simple-text.json'));
    expect(report.surfaceCount).toBe(1);
    expect(report.liveSurfaceCount).toBe(1);
    expect(report.blockedSurfaceCount).toBe(0);
    expect(report.parseError).toBe(false);
    expect(report.adapterIssueCount).toBe(0);
    expect(report.surfaces[0]?.nodeCount).toBeGreaterThan(0);
    expect(report.surfaces[0]?.irHash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.surfaces[0]?.verdict).toBe('pass');
    expect(report.totalComponents).toBe(report.surfaces[0]?.componentCount);
    expect(auditExitCode(report)).toBe(0);
  });

  it('reports the v1.0 contact_form JSONL lifecycle (ends deleted) as passing', () => {
    const report = audit(readOfficial('spec-cases', 'contact_form_v1_0.jsonl'));
    expect(report.parseError).toBe(false);
    expect(report.surfaceCount).toBe(1);
    expect(report.liveSurfaceCount).toBe(0);
    expect(report.surfaces[0]?.deleted).toBe(true);
    expect(report.surfaces[0]?.blocked).toBe(false);
    expect(auditExitCode(report)).toBe(0);
  });

  it('is deterministic (same input, identical report)', () => {
    const raw = readOfficial('basic-v1', '06_music-player.json');
    expect(audit(raw)).toEqual(audit(raw));
  });

  it('strips a leading BOM before hashing and parsing', () => {
    const raw = readOfficial('basic-v1', '00_simple-text.json');
    expect(audit(`\uFEFF${raw}`)).toEqual(audit(raw));
  });
});

describe('audit: exit code semantics (fail-closed)', () => {
  it('blocks on parse errors', () => {
    const report = audit('this is not json');
    expect(report.parseError).toBe(true);
    expect(report.surfaceCount).toBe(0);
    expect(auditExitCode(report)).toBe(2);
  });

  it('blocks on empty input', () => {
    const report = audit('   ');
    expect(report.parseError).toBe(true);
    expect(auditExitCode(report)).toBe(2);
  });

  it('blocks when no live surface exists (valid JSON, zero surfaces)', () => {
    const report = audit('{}');
    expect(report.parseError).toBe(false);
    expect(report.surfaceCount).toBe(0);
    expect(auditExitCode(report)).toBe(2);
  });

  it('treats a completed (deleted) surface lifecycle as passing, but blocks zero-surface input', () => {
    const spec = JSON.stringify([
      { version: '1.0', createSurface: { surfaceId: 's', components: [{ id: 'root', component: 'Card' }] } },
      { version: '1.0', deleteSurface: { surfaceId: 's' } },
    ]);
    const report = auditSpec(spec);
    expect(report.liveSurfaceCount).toBe(0);
    expect(report.surfaceCount).toBe(1);
    const surface = report.surfaces[0]!;
    expect(surface.deleted).toBe(true);
    expect(surface.blocked).toBe(false);
    expect(surface.irHash).toMatch(/^[0-9a-f]{64}$/);
    expect(auditExitCode(report)).toBe(0);

    const empty = audit('[]');
    expect(empty.surfaceCount).toBe(0);
    expect(auditExitCode(empty)).toBe(2);
  });

  it('blocks a live surface without a renderable tree (missing root)', () => {
    const report = auditSpec(createSurface('s', [{ id: 'lonely', component: 'Text' }]));
    const surface = report.surfaces[0]!;
    expect(surface.blocked).toBe(true);
    expect(surface.irHash).toBeUndefined();
    expect(surface.nodeCount).toBe(0);
    expect(surface.verdict).toBe('pass');
    expect(report.adapterIssues.some((g) => g.code === 'missing-root')).toBe(true);
    expect(report.blockedSurfaceCount).toBe(1);
    expect(auditExitCode(report)).toBe(2);
  });

  it('groups parse errors across JSONL lines with capped samples', () => {
    const lines = ['garbage one', 'garbage two', 'garbage three', 'garbage four'].join('\n');
    const report = audit(lines);
    const group = report.adapterIssues.find((g) => g.code === 'parse-error');
    expect(group?.count).toBe(4);
    expect(group?.samples).toHaveLength(3);
    expect(report.parseError).toBe(true);
  });
});

describe('audit: gate wiring', () => {
  it('reports limits.tree-depth for an over-deep chain', () => {
    const depth = 40;
    const components: Component[] = [];
    for (let i = 0; i < depth; i++) {
      const c: Component = { id: i === 0 ? 'root' : `n${i}`, component: 'Card' };
      if (i + 1 < depth) c.child = `n${i + 1}`;
      components.push(c);
    }
    const report = auditSpec(createSurface('s', components));
    const surface = report.surfaces[0]!;
    expect(surface.verdict).toBe('block');
    expect(surface.blocked).toBe(true);
    const hit = surface.ruleHits.find((h) => h.ruleId === 'limits.tree-depth');
    expect(hit?.count).toBeGreaterThan(0);
    expect(hit?.severity).toBe('critical');
    expect(hit?.action).toBe('block');
    expect(hit?.samples[0]?.message).toContain('exceeds limit');
    expect(auditExitCode(report)).toBe(2);
  });

  it('reports limits.prop-size for oversized props', () => {
    const big = 'x'.repeat(20000);
    const report = auditSpec(
      createSurface('s', [
        { id: 'root', component: 'Text', a: big, b: big, c: big, d: big, e: big },
      ]),
    );
    const surface = report.surfaces[0]!;
    expect(surface.verdict).toBe('block');
    const hit = surface.ruleHits.find((h) => h.ruleId === 'limits.prop-size');
    expect(hit?.count).toBe(5);
    expect(hit?.samples).toHaveLength(3);
    expect(auditExitCode(report)).toBe(2);
  });

  it('counts nodes and depth of a known tree', () => {
    const report = auditSpec(
      createSurface('s', [
        { id: 'root', component: 'Row', children: ['a', 'b'] },
        { id: 'a', component: 'Card', child: 'a1' },
        { id: 'a1', component: 'Text' },
        { id: 'b', component: 'Text' },
      ]),
    );
    const surface = report.surfaces[0]!;
    expect(surface.nodeCount).toBe(4);
    expect(surface.maxDepth).toBe(3);
    expect(report.totalNodes).toBe(4);
    expect(surface.verdict).toBe('pass');
    expect(auditExitCode(report)).toBe(0);
  });
});

describe('audit: a11y baseline', () => {
  it('counts accessibility metadata coverage over the rendered tree', () => {
    const report = auditSpec(
      createSurface('s', [
        { id: 'root', component: 'Column', children: ['a', 'b', 'c'], accessibility: { label: 'root label' } },
        { id: 'a', component: 'Text', accessibility: { description: 'd', live: 'polite', hidden: true } },
        { id: 'b', component: 'Text', accessibility: { label: '' } },
        { id: 'c', component: 'Text' },
      ]),
    );
    const a11y = report.surfaces[0]!.a11y;
    expect(a11y.nodes).toBe(4);
    expect(a11y.withAccessibility).toBe(3);
    expect(a11y.withLabel).toBe(1);
    expect(a11y.withDescription).toBe(1);
    expect(a11y.withLive).toBe(1);
    expect(a11y.withHidden).toBe(1);
  });

  it('does not count whitespace-only label, description, or live values as coverage', () => {
    const report = auditSpec(
      createSurface('s', [
        {
          id: 'root',
          component: 'Text',
          accessibility: { label: '   ', description: '\t', live: ' \n ' },
        },
      ]),
    );
    const a11y = report.surfaces[0]!.a11y;
    expect(a11y).toEqual({
      nodes: 1,
      withAccessibility: 1,
      withLabel: 0,
      withDescription: 0,
      withLive: 0,
      withHidden: 0,
    });
  });

  it('ignores non-object accessibility props', () => {
    const report = auditSpec(
      createSurface('s', [{ id: 'root', component: 'Text', accessibility: 'nope' }]),
    );
    const a11y = report.surfaces[0]!.a11y;
    expect(a11y.nodes).toBe(1);
    expect(a11y.withAccessibility).toBe(0);
  });
});

describe('audit: report totals', () => {
  it('aggregates across multiple surfaces', () => {
    const report = audit(
      JSON.stringify([
        {
          version: '1.0',
          createSurface: { surfaceId: 'a', catalogId: 'basic-v1', components: [{ id: 'root', component: 'Text' }] },
        },
        {
          version: '1.0',
          createSurface: { surfaceId: 'b', components: [{ id: 'root', component: 'Row', children: ['x'] }, { id: 'x', component: 'Text' }] },
        },
      ]),
    );
    expect(report.surfaceCount).toBe(2);
    expect(report.liveSurfaceCount).toBe(2);
    expect(report.surfaces[0]?.catalogId).toBe('basic-v1');
    expect(report.surfaces[1]?.catalogId).toBeUndefined();
    expect(report.totalComponents).toBe(3);
    expect(report.totalNodes).toBe(3);
    expect(report.inputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(auditExitCode(report)).toBe(0);
  });

  it('reads exit-code fields via own data descriptors without running getters', () => {
    let reads = 0;
    const report = audit('{}');
    for (const field of ['parseError', 'surfaceCount', 'blockedSurfaceCount'] as const) {
      const hostile = { ...report };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          reads += 1;
          return report[field];
        },
      });
      expect(() => auditExitCode(hostile)).toThrow(RangeError);
    }
    const { proxy: revoked, revoke } = Proxy.revocable(report, {});
    revoke();
    expect(() => auditExitCode(revoked)).toThrow(RangeError);
    expect(() => auditExitCode({ ...report, surfaceCount: undefined } as unknown as AuditReport)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(auditExitCode(report)).toBe(2);
    expect(auditExitCode(audit(readOfficial('basic-v1', '00_simple-text.json')))).toBe(0);
  });

  it('rejects non-finite and non-integer exit-code counters instead of failing open', () => {
    const report = audit(readOfficial('basic-v1', '00_simple-text.json'));
    expect(auditExitCode(report)).toBe(0);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        auditExitCode({ ...report, surfaceCount: bad } as unknown as AuditReport),
      ).toThrow(RangeError);
      expect(() =>
        auditExitCode({ ...report, blockedSurfaceCount: bad } as unknown as AuditReport),
      ).toThrow(RangeError);
    }
    expect(() =>
      auditExitCode({ ...report, blockedSurfaceCount: report.surfaceCount + 1 } as AuditReport),
    ).toThrow(RangeError);
  });

  it('validates report consistency before returning an exit code', () => {
    const blocked = auditSpec(createSurface('s', [{ id: 'lonely', component: 'Text' }]));
    expect(blocked.blockedSurfaceCount).toBe(1);
    expect(blocked.surfaces[0]?.blocked).toBe(true);
    expect(() => auditExitCode({ ...blocked, blockedSurfaceCount: 0 })).toThrow(RangeError);
    const passing = audit(readOfficial('basic-v1', '00_simple-text.json'));
    expect(auditExitCode(passing)).toBe(0);
    expect(() =>
      auditExitCode({
        ...passing,
        adapterIssues: [{ code: 'parse-error', count: 1, samples: ['bad line'] }],
      } as AuditReport),
    ).toThrow(/parseError/);
    expect(() =>
      auditExitCode({ ...passing, extra: true } as unknown as AuditReport),
    ).toThrow(/unknown key/);
  });

  it('rejects forged verdict/rule-hit enum strings in exit-code validation', () => {
    const passing = audit(readOfficial('basic-v1', '00_simple-text.json'));
    const clone = (): AuditReport => JSON.parse(JSON.stringify(passing)) as AuditReport;

    const unknownVerdict = clone();
    unknownVerdict.surfaces[0]!.verdict = 'wat' as never;
    unknownVerdict.surfaces[0]!.ruleHits = [
      { ruleId: 'rule', severity: 'critical', action: 'block', count: 1, samples: [] },
    ];
    expect(() => auditExitCode(unknownVerdict)).toThrow(/verdict must be pass/);

    const unknownAction = clone();
    unknownAction.surfaces[0]!.ruleHits = [
      { ruleId: 'rule', severity: 'critical', action: 'BLOCK' as never, count: 1, samples: [] },
    ];
    expect(() => auditExitCode(unknownAction)).toThrow(/action must be pass/);

    const unknownSeverity = clone();
    unknownSeverity.surfaces[0]!.ruleHits = [
      { ruleId: 'rule', severity: 'fatal' as never, action: 'pass', count: 1, samples: [] },
    ];
    expect(() => auditExitCode(unknownSeverity)).toThrow(/severity must be info/);

    const unknownShadowAction = clone();
    unknownShadowAction.surfaces[0]!.ruleHits = [
      {
        ruleId: 'rule',
        severity: 'warn',
        action: 'pass',
        shadow: true,
        shadowAction: 'BLOCK' as never,
        count: 1,
        samples: [],
      },
    ];
    expect(() => auditExitCode(unknownShadowAction)).toThrow(/shadowAction must be pass/);
  });

  it('rejects illegal severity/action combinations in exit-code validation (KAN-471)', () => {
    const passing = audit(readOfficial('basic-v1', '00_simple-text.json'));
    const clone = (): AuditReport => JSON.parse(JSON.stringify(passing)) as AuditReport;
    const invalidHits: Array<[RuleHit, RegExp]> = [
      [
        { ruleId: 'rule', severity: 'error', action: 'pass', count: 1, samples: [] },
        /severity\/action combination is not legal/,
      ],
      [
        { ruleId: 'rule', severity: 'critical', action: 'pass', count: 1, samples: [] },
        /severity\/action combination is not legal/,
      ],
      [
        {
          ruleId: 'rule',
          severity: 'info',
          action: 'pass',
          shadow: true,
          shadowAction: 'block',
          count: 1,
          samples: [],
        },
        /severity\/shadowAction combination is not legal/,
      ],
    ];
    for (const [hit, pattern] of invalidHits) {
      const forged = clone();
      forged.surfaces[0]!.ruleHits = [hit];
      expect(() => auditExitCode(forged)).toThrow(pattern);
    }
    const legal = clone();
    legal.surfaces[0]!.ruleHits = [
      { ruleId: 'rule', severity: 'warn', action: 'pass', count: 1, samples: [] },
    ];
    expect(auditExitCode(legal)).toBe(0);
  });

  it('rejects unknown adapter issue codes in exit-code validation', () => {
    const passing = audit(readOfficial('basic-v1', '00_simple-text.json'));
    for (const code of ['parse_error', 'raw-parse-error', 'not-a-code']) {
      const forged = {
        ...passing,
        adapterIssues: [{ code: code as never, count: 1, samples: ['forged issue'] }],
        adapterIssueCount: 1,
      } as AuditReport;
      expect(() => auditExitCode(forged)).toThrow(
        /adapterIssues\[0\]\.code must be a known adapter issue code/,
      );
    }
  });

  it('rejects empty or malformed content hashes in exit-code validation', () => {
    const passing = audit(readOfficial('basic-v1', '00_simple-text.json'));
    const clone = (): AuditReport => JSON.parse(JSON.stringify(passing)) as AuditReport;

    const emptyInputHash = clone();
    emptyInputHash.inputSha256 = '';
    expect(() => auditExitCode(emptyInputHash)).toThrow(/inputSha256 must be a 64-hex sha256/);

    const malformedInputHash = clone();
    malformedInputHash.inputSha256 = 'Z'.repeat(64);
    expect(() => auditExitCode(malformedInputHash)).toThrow(/inputSha256 must be a 64-hex sha256/);

    const emptyIrHash = clone();
    emptyIrHash.surfaces[0]!.irHash = '';
    expect(() => auditExitCode(emptyIrHash)).toThrow(/surfaces\[0\]\.irHash must be a 64-hex sha256/);

    const malformedIrHash = clone();
    malformedIrHash.surfaces[0]!.irHash = 'not-a-sha256';
    expect(() => auditExitCode(malformedIrHash)).toThrow(/surfaces\[0\]\.irHash must be a 64-hex sha256/);
  });

  it('rejects non-string rawInput before touching its properties', () => {
    let reads = 0;
    const hostile = {
      startsWith() {
        reads += 1;
        return false;
      },
      slice() {
        reads += 1;
        return '';
      },
    };
    expect(() => runAudit(hostile as unknown as string)).toThrow(RangeError);
    expect(() => audit(hostile as unknown as string)).toThrow(RangeError);
    expect(() => audit(null as unknown as string)).toThrow(RangeError);
    expect(() => audit(new String('{}') as unknown as string)).toThrow(RangeError);
    expect(() => audit(123 as unknown as string)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('validates policy and policyMeta field types before constructing the report', () => {
    expect(() => audit('{}', { policy: 123 as never })).toThrow(RangeError);
    expect(() => audit('{}', { policy: null as never })).toThrow(RangeError);
    const hash = 'a'.repeat(64);
    expect(() => audit('{}', { policyMeta: { policyHash: 123 as never, ruleCount: 3 } })).toThrow(RangeError);
    expect(() => audit('{}', { policyMeta: { policyHash: hash, ruleCount: '3' as never } })).toThrow(RangeError);
    expect(() => audit('{}', { policyMeta: { policyHash: hash, ruleCount: Number.NaN } })).toThrow(RangeError);
    expect(() => audit('{}', { policyMeta: { policyHash: hash, ruleCount: Number.POSITIVE_INFINITY } })).toThrow(
      RangeError,
    );
    expect(() => audit('{}', { policyMeta: { policyHash: hash, ruleCount: 1.5 } })).toThrow(RangeError);
    expect(() => audit('{}', { policyMeta: { policyHash: hash, ruleCount: -1 } })).toThrow(RangeError);
    const report = audit('{}', { policyMeta: { policyHash: hash, ruleCount: 3 } });
    expect(report.policy).toEqual({ policyHash: hash, ruleCount: 3 });
  });

  it('rejects unknown audit option keys instead of silently skipping the stage they name', () => {
    // `policiy` (or `policyMetа` with a homoglyph) used to be ignored: the run
    // produced an unaudited report while the host believed policy evaluation ran.
    expect(() =>
      audit('{}', { policiy: () => ({ entries: [], fixRequests: [] }) } as unknown as never),
    ).toThrow(/unknown key "policiy"/);
    expect(() => audit('{}', { policyMetadata: {} } as unknown as never)).toThrow(
      /unknown key "policyMetadata"/,
    );
    // Known keys keep working, including an explicit undefined.
    expect(audit('{}', { policy: undefined }).surfaceCount).toBe(0);
  });

  it('rejects listed audit option descriptors that vanish instead of skipping policy evaluation', () => {
    let calls = 0;
    const target = {
      policy: () => {
        calls += 1;
        return [];
      },
      policyMeta: { policyHash: 'a'.repeat(64), ruleCount: 1 },
    };
    const hide = (keys: string[]): never =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          keys.includes(String(key)) ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      }) as unknown as never;
    expect(() => audit('{}', hide(['policy']))).toThrow(
      /audit options\.policy must be an own data property/,
    );
    expect(() => audit('{}', hide(['policyMeta']))).toThrow(
      /audit options\.policyMeta must be an own data property/,
    );
    expect(calls).toBe(0);
  });

  it('rejects non-enumerable unknown audit option and policyMeta keys', () => {
    const hiddenOptions: Record<string, unknown> = {};
    Object.defineProperty(hiddenOptions, 'policiy', {
      value: () => ({ entries: [], fixRequests: [] }),
      enumerable: false,
    });
    expect(() => audit('{}', hiddenOptions as never)).toThrow(/unknown key "policiy"/);
    const hiddenMeta: Record<string, unknown> = { policyHash: 'a'.repeat(64), ruleCount: 1 };
    Object.defineProperty(hiddenMeta, 'rulecount', {
      value: 2,
      enumerable: false,
    });
    expect(() => audit('{}', { policyMeta: hiddenMeta } as never)).toThrow(/unknown key "rulecount"/);
  });

  it('rejects symbol own keys on audit options and policyMeta', () => {
    const symbolicOptions: Record<PropertyKey, unknown> = {};
    symbolicOptions[Symbol('extra')] = true;
    expect(() => audit('{}', symbolicOptions as never)).toThrow(/unknown key "Symbol\(extra\)"/);
    const symbolicMeta: Record<PropertyKey, unknown> = { policyHash: 'a'.repeat(64), ruleCount: 1 };
    symbolicMeta[Symbol('extra')] = true;
    expect(() => audit('{}', { policyMeta: symbolicMeta } as never)).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('rejects array audit options and unknown or array policyMeta keys', () => {
    expect(() => audit('{}', [] as unknown as never)).toThrow(/audit options must be an object/);
    expect(() =>
      audit('{}', { policyMeta: { policyHash: 'abc', ruleCount: 1, rulecount: 1 } } as unknown as never),
    ).toThrow(/unknown key "rulecount"/);
    expect(() =>
      audit('{}', { policyMeta: Object.assign([], { policyHash: 'abc', ruleCount: 1 }) } as unknown as never),
    ).toThrow(/policyMeta must be an object/);
  });

  it('rejects non-plain policyMeta records instead of copying their own fields', () => {
    const hash = 'a'.repeat(64);
    const dateMeta = Object.assign(new Date('2027-01-02T00:00:00Z'), { policyHash: hash, ruleCount: 2 });
    expect(() => audit('{}', { policyMeta: dateMeta } as never)).toThrow(/policyMeta must be a plain object/);
    class MetaRecord {}
    const classMeta = Object.assign(new MetaRecord(), { policyHash: hash, ruleCount: 2 });
    expect(() => audit('{}', { policyMeta: classMeta } as never)).toThrow(/policyMeta must be a plain object/);
  });

  it('rejects non-plain audit options records instead of silently skipping policy evaluation', () => {
    const spec = createSurface('s', [{ id: 'root', component: 'Text', text: 'hi' }]);
    const policy = () => ({
      entries: [
        { ruleId: 'audit.probe', severity: 'error', action: 'block', nodePath: '<root>', message: 'blocked' },
      ],
      fixRequests: [],
    });
    expect(() => audit(spec, new Date() as never)).toThrow(/audit options must be a plain object/);
    const hostileProto = new Proxy({}, {
      getPrototypeOf(): never {
        throw new Error('proto trap');
      },
    });
    expect(() => audit(spec, hostileProto as never)).toThrow(/audit options must be an object/);
    const inherited = Object.create({ policy }) as Record<string, unknown>;
    expect(() => audit(spec, inherited as never)).toThrow(/audit options must be a plain object/);
    const ownOnCustomProto = Object.create(
      { policy },
      { policy: { value: policy, enumerable: true, configurable: true, writable: true } },
    ) as Record<string, unknown>;
    expect(() => audit(spec, ownOnCustomProto as never)).toThrow(/audit options must be a plain object/);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['policy'] = policy;
    const report = audit(spec, nullProto as never);
    expect(report.surfaces[0]?.ruleHits.map((hit) => hit.ruleId)).toEqual(['audit.probe']);
    expect(report.surfaces[0]?.verdict).toBe('block');
  });

  it('records input size in UTF-8 bytes', () => {
    const report = audit('{"a": 1}');
    expect(report.inputBytes).toBe(8);
  });

  it('keeps an enforced block visible when the same rule id also has shadow entries', () => {
    const spec = createSurface('s', [{ id: 'root', component: 'Text' }]);
    const entries = [
      {
        ruleId: 'shared-rule',
        severity: 'error' as const,
        action: 'block' as const,
        nodePath: '<root>',
        message: 'enforced block',
      },
      {
        ruleId: 'shared-rule',
        severity: 'error' as const,
        action: 'pass' as const,
        shadowAction: 'block' as const,
        nodePath: '<root>',
        message: '[shadow] shadow block',
      },
    ];
    const report = audit(spec, { policy: () => ({ entries, fixRequests: [] }) });
    const hit = report.surfaces[0]!.ruleHits.find((entry) => entry.ruleId === 'shared-rule')!;
    expect(hit.action).toBe('block');
    expect(hit.shadow).toBeUndefined();
    expect(hit.shadowAction).toBeUndefined();
    expect(renderGithub(report, 'spec.json')).toContain(
      '::error file=spec.json,title=GenUI%20Gate::surface "s": shared-rule (error/block)',
    );

    const reversed = audit(spec, {
      policy: () => ({ entries: [entries[1]!, entries[0]!], fixRequests: [] }),
    });
    const reversedHit = reversed.surfaces[0]!.ruleHits.find((entry) => entry.ruleId === 'shared-rule')!;
    expect(reversedHit.action).toBe('block');
    expect(reversedHit.shadow).toBeUndefined();
    expect(reversedHit.shadowAction).toBeUndefined();
  });

  it('isolates shadow entries from enforced rule hit severity, count and samples (KAN-468)', () => {
    const spec = createSurface('s', [{ id: 'root', component: 'Text' }]);
    const shadow = {
      ruleId: 'shared-rule',
      severity: 'error' as const,
      action: 'pass' as const,
      shadowAction: 'block' as const,
      nodePath: '<root>',
      message: '[shadow] shadow block',
    };
    const enforced = {
      ruleId: 'shared-rule',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'enforced pass',
    };
    for (const entries of [[shadow, enforced], [enforced, shadow]]) {
      const report = audit(spec, { policy: () => ({ entries, fixRequests: [] }) });
      const hit = report.surfaces[0]!.ruleHits.find((entry) => entry.ruleId === 'shared-rule')!;
      expect(hit).toEqual({
        ruleId: 'shared-rule',
        severity: 'warn',
        action: 'pass',
        count: 1,
        samples: [{ nodePath: '<root>', message: 'enforced pass' }],
      });
      expect(hit.shadow).toBeUndefined();
      expect(hit.shadowAction).toBeUndefined();
    }
    const shadowOnly = audit(spec, {
      policy: () => ({ entries: [shadow], fixRequests: [] }),
    });
    expect(shadowOnly.surfaces[0]!.ruleHits[0]).toEqual({
      ruleId: 'shared-rule',
      severity: 'error',
      action: 'pass',
      count: 1,
      samples: [{ nodePath: '<root>', message: '[shadow] shadow block' }],
      shadow: true,
      shadowAction: 'block',
    });
  });

  it('keeps the worst severity and action when one rule id repeats in a trace', () => {
    // Gate trace can contain repeated entries for one rule id with different
    // severity/action values. Grouping must keep the worst result instead of
    // taking the first entry, or ruleHits would contradict the surface verdict.
    const spec = createSurface('s', [{ id: 'root', component: 'Text' }]);
    const report = audit(spec, {
      policy: () => ({
        entries: [
          {
            ruleId: 'policy.degraded',
            severity: 'warn',
            action: 'pass',
            nodePath: '<root>',
            message: 'transform',
          },
          {
            ruleId: 'policy.degraded',
            severity: 'error',
            action: 'requireApproval',
            nodePath: '<root>',
            message: 'degraded',
          },
        ],
        fixRequests: [],
      }),
    });
    const surface = report.surfaces[0]!;
    const hit = surface.ruleHits.find((entry) => entry.ruleId === 'policy.degraded')!;
    expect(hit.count).toBe(2);
    expect(hit.action).toBe('requireApproval');
    expect(hit.severity).toBe('error');
    expect(hit.samples.map((sample) => sample.message)).toEqual(['transform', 'degraded']);
    expect(surface.verdict).toBe('requireApproval');
  });
});

describe('KAN-210 boundary regressions', () => {
  it('blocks an IR whose component props exceed canonical depth instead of throwing', () => {
    let value: unknown = { leaf: true };
    for (let index = 0; index < 254; index += 1) value = { a: value };
    const raw = JSON.stringify([{
      version: '1.0',
      createSurface: { surfaceId: 'deep', components: [{ id: 'root', component: 'Text', value }] },
    }]);
    expect(() => runAudit(raw)).not.toThrow();
    const report = runAudit(raw).report;
    expect(report.blockedSurfaceCount).toBe(1);
    expect(report.surfaces[0]?.irHash).toBeUndefined();
    expect(report.adapterIssues.some((issue) => issue.code === 'invalid-components')).toBe(true);
  });
});

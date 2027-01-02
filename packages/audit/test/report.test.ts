import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { audit, auditExitCode } from '../src/analyze';
import { renderGithub } from '../src/github';
import { renderHtml } from '../src/html';
import { renderJson, renderText } from '../src/report';
import type { AuditReport } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));

function official(...segments: string[]): string {
  return readFileSync(
    join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official', ...segments),
    'utf8',
  );
}

function passingReport(): AuditReport {
  return audit(official('basic-v1', '06_music-player.json'));
}

function blockedReport(): AuditReport {
  return audit(JSON.stringify([
    {
      version: '1.0',
      createSurface: { surfaceId: 'broken', components: [{ id: 'not-root', component: 'Text' }] },
    },
  ]));
}

function parseErrorReport(): AuditReport {
  return audit('garbage');
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

describe('renderText', () => {
  it('renders a passing report with the surface, verdict, and overall PASS', () => {
    const text = renderText(passingReport());
    expect(text).toContain('GenUI Gate audit report');
    expect(text).toContain('Verdict: pass');
    expect(text).toContain('Overall: PASS');
    expect(text).toContain('Rule violations: none');
    expect(text).toContain('IR hash: ');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('renders a blocked report with block reasons and the overall BLOCK', () => {
    const text = renderText(blockedReport());
    expect(text).toContain('[blocked]');
    expect(text).toContain('Overall: BLOCK (1 surface(s) blocked)');
    expect(text).toContain('missing-root');
  });

  it('renders parse errors and issue groups with samples', () => {
    const text = renderText(parseErrorReport());
    expect(text).toContain('Adapter issues:');
    expect(text).toContain('parse-error x1');
    expect(text).toContain('Overall: BLOCK');
    expect(text).toContain('parse errors present');
  });

  it('marks deleted surfaces without counting them as blocked', () => {
    const report = audit(JSON.stringify([
      {
        version: '1.0',
        createSurface: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
      },
      { version: '1.0', deleteSurface: { surfaceId: 's' } },
    ]));
    const text = renderText(report);
    expect(text).toContain('[deleted]');
    expect(text).toContain('Overall: PASS');
    expect(text).not.toContain('[blocked]');
    expect(text).not.toContain('Overall: BLOCK');
  });

  it('renders each rule hit with severity, action, count, and samples', () => {
    const depth = 40;
    const components: Array<Record<string, unknown>> = [];
    for (let i = 0; i < depth; i++) {
      components.push({
        id: i === 0 ? 'root' : `n${i}`,
        component: 'Card',
        ...(i + 1 < depth ? { child: `n${i + 1}` } : {}),
      });
    }
    const deep = audit(
      JSON.stringify([
        { version: '1.0', createSurface: { surfaceId: 's', components } },
      ]),
    );
    expect(deep.surfaces[0]?.ruleHits.length).toBeGreaterThan(0);
    const text = renderText(deep);
    expect(text).toContain('Rule: limits.tree-depth (critical/block) x');
    expect(text).toContain('exceeds limit');
  });

  it('stays ASCII-only across pass, block, and parse-error reports', () => {
    for (const report of [passingReport(), blockedReport(), parseErrorReport()]) {
      expect(isAscii(renderText(report))).toBe(true);
    }
  });

  it('strips control characters from all metadata fields (hashes, verdict, rule fields, issue code)', () => {
    const report = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    report.inputSha256 = 'sha\u001b[31m\u009b2J\nFORGED-SHA';
    report.surfaces[0]!.irHash = 'ir\nFORGED-IR';
    const hostile = report as unknown as {
      adapterIssues: unknown[];
      surfaces: Array<{ verdict: string; ruleHits: unknown[] }>;
    };
    hostile.surfaces[0]!.verdict = 'block\nFORGED-VERDICT';
    hostile.surfaces[0]!.ruleHits = [
      {
        ruleId: 'rule\nFORGED-RULE',
        severity: 'critical\nFORGED-SEV',
        action: 'block\nFORGED-ACT',
        shadow: true,
        shadowAction: 'block\nFORGED-SHADOW',
        count: 1,
        samples: [{ nodePath: 'root\nFORGED-PATH', message: 'msg\nFORGED-MSG' }],
      },
    ];
    hostile.adapterIssues = [{ code: 'parse-error\nFORGED-CODE', count: 1, samples: ['sample\nFORGED-SAMPLE'] }];
    report.adapterIssueCount = 1;
    const text = renderText(report);
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\u009b');
    expect(text).not.toMatch(/^FORGED/m);
    expect(text).not.toContain('\nFORGED');
    expect(text).toContain('FORGED-SHA');
    expect(text).toContain('FORGED-IR');
    expect(text).toContain('FORGED-CODE');
  });
});

describe('renderJson', () => {
  it('round-trips a passing report losslessly', () => {
    const report = passingReport();
    const parsed = JSON.parse(renderJson(report)) as AuditReport;
    expect(parsed).toEqual(report);
  });

  it('round-trips a blocked report losslessly', () => {
    const report = blockedReport();
    const parsed = JSON.parse(renderJson(report)) as AuditReport;
    expect(parsed).toEqual(report);
  });

  it('ends with a newline', () => {
    expect(renderJson(passingReport()).endsWith('\n')).toBe(true);
  });
});

describe('renderers hostile report descriptors', () => {
  it('rejects accessor-backed report fields without invoking getters', () => {
    let reads = 0;
    const clone = (): Record<string, unknown> =>
      JSON.parse(JSON.stringify(passingReport())) as Record<string, unknown>;
    const renderAll = (report: unknown, file = 'spec.json'): void => {
      expect(() => renderJson(report as AuditReport)).toThrow(RangeError);
      expect(() => renderText(report as AuditReport)).toThrow(RangeError);
      expect(() => renderHtml(report as AuditReport)).toThrow(RangeError);
      expect(() => renderGithub(report as AuditReport, file)).toThrow(RangeError);
    };

    const root = clone();
    Object.defineProperty(root, 'inputSha256', {
      enumerable: true,
      get() {
        reads += 1;
        return 'sha';
      },
    });
    renderAll(root);

    const nested = clone();
    const surface = (nested['surfaces'] as Record<string, unknown>[])[0]!;
    Object.defineProperty(surface, 'surfaceId', {
      enumerable: true,
      get() {
        reads += 1;
        return 's';
      },
    });
    renderAll(nested);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    renderAll(revoked);
    expect(reads).toBe(0);
  });
});

describe('renderGithub file argument validation', () => {
  it('rejects non-string file arguments without coercing hostile values', () => {
    const report = passingReport();
    let reads = 0;
    const hostile = {
      replace() {
        reads += 1;
        return 'x';
      },
      toString() {
        reads += 1;
        return 'x';
      },
    };
    for (const file of [undefined, null, 42, {}, [], hostile]) {
      expect(() => renderGithub(report, file as unknown as string)).toThrow(RangeError);
    }
    expect(reads).toBe(0);
  });

  it('rejects blank or control-only file arguments instead of emitting malformed annotations', () => {
    const report = passingReport();
    for (const file of ['', '   ', '\n\t', '\u001b']) {
      expect(() => renderGithub(report, file)).toThrow(/file must be a non-empty string/);
    }
  });
});

describe('audit report numeric validation', () => {
  it('rejects NaN and Infinity in report numbers so renderers never emit invalid JSON', () => {
    const badRoot = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    badRoot.surfaceCount = Number.NaN;
    expect(() => renderJson(badRoot)).toThrow(RangeError);
    expect(() => renderText(badRoot)).toThrow(RangeError);
    expect(() => renderHtml(badRoot)).toThrow(RangeError);
    expect(() => renderGithub(badRoot, 'spec.json')).toThrow(RangeError);

    const badNested = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    badNested.surfaces[0]!.a11y.nodes = Number.POSITIVE_INFINITY;
    expect(() => renderJson(badNested)).toThrow(RangeError);
    expect(() => renderJson({ ...passingReport(), inputBytes: Number.NEGATIVE_INFINITY })).toThrow(RangeError);
  });

  it('rejects negative, fractional, and unsafe integer counts', () => {
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => renderJson({ ...passingReport(), surfaceCount: bad })).toThrow(RangeError);
      const nested = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
      nested.surfaces[0]!.componentCount = bad;
      expect(() => renderText(nested)).toThrow(RangeError);
      const a11y = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
      a11y.surfaces[0]!.a11y.withLabel = bad;
      expect(() => renderHtml(a11y)).toThrow(RangeError);
    }
  });

  it('rejects reports whose aggregate counts contradict the surfaces array', () => {
    // analyze() derives surfaceCount from surfaces.length; a hand-built report that
    // disagrees renders "Surfaces: 0" beside a surface list (and misleads exit codes).
    const base = passingReport();
    expect(base.surfaces.length).toBe(base.surfaceCount);
    expect(() => renderJson({ ...base, surfaceCount: base.surfaceCount + 1 })).toThrow(RangeError);
    expect(() => renderText({ ...base, surfaceCount: 0 })).toThrow(RangeError);
    expect(() => renderHtml({ ...base, surfaceCount: base.surfaceCount + 1 })).toThrow(RangeError);
    expect(() => renderGithub({ ...base, surfaceCount: base.surfaceCount + 1 }, 'spec.json')).toThrow(RangeError);
    // blocked is a subset of live, which is a subset of all surfaces.
    expect(() =>
      renderJson({ ...base, blockedSurfaceCount: base.liveSurfaceCount + 1 }),
    ).toThrow(RangeError);
    expect(() => renderJson({ ...base, liveSurfaceCount: base.surfaceCount + 1 })).toThrow(RangeError);
    // consistent reports still render
    expect(renderJson(base)).toContain('"surfaceCount"');
  });

  it('rejects live/blocked/component/node aggregates that contradict the surfaces', () => {
    const base = passingReport();
    expect(base.liveSurfaceCount).toBe(base.surfaceCount);
    expect(base.blockedSurfaceCount).toBe(0);
    expect(() => renderJson({ ...base, liveSurfaceCount: 0 })).toThrow(RangeError);
    expect(() => renderJson({ ...base, blockedSurfaceCount: 1 })).toThrow(RangeError);
    // A live surface flagged blocked while the aggregate says 0 is fail-open:
    // auditExitCode trusts blockedSurfaceCount and would return PASS.
    const blockedSurface = { ...base.surfaces[0]!, blocked: true };
    expect(() =>
      renderJson({ ...base, surfaces: [blockedSurface], blockedSurfaceCount: 0 } as AuditReport),
    ).toThrow(RangeError);
    const deleted = { ...base.surfaces[0]!, deleted: true, blocked: false };
    expect(() =>
      renderJson({ ...base, surfaces: [deleted], liveSurfaceCount: base.liveSurfaceCount } as AuditReport),
    ).toThrow(RangeError);
    expect(() =>
      renderJson({
        ...base,
        surfaces: [{ ...deleted, blocked: true }],
        liveSurfaceCount: 0,
        blockedSurfaceCount: 0,
      } as AuditReport),
    ).toThrow(/deleted/);
    expect(() => renderJson({ ...base, totalComponents: base.totalComponents + 1 })).toThrow(RangeError);
    expect(() => renderJson({ ...base, totalNodes: base.totalNodes + 1 })).toThrow(RangeError);
  });

  it('rejects nonzero component/node totals when there are no surfaces', () => {
    const base = passingReport();
    const empty = {
      ...base,
      surfaceCount: 0,
      liveSurfaceCount: 0,
      blockedSurfaceCount: 0,
      totalComponents: 0,
      totalNodes: 0,
      surfaces: [],
    } as AuditReport;
    expect(renderJson(empty)).toContain('"surfaceCount": 0');
    expect(() => renderJson({ ...empty, totalComponents: 1 })).toThrow(/totalComponents/);
    expect(() => renderJson({ ...empty, totalNodes: 1 })).toThrow(/totalNodes/);
  });

  it('rejects adapterIssueCount that disagrees with adapterIssues group totals', () => {
    const base = passingReport();
    expect(base.adapterIssueCount).toBe(0);
    expect(() => renderJson({ ...base, adapterIssueCount: 1 })).toThrow(RangeError);
    const parsed = parseErrorReport();
    expect(parsed.adapterIssues.reduce((sum, group) => sum + group.count, 0)).toBe(parsed.adapterIssueCount);
    expect(() => renderJson({ ...parsed, adapterIssueCount: parsed.adapterIssueCount + 1 })).toThrow(RangeError);
    const inflated = JSON.parse(JSON.stringify(parsed)) as AuditReport;
    inflated.adapterIssues[0]!.count += 1;
    expect(() => renderText(inflated)).toThrow(RangeError);
  });

  it('rejects passing reports with a parse-error adapter group when parseError is false', () => {
    const base = passingReport();
    expect(base.parseError).toBe(false);
    const forged = {
      ...base,
      adapterIssues: [{ code: 'parse-error', count: 1, samples: ['bad line'] }],
    } as AuditReport;
    expect(() => renderJson(forged)).toThrow(/parseError/);
    expect(() => renderText(forged)).toThrow(/parseError/);
    expect(() => renderHtml(forged)).toThrow(/parseError/);
    expect(() => renderGithub(forged, 'spec.json')).toThrow(/parseError/);
    expect(renderJson(parseErrorReport())).toContain('"parseError": true');
  });

  it('rejects a11y baseline counts that contradict nodeCount or accessibility totals', () => {
    const base = passingReport();
    const surface = base.surfaces[0]!;
    expect(surface.a11y.nodes).toBe(surface.nodeCount);
    const mutateA11y = (change: (a11y: AuditReport['surfaces'][number]['a11y']) => void): AuditReport => {
      const copy = JSON.parse(JSON.stringify(base)) as AuditReport;
      change(copy.surfaces[0]!.a11y);
      return copy;
    };
    const nodeMismatch = mutateA11y((a11y) => {
      a11y.nodes = surface.nodeCount + 1;
    });
    expect(() => renderJson(nodeMismatch)).toThrow(/a11y/);
    expect(() => renderText(nodeMismatch)).toThrow(/a11y/);
    expect(() => renderHtml(nodeMismatch)).toThrow(/a11y/);
    expect(() => renderGithub(nodeMismatch, 'spec.json')).toThrow(/a11y/);
    const tooManyAccessible = mutateA11y((a11y) => {
      a11y.withAccessibility = surface.nodeCount + 1;
    });
    expect(() => renderJson(tooManyAccessible)).toThrow(/a11y/);
    for (const key of ['withLabel', 'withDescription', 'withLive', 'withHidden'] as const) {
      const overSubtotal = mutateA11y((a11y) => {
        a11y[key] = surface.a11y.withAccessibility + 1;
      });
      expect(() => renderJson(overSubtotal)).toThrow(/a11y/);
    }
  });

  it('rejects surface blocked flags that contradict live/IR/verdict state', () => {
    const base = passingReport();
    const surface = base.surfaces[0]!;
    expect(surface.deleted).toBe(false);
    expect(surface.irHash).toBeDefined();
    expect(surface.blocked).toBe(false);
    const clone = (): AuditReport => JSON.parse(JSON.stringify(base)) as AuditReport;
    const blockVerdictUnflagged = clone();
    blockVerdictUnflagged.surfaces[0]!.verdict = 'block';
    expect(() => renderJson(blockVerdictUnflagged)).toThrow(/blocked/);
    expect(() => renderText(blockVerdictUnflagged)).toThrow(/blocked/);
    expect(() => renderHtml(blockVerdictUnflagged)).toThrow(/blocked/);
    expect(() => renderGithub(blockVerdictUnflagged, 'spec.json')).toThrow(/blocked/);
    const missingIrUnflagged = clone();
    delete missingIrUnflagged.surfaces[0]!.irHash;
    expect(() => renderJson(missingIrUnflagged)).toThrow(/blocked/);
    const flaggedPassing = clone();
    flaggedPassing.surfaces[0]!.blocked = true;
    flaggedPassing.blockedSurfaceCount = 1;
    expect(() => renderJson(flaggedPassing)).toThrow(/blocked/);
    const deletedFlagged = clone();
    deletedFlagged.surfaces[0]!.deleted = true;
    deletedFlagged.surfaces[0]!.blocked = true;
    deletedFlagged.liveSurfaceCount = 0;
    deletedFlagged.blockedSurfaceCount = 0;
    expect(() => renderJson(deletedFlagged)).toThrow(/blocked/);
  });

  it('rejects a passing surface whose ruleHits contain a block action', () => {
    const forged = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    forged.surfaces[0]!.ruleHits = [
      { ruleId: 'limits.prop-size', severity: 'critical', action: 'block', count: 1, samples: [] },
    ];
    expect(() => renderJson(forged)).toThrow(/ruleHits/);
    expect(() => renderText(forged)).toThrow(/ruleHits/);
    expect(() => renderHtml(forged)).toThrow(/ruleHits/);
    expect(() => renderGithub(forged, 'spec.json')).toThrow(/ruleHits/);
    expect(() => auditExitCode(forged)).toThrow(/ruleHits/);
  });

  it('rejects reports that list the same surfaceId more than once (KAN-475)', () => {
    const forged = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    forged.surfaces.push(JSON.parse(JSON.stringify(forged.surfaces[0]!)));
    forged.surfaceCount = forged.surfaces.length;
    forged.liveSurfaceCount = forged.surfaces.filter((surface) => !surface.deleted).length;
    forged.blockedSurfaceCount = forged.surfaces.filter((surface) => surface.blocked).length;
    forged.totalComponents = forged.surfaces.reduce((sum, surface) => sum + surface.componentCount, 0);
    forged.totalNodes = forged.surfaces.reduce((sum, surface) => sum + surface.nodeCount, 0);
    expect(() => renderJson(forged)).toThrow(/duplicate surfaceId/);
    expect(() => renderText(forged)).toThrow(/duplicate surfaceId/);
    expect(() => renderHtml(forged)).toThrow(/duplicate surfaceId/);
    expect(() => renderGithub(forged, 'spec.json')).toThrow(/duplicate surfaceId/);
    expect(() => auditExitCode(forged)).toThrow(/duplicate surfaceId/);
  });

  it('rejects a surface whose surfaceId is empty (KAN-480)', () => {
    const forged = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    forged.surfaces[0]!.surfaceId = '';
    expect(() => renderJson(forged)).toThrow(/surfaceId must be a non-empty string/);
    expect(() => renderText(forged)).toThrow(/surfaceId must be a non-empty string/);
    expect(() => renderHtml(forged)).toThrow(/surfaceId must be a non-empty string/);
    expect(() => renderGithub(forged, 'spec.json')).toThrow(/surfaceId must be a non-empty string/);
    expect(() => auditExitCode(forged)).toThrow(/surfaceId must be a non-empty string/);
  });

  it('rejects whitespace-only surfaceIds while preserving control-bearing hostile ids (KAN-562)', () => {
    for (const blank of ['   ', '\u00a0', '\u2003', '\u3000']) {
      const forged = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
      forged.surfaces[0]!.surfaceId = blank;
      expect(() => renderJson(forged)).toThrow(/surfaceId must be a non-empty string/);
      expect(() => renderText(forged)).toThrow(/surfaceId must be a non-empty string/);
      expect(() => renderHtml(forged)).toThrow(/surfaceId must be a non-empty string/);
      expect(() => renderGithub(forged, 'spec.json')).toThrow(/surfaceId must be a non-empty string/);
      expect(() => auditExitCode(forged)).toThrow(/surfaceId must be a non-empty string/);
    }
    const hostile = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
    hostile.surfaces[0]!.surfaceId = '\r';
    expect(() => renderJson(hostile)).not.toThrow();
    expect(JSON.parse(renderJson(hostile)).surfaces[0].surfaceId).toBe('\r');
  });

  it('rejects a passing surface whose ruleHits contain a stronger non-block action', () => {
    for (const action of ['transform', 'requireApproval'] as const) {
      const forged = JSON.parse(JSON.stringify(passingReport())) as AuditReport;
      forged.surfaces[0]!.ruleHits = [
        { ruleId: 'policy.review', severity: 'warn', action, count: 1, samples: [] },
      ];
      expect(() => renderJson(forged)).toThrow(/ruleHits/);
      expect(() => renderText(forged)).toThrow(/ruleHits/);
      expect(() => renderHtml(forged)).toThrow(/ruleHits/);
      expect(() => renderGithub(forged, 'spec.json')).toThrow(/ruleHits/);
      expect(() => auditExitCode(forged)).toThrow(/ruleHits/);
    }
  });

  it('rejects rule hits with zero count or more samples than count', () => {
    const base = passingReport();
    const mutateHits = (hits: AuditReport['surfaces'][number]['ruleHits']): AuditReport => {
      const copy = JSON.parse(JSON.stringify(base)) as AuditReport;
      copy.surfaces[0]!.ruleHits = hits;
      return copy;
    };
    const zeroCount = mutateHits([
      { ruleId: 'r', severity: 'warn', action: 'pass', count: 0, samples: [] },
    ]);
    expect(() => renderJson(zeroCount)).toThrow(/ruleHits/);
    expect(() => renderText(zeroCount)).toThrow(/ruleHits/);
    expect(() => renderHtml(zeroCount)).toThrow(/ruleHits/);
    expect(() => renderGithub(zeroCount, 'spec.json')).toThrow(/ruleHits/);
    const tooManySamples = mutateHits([
      {
        ruleId: 'r',
        severity: 'warn',
        action: 'pass',
        count: 1,
        samples: [
          { nodePath: '<root>', message: 'one' },
          { nodePath: '<root>', message: 'two' },
        ],
      },
    ]);
    expect(() => renderJson(tooManySamples)).toThrow(/ruleHits/);
  });

  it('rejects rule hits whose shadow flag and shadowAction disagree', () => {
    const base = passingReport();
    const withHit = (hit: Record<string, unknown>): AuditReport => {
      const copy = JSON.parse(JSON.stringify(base)) as AuditReport;
      copy.surfaces[0]!.ruleHits = [hit as unknown as AuditReport['surfaces'][number]['ruleHits'][number]];
      return copy;
    };
    const d = { ruleId: 'store', severity: 'warn', action: 'pass', count: 1, samples: [] };
    const badHits = [
      { ...d, shadow: true },
      { ...d, shadowAction: 'block' },
      { ...d, shadow: false, shadowAction: 'block' },
      { ...d, shadow: false },
    ];
    for (const hit of badHits) {
      expect(() => renderJson(withHit(hit)), JSON.stringify(hit)).toThrow(/shadow/);
      expect(() => renderText(withHit(hit)), JSON.stringify(hit)).toThrow(/shadow/);
      expect(() => renderHtml(withHit(hit)), JSON.stringify(hit)).toThrow(/shadow/);
      expect(() => renderGithub(withHit(hit), 'spec.json'), JSON.stringify(hit)).toThrow(/shadow/);
    }
  });

  it('rejects listed optional report fields whose descriptor vanishes', () => {
    const base = passingReport();
    const target = {
      ...base,
      policy: base.policy ?? { policyHash: 'a'.repeat(64), ruleCount: 1 },
    };
    const vanishingPolicy = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'policy' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() => renderJson(vanishingPolicy as unknown as AuditReport)).toThrow(
      /audit report\.policy must be an own data property/,
    );
  });

  it('rejects adapter issue groups with zero count or more samples than count', () => {
    const base = passingReport();
    const zeroCount = {
      ...base,
      adapterIssueCount: 0,
      adapterIssues: [{ code: 'invalid-message-payload', count: 0, samples: [] }],
    } as AuditReport;
    expect(() => renderJson(zeroCount)).toThrow(/adapterIssues/);
    expect(() => renderText(zeroCount)).toThrow(/adapterIssues/);
    expect(() => renderHtml(zeroCount)).toThrow(/adapterIssues/);
    expect(() => renderGithub(zeroCount, 'spec.json')).toThrow(/adapterIssues/);
    const tooManySamples = {
      ...base,
      adapterIssueCount: 1,
      adapterIssues: [
        { code: 'invalid-message-payload', count: 1, samples: ['one', 'two'] },
      ],
    } as AuditReport;
    expect(() => renderJson(tooManySamples)).toThrow(/adapterIssues/);
  });

  it('rejects surface maxDepth values that cannot match nodeCount', () => {
    const base = passingReport();
    expect(base.surfaces[0]!.nodeCount).toBeGreaterThan(0);
    const clone = (): AuditReport => JSON.parse(JSON.stringify(base)) as AuditReport;
    const zeroDepth = clone();
    zeroDepth.surfaces[0]!.maxDepth = 0;
    expect(() => renderJson(zeroDepth)).toThrow(/maxDepth/);
    expect(() => renderText(zeroDepth)).toThrow(/maxDepth/);
    expect(() => renderHtml(zeroDepth)).toThrow(/maxDepth/);
    expect(() => renderGithub(zeroDepth, 'spec.json')).toThrow(/maxDepth/);
    const tooDeep = clone();
    tooDeep.surfaces[0]!.maxDepth = base.surfaces[0]!.nodeCount + 1;
    expect(() => renderJson(tooDeep)).toThrow(/maxDepth/);
    const emptyWithDepth = clone();
    const target = emptyWithDepth.surfaces[0]!;
    target.nodeCount = 0;
    target.a11y = {
      nodes: 0,
      withAccessibility: 0,
      withLabel: 0,
      withDescription: 0,
      withLive: 0,
      withHidden: 0,
    };
    target.maxDepth = 1;
    target.ruleHits = [];
    emptyWithDepth.totalNodes = 0;
    expect(() => renderJson(emptyWithDepth)).toThrow(/maxDepth/);
  });
});

describe('audit report key validation', () => {
  it('rejects non-plain report and nested records instead of dropping inherited fields', () => {
    const base = audit(official('basic-v1', '06_music-player.json'), {
      policy: () => ({ entries: [], fixRequests: [] }),
      policyMeta: { policyHash: 'a'.repeat(64), ruleCount: 1 },
    });
    expect(base.policy).toEqual({ policyHash: 'a'.repeat(64), ruleCount: 1 });
    const { policy, ...own } = base;
    const inheritedReport = Object.assign(Object.create({ policy }), own) as AuditReport;
    for (const render of [
      () => renderJson(inheritedReport),
      () => renderText(inheritedReport),
      () => renderHtml(inheritedReport),
      () => renderGithub(inheritedReport, 'spec.json'),
      () => auditExitCode(inheritedReport),
    ]) {
      expect(render).toThrow(/audit report must be a plain object/);
    }
    expect(() =>
      renderJson({
        ...base,
        policy: Object.assign(Object.create({}), base.policy) as AuditReport['policy'],
      }),
    ).toThrow(/audit report\.policy must be a plain object/);
    const nonPlainSurface = Object.assign(Object.create({}), base.surfaces[0]) as AuditReport['surfaces'][number];
    expect(() =>
      renderJson({ ...base, surfaces: [nonPlainSurface] } as AuditReport),
    ).toThrow(/audit report\.surfaces\[0\] must be a plain object/);
    const throwingProto = new Proxy(base, {
      getPrototypeOf() {
        throw new Error('boom');
      },
    });
    expect(() => renderJson(throwingProto)).toThrow(RangeError);
    expect(() => renderJson(throwingProto)).toThrow(/audit report must be an object/);
    const nullProto = Object.assign(Object.create(null), base) as AuditReport;
    expect(JSON.parse(renderJson(nullProto))).toEqual(base);
  });

  it('rejects unknown keys and array records in reports instead of silently dropping them', () => {
    const base = passingReport();
    const surface = base.surfaces[0]!;
    expect(() => renderJson({ ...base, extra: true } as unknown as AuditReport)).toThrow(
      /unknown key "extra"/,
    );
    expect(() =>
      renderJson({ ...base, surfaces: [{ ...surface, extra: true }] } as unknown as AuditReport),
    ).toThrow(/unknown key "extra"/);
    const ruleHit = { ruleId: 'r', severity: 'warn', action: 'pass', count: 1, samples: [] };
    expect(() =>
      renderJson({
        ...base,
        surfaces: [{ ...surface, ruleHits: [{ ...ruleHit, extra: true }] }],
      } as unknown as AuditReport),
    ).toThrow(/unknown key "extra"/);
    expect(() =>
      renderJson({
        ...base,
        surfaces: [{ ...surface, a11y: { ...surface.a11y, extra: true } }],
      } as unknown as AuditReport),
    ).toThrow(/unknown key "extra"/);
    expect(() =>
      renderJson({ ...base, policy: { policyHash: 'x', ruleCount: 1, extra: true } } as unknown as AuditReport),
    ).toThrow(/unknown key "extra"/);
    expect(() =>
      renderJson({
        ...base,
        adapterIssueCount: 1,
        adapterIssues: [{ code: 'parse-error', count: 1, samples: ['x'], extra: true }],
      } as unknown as AuditReport),
    ).toThrow(/unknown key "extra"/);
    const arraySurface = Object.assign([], surface);
    expect(() =>
      renderJson({ ...base, surfaces: [arraySurface] } as unknown as AuditReport),
    ).toThrow(/must be an object/);
    const arraySample = Object.assign([], { nodePath: '<root>', message: 'm' });
    expect(() =>
      renderJson({
        ...base,
        surfaces: [{ ...surface, ruleHits: [{ ...ruleHit, samples: [arraySample] }] }],
      } as unknown as AuditReport),
    ).toThrow(/must be an object/);
  });

  it('rejects non-enumerable unknown report and surface keys', () => {
    const base = passingReport();
    const hiddenReport = { ...base } as unknown as Record<string, unknown>;
    Object.defineProperty(hiddenReport, 'extra', { value: true, enumerable: false });
    expect(() => renderJson(hiddenReport as unknown as AuditReport)).toThrow(/unknown key "extra"/);
    const surface = base.surfaces[0]!;
    const hiddenSurface = { ...surface } as unknown as Record<string, unknown>;
    Object.defineProperty(hiddenSurface, 'extra', { value: true, enumerable: false });
    expect(() =>
      renderJson({ ...base, surfaces: [hiddenSurface] } as unknown as AuditReport),
    ).toThrow(/unknown key "extra"/);
  });

  it('rejects symbol own keys on report and nested records', () => {
    const base = passingReport();
    const symbolicReport = { ...base } as Record<PropertyKey, unknown>;
    symbolicReport[Symbol('extra')] = true;
    expect(() => renderJson(symbolicReport as unknown as AuditReport)).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );
    const surface = base.surfaces[0]!;
    const symbolicSurface = { ...surface } as Record<PropertyKey, unknown>;
    symbolicSurface[Symbol('extra')] = true;
    expect(() =>
      renderJson({ ...base, surfaces: [symbolicSurface] } as unknown as AuditReport),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
    const symbolicPolicy = { ...base.policy } as Record<PropertyKey, unknown>;
    symbolicPolicy[Symbol('extra')] = true;
    expect(() =>
      renderJson({ ...base, policy: symbolicPolicy } as unknown as AuditReport),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('rejects report arrays carrying extra named or symbol properties', () => {
    const base = passingReport();
    for (const enumerable of [true, false]) {
      const surfaces = [...base.surfaces];
      Object.defineProperty(surfaces, 'extra', { value: true, enumerable, configurable: true });
      expect(() => renderJson({ ...base, surfaces } as unknown as AuditReport)).toThrow(
        /must not carry extra properties/,
      );
    }
    const symbolSurfaces = [...base.surfaces];
    (symbolSurfaces as unknown as Record<symbol, boolean>)[Symbol('extra')] = true;
    expect(() => renderJson({ ...base, surfaces: symbolSurfaces } as unknown as AuditReport)).toThrow(
      /must not carry extra properties/,
    );
    const broken = parseErrorReport();
    const group = broken.adapterIssues[0]!;
    const samples = [...group.samples];
    (samples as unknown as Record<symbol, boolean>)[Symbol('extra')] = true;
    expect(() =>
      renderJson({
        ...broken,
        adapterIssues: [{ ...group, samples }],
      } as unknown as AuditReport),
    ).toThrow(/must not carry extra properties/);
  });

  it('rejects sparse report arrays before scanning index descriptors', () => {
    const base = passingReport();
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: base.surfaces[0] };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() =>
      renderJson({ ...base, surfaceCount: length, liveSurfaceCount: length, surfaces: forged } as unknown as AuditReport),
    ).toThrow(/audit report\.surfaces must not be sparse/);
    expect(reads).toBe(0);
  });
});

describe('KAN-493 report surface IR/node/component invariants', () => {
  it('rejects irHash on a zero-node surface', () => {
    const r = passingReport();
    const s = r.surfaces[0]!;
    const oldNodes = s.nodeCount;
    s.nodeCount = 0;
    s.maxDepth = 0;
    s.a11y.nodes = 0;
    s.a11y.withAccessibility = 0;
    s.a11y.withLabel = 0;
    s.a11y.withDescription = 0;
    s.a11y.withLive = 0;
    s.a11y.withHidden = 0;
    r.totalNodes -= oldNodes;
    expect(() => renderJson(r)).toThrow(/irHash requires nodeCount/);
  });
  it('rejects positive nodeCount with zero components', () => {
    const r = passingReport();
    const s = r.surfaces[0]!;
    const oldComponents = s.componentCount;
    s.componentCount = 0;
    r.totalComponents -= oldComponents;
    expect(() => renderJson(r)).toThrow(/componentCount must be at least 1/);
  });
});

describe('KAN-494 report adapter issue code uniqueness', () => {
  it('rejects duplicate adapter issue groups for the same code', () => {
    const r = passingReport();
    r.adapterIssueCount = 2;
    r.adapterIssues = [
      { code: 'invalid-message-payload', count: 1, samples: [] },
      { code: 'invalid-message-payload', count: 1, samples: [] },
    ];
    expect(() => renderJson(r)).toThrow(/duplicate code/);
  });
});

describe('KAN-497 report ruleHits ruleId uniqueness', () => {
  it('rejects duplicate ruleHits for the same ruleId', () => {
    const r = passingReport();
    const hit = { ruleId: 'dup', severity: 'warn' as const, action: 'pass' as const, count: 1, samples: [] };
    r.surfaces[0]!.ruleHits = [hit, { ...hit }];
    expect(() => renderJson(r)).toThrow(/duplicate ruleId/);
  });
});

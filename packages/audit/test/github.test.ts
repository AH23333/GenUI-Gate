import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { audit } from '../src/analyze';
import { renderGithub } from '../src/github';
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
  return audit(
    JSON.stringify([
      {
        version: '1.0',
        createSurface: { surfaceId: 'broken', components: [{ id: 'not-root', component: 'Text' }] },
      },
    ]),
  );
}

function parseErrorReport(): AuditReport {
  return audit('garbage');
}

/** Synthetic report with enforce (blocking) + shadow hits and hostile strings. */
function hostileReport(): AuditReport {
  return {
    inputSha256: 'a'.repeat(64),
    inputBytes: 42,
    surfaceCount: 1,
    liveSurfaceCount: 1,
    blockedSurfaceCount: 1,
    totalComponents: 1,
    totalNodes: 2,
    parseError: false,
    adapterIssueCount: 2,
    adapterIssues: [
      { code: 'parse-error', count: 2, samples: ['weird % thing', 'second'] },
    ],
    surfaces: [
      {
        surfaceId: 'hostile "surface"',
        deleted: false,
        componentCount: 1,
        irHash: 'b'.repeat(64),
        nodeCount: 2,
        maxDepth: 2,
        verdict: 'block',
        blocked: true,
        ruleHits: [
          {
            ruleId: 'limits.tree-depth',
            severity: 'critical',
            action: 'block',
            count: 1,
            samples: [{ nodePath: '<root>/n1', message: 'exceeds limit of 32' }],
          },
          {
            ruleId: 'sec-prompt-injection-text',
            severity: 'error',
            action: 'pass',
            count: 2,
            shadow: true,
            shadowAction: 'block',
            samples: [{ nodePath: '<root>/slots.child[0]', message: 'carries agent-directive wording' }],
          },
        ],
        a11y: {
          nodes: 2,
          withAccessibility: 0,
          withLabel: 0,
          withDescription: 0,
          withLive: 0,
          withHidden: 0,
        },
      },
    ],
  };
}

describe('renderGithub', () => {
  it('emits only a summary line for a passing report', () => {
    const out = renderGithub(passingReport(), 'spec.json');
    expect(out).toBe('GenUI Gate: PASS\n');
    expect(out).not.toContain('::');
  });

  it('emits error annotations for the block reason and each blocked surface', () => {
    const out = renderGithub(blockedReport(), 'spec.json');
    expect(out).toContain('::error file=spec.json,title=GenUI%20Gate::BLOCK — 1 surface(s) blocked');
    expect(out).toContain('surface "broken" BLOCKED');
    expect(out).toContain('GenUI Gate: BLOCK (1 surface(s) blocked)');
    expect(out.endsWith('\n')).toBe(true);
  });

  it('emits parse errors as BLOCK reason and adapter issues as warnings', () => {
    const out = renderGithub(parseErrorReport(), 'spec.json');
    expect(out).toContain('BLOCK — parse errors present; no surfaces');
    expect(out).toContain('::warning file=spec.json,title=GenUI%20Gate::adapter issue parse-error x');
    expect(out).toContain('GenUI Gate: BLOCK (parse errors present; no surfaces)');
  });

  it('grades enforce blocking hits as errors and shadow hits as warnings', () => {
    const out = renderGithub(hostileReport(), 'spec.json');
    const lines = out.split('\n');
    const depthLine = lines.find((l) => l.includes('limits.tree-depth'));
    expect(depthLine).toBeDefined();
    expect(depthLine!.startsWith('::error')).toBe(true);
    const shadowLine = lines.find((l) => l.includes('sec-prompt-injection-text'));
    expect(shadowLine).toBeDefined();
    expect(shadowLine!.startsWith('::warning')).toBe(true);
    expect(shadowLine).toContain('[shadow]');
    expect(shadowLine).toContain('x2');
  });

  it('escapes percent signs in message data and separators in the file property', () => {
    const out = renderGithub(hostileReport(), 'we:ird,file.json');
    expect(out).toContain('we%3Aird%2Cfile.json');
    const issueLine = out.split('\n').find((l) => l.includes('adapter issue'));
    expect(issueLine).toBeDefined();
    expect(issueLine).toContain('weird %25 thing');
    expect(issueLine).not.toContain('weird % thing');
  });

  it('keeps hostile content in message data without command breakage', () => {
    const out = renderGithub(hostileReport(), 'spec.json');
    expect(out).toContain('surface "hostile "surface"" BLOCKED');
    expect(out).toContain('<root>/n1');
    expect(out).toContain('exceeds limit of 32');
  });

  it('is deterministic', () => {
    for (const report of [passingReport(), blockedReport(), parseErrorReport(), hostileReport()]) {
      expect(renderGithub(report, 'spec.json')).toBe(renderGithub(report, 'spec.json'));
    }
  });

  it('strips control characters from input-derived strings', () => {
    const out = renderGithub(hostileReport(), 'spec.json');
    expect(out).not.toContain('\u0000');
    expect(out).not.toContain('\u001b');
  });

  it('strips C1 control characters from input-derived strings', () => {
    const report = hostileReport();
    report.surfaces[0]!.surfaceId = 'surf\u009b2J\u009d0;pwned\u009c';
    const out = renderGithub(report, 'spec.json');
    expect(out).not.toMatch(/[\u0080-\u009f]/u);
    expect(out).toContain('surf2J0;pwned');
  });

  it('strips control characters from the file property as well (PIT-008 parity)', () => {
    const out = renderGithub(blockedReport(), 'evil\u001b[31m\u0000\u0007:name,file.json');
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('\u0000');
    expect(out).not.toContain('\u0007');
    expect(out).toContain('file=evil[31m%3Aname%2Cfile.json');
  });
});

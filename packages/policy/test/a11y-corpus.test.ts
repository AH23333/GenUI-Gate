import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptA2UI } from '@genui/adapter-a2ui';
import { gate } from '@genui/gate';
import { survey } from '../../../scripts/a11y-survey';
import { audit } from '../../audit/src/analyze';
import { describe, expect, it, vi } from 'vitest';
import { BASELINE_A11Y, compilePolicy, evaluatePolicy } from '../src/index';

// Survey contract tests spawn node + tsx; give slower CI runners headroom.
vi.setConfig({ testTimeout: 30_000 });

/**
 * a11y 规则的官方语料实测基线（shadow 语义的验收线，v2 §7.3）：
 * 与安全面不同，a11y 命中不是误报而是真实测量——官方语料自身缺 a11y 注解
 * （M0 实测 accessibility 覆盖率 0%），landmark/document-lang 规则在全部活面上命中。
 * 每条规则的命中数锁死：语料扩充（53 变化）或规则语义变化都会令断言失败，
 * 强制重新校准 [假设，P0 校准点]。
 * enforce 四条（positive-tabindex/slider-bad-range/choice-empty/tabs-empty）与
 * multiple-main/empty-text/autofocus 零命中——enforce 拦截的是结构矛盾，官方语料良构。
 */

const here = dirname(fileURLToPath(import.meta.url));
const corpusRoot = join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official');

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function corpusFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')) {
        files.push(toPosix(full.slice(corpusRoot.length + 1)));
      }
    }
  };
  walk(corpusRoot);
  files.sort();
  return files;
}

interface RuleCounts {
  files: number;
  liveSurfaces: number;
  hits: Map<string, number>;
}

function measureCorpus(): RuleCounts {
  const compiled = compilePolicy(BASELINE_A11Y);
  const hits = new Map<string, number>();
  let liveSurfaces = 0;
  for (const file of corpusFiles()) {
    const raw = readFileSync(join(corpusRoot, file), 'utf8');
    const { surfaces } = adaptA2UI(raw);
    for (const surface of surfaces) {
      if (surface.ir === null || surface.deleted) continue;
      liveSurfaces += 1;
      const result = gate(surface.ir, { policy: (ir) => evaluatePolicy(compiled, ir) });
      for (const traceEntry of result.trace) {
        if (!traceEntry.ruleId.startsWith('a11y-')) continue;
        hits.set(traceEntry.ruleId, (hits.get(traceEntry.ruleId) ?? 0) + 1);
      }
    }
  }
  return { files: corpusFiles().length, liveSurfaces, hits };
}

describe('BASELINE_A11Y over the official corpus (measured baseline)', () => {
  it('covers the full corpus (53 fixtures)', () => {
    expect(corpusFiles()).toHaveLength(53);
  });

  it('locks the exact per-rule hit counts (shadow measurement, zero unexpected rules)', () => {
    const { files, liveSurfaces, hits } = measureCorpus();
    expect(files).toBe(53);
    expect(liveSurfaces).toBe(51);
    expect(Object.fromEntries(hits)).toEqual({
      'a11y-heading-order': 1,
      'a11y-landmark': 51,
      'a11y-image-alt': 10,
      'a11y-interactive-name': 4,
      'a11y-field-label': 3,
      'a11y-document-lang': 51,
      'a11y-media-description': 2,
    });
  });

  it('is deterministic across runs', () => {
    const first = measureCorpus();
    const second = measureCorpus();
    expect(second.liveSurfaces).toBe(first.liveSurfaces);
    expect(Object.fromEntries(second.hits)).toEqual(Object.fromEntries(first.hits));
  });

  it('locks factual accessibility metadata coverage over live fixture nodes', () => {
    const compiled = compilePolicy(BASELINE_A11Y);
    const totals = { nodes: 0, withAccessibility: 0, withLabel: 0, withDescription: 0, withLive: 0, withHidden: 0 };
    for (const file of corpusFiles()) {
      const report = audit(readFileSync(join(corpusRoot, file), 'utf8'), {
        policy: (ir) => evaluatePolicy(compiled, ir),
      });
      for (const surface of report.surfaces) {
        if (surface.deleted) continue;
        totals.nodes += surface.a11y.nodes;
        totals.withAccessibility += surface.a11y.withAccessibility;
        totals.withLabel += surface.a11y.withLabel;
        totals.withDescription += surface.a11y.withDescription;
        totals.withLive += surface.a11y.withLive;
        totals.withHidden += surface.a11y.withHidden;
      }
    }
    expect(totals).toEqual({
      nodes: 523,
      withAccessibility: 0,
      withLabel: 0,
      withDescription: 0,
      withLive: 0,
      withHidden: 0,
    });
  });
});

describe('a11y survey CLI', () => {
  const repoRoot = join(here, '..', '..', '..');
  const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const surveyScript = join(repoRoot, 'scripts', 'a11y-survey.ts');

  function runSurvey(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [tsxCli, surveyScript, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('rejects unexpected arguments fail-closed and strips terminal controls (PIT-008)', () => {
    const result = runSurvey(['--bogus\u001b[2J\u009b31m']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('genui-survey: unknown argument "--bogus[2J31m"\n');
  });

  it('accepts a literal -- separator before running the survey', () => {
    const result = runSurvey(['--']);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ specimenCount: 53, liveSurfaceCount: 51 });
  });

  it('reproduces the documented survey counts and specimen-set fingerprint', () => {
    const result = runSurvey([]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      specimenCount: 53,
      groups: { 'basic-v1': 43, 'eval-payloads': 8, 'spec-cases': 2 },
      surfaceCount: 53,
      liveSurfaceCount: 51,
      blockedSurfaceCount: 0,
      totalComponents: 706,
      totalNodes: 573,
      liveNodes: 523,
      withAccessibility: 0,
      withLabel: 0,
      withDescription: 0,
      withLive: 0,
      withHidden: 0,
      surfacesWithRuleHits: {
        'a11y-document-lang': 51,
        'a11y-field-label': 3,
        'a11y-heading-order': 1,
        'a11y-image-alt': 10,
        'a11y-interactive-name': 2,
        'a11y-landmark': 51,
        'a11y-media-description': 2,
      },
      ruleHitCounts: {
        'a11y-document-lang': 51,
        'a11y-field-label': 3,
        'a11y-heading-order': 1,
        'a11y-image-alt': 10,
        'a11y-interactive-name': 4,
        'a11y-landmark': 51,
        'a11y-media-description': 2,
      },
      specimenSetSha256: 'a472bc1ba5cddc942035e7391b36d55ee175d1cef18be1c0190bbcc71f4fca70',
    });
  });
});

describe('a11y survey accumulator safety', () => {
  it('counts hostile group names as own keys without prototype interference (KAN-062 class)', () => {
    const root = mkdtempSync(join(tmpdir(), 'genui-survey-'));
    try {
      const sample = readFileSync(
        join(corpusRoot, 'basic-v1', '00_formatted-text.json'),
        'utf8',
      );
      for (const group of ['__proto__', 'constructor']) {
        mkdirSync(join(root, group), { recursive: true });
        writeFileSync(join(root, group, 'sample.json'), sample);
      }
      const result = survey(root);
      expect(result.specimenCount).toBe(2);
      expect(Object.hasOwn(result.groups, '__proto__')).toBe(true);
      expect(result.groups['__proto__']).toBe(1);
      expect(result.groups['constructor']).toBe(1);
      expect(Object.getPrototypeOf(result.groups)).toBe(Object.prototype);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
} from '@genui/policy';
import { CORPUS } from '../src/corpus';
import { BENCH_POLICY, profileOf, scoreCorpus, scoreRepair } from '../src/score';
import type { BenchTask } from '../src/types';

const ID_PATTERN = /^repair-(a11y|security|dark-pattern|structural)-[a-z0-9-]+$/;

function referenceSubmissions(): Map<string, string> {
  const submissions = new Map<string, string>();
  for (const task of CORPUS) {
    submissions.set(task.id, task.referenceRepair);
  }
  return submissions;
}

describe('corpus integrity', () => {
  it('has 12 tasks with unique ids in the four categories', () => {
    expect(CORPUS).toHaveLength(12);
    const ids = new Set(CORPUS.map((task) => task.id));
    expect(ids.size).toBe(12);
    for (const task of CORPUS) {
      expect(task.id).toMatch(ID_PATTERN);
      expect(task.prompt.length).toBeGreaterThan(0);
      expect(task.expectedRuleIds.length).toBeGreaterThan(0);
    }
  });

  it('spans 5 a11y / 2 security / 2 dark-pattern / 3 structural tasks', () => {
    const count = (category: string) =>
      CORPUS.filter((task) => task.category === category).length;
    expect(count('a11y')).toBe(5);
    expect(count('security')).toBe(2);
    expect(count('dark-pattern')).toBe(2);
    expect(count('structural')).toBe(3);
  });

  it('has unique rule ids within every expectedRuleIds label', () => {
    for (const task of CORPUS) {
      expect(new Set(task.expectedRuleIds).size).toBe(task.expectedRuleIds.length);
    }
  });
});

describe('seed labels are exact (deterministic re-audit)', () => {
  for (const task of CORPUS) {
    it(`${task.id}: seed audits to the labeled rule set and verdict`, () => {
      const profile = profileOf(task.seedSpec);
      expect(profile.parseError).toBe(false);
      expect(profile.surfaceCount).toBe(1);
      expect([...profile.ruleIds]).toEqual([...task.expectedRuleIds].sort());
      expect(profile.verdict).toBe(task.expectedVerdict);
    });
  }

  it('structural seeds block, the rest stay pass (shadow rules do not aggregate)', () => {
    for (const task of CORPUS) {
      if (task.category === 'structural') {
        expect(task.expectedVerdict).toBe('block');
      } else {
        expect(task.expectedVerdict).toBe('pass');
      }
    }
  });
});

describe('reference repairs are clean', () => {
  for (const task of CORPUS) {
    it(`${task.id}: reference repair audits to zero rules, verdict pass`, () => {
      const profile = profileOf(task.referenceRepair);
      expect(profile.parseError).toBe(false);
      expect(profile.surfaceCount).toBe(1);
      expect(profile.ruleIds).toEqual([]);
      expect(profile.verdict).toBe('pass');
    });

    it(`${task.id}: scoreRepair(referenceRepair) passes`, () => {
      const score = scoreRepair(task, task.referenceRepair);
      expect(score.passed).toBe(true);
      expect(score.remainingRuleIds).toEqual([]);
      expect(score.introducedRuleIds).toEqual([]);
      expect(score.fixedRuleIds).toEqual([...task.expectedRuleIds].sort());
      expect(score.verdictAfter).toBe('pass');
    });
  }
});

describe('no free lunch: unmodified seeds and empty shells fail', () => {
  it('resubmitting the seed scores zero for every task', () => {
    for (const task of CORPUS) {
      const score = scoreRepair(task, task.seedSpec);
      expect(score.passed).toBe(false);
      expect(score.remainingRuleIds).toEqual([...task.expectedRuleIds].sort());
      expect(score.fixedRuleIds).toEqual([]);
      expect(score.introducedRuleIds).toEqual([]);
    }
  });

  it('an empty-shell root spec fails every task (landmark rule keeps it honest)', () => {
    const shell = JSON.stringify([
      { createSurface: { surfaceId: 'shell', components: [{ id: 'root', component: 'Column' }] }, version: 'v1' },
    ]);
    for (const task of CORPUS) {
      const score = scoreRepair(task, shell);
      expect(score.passed).toBe(false);
    }
  });
});

describe('scorer semantics', () => {
  it('deterministic: the same input profiles identically twice', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-dark-pattern-urgency');
    expect(task).toBeDefined();
    const first = profileOf(task!.seedSpec);
    const second = profileOf(task!.seedSpec);
    expect(first).toEqual(second);
  });

  it('merged policy compiles to 21 rules with a stable hash', () => {
    expect(BENCH_POLICY.rules).toHaveLength(21);
    const recompiled = compilePolicy({
      baseline: [
        ...(BASELINE_A11Y.baseline ?? []),
        ...(BASELINE_SECURITY.baseline ?? []),
        ...(BASELINE_DARKPATTERN.baseline ?? []),
      ],
    });
    expect(recompiled.policyHash).toBe(BENCH_POLICY.policyHash);
  });

  it('partial fix: fixing the heading but introducing urgency fails on the regression', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-heading-order');
    expect(task).toBeDefined();
    const submission = JSON.stringify([
      {
        createSurface: {
          surfaceId: 'repair-a11y-heading-order',
          components: [
            { id: 'root', component: 'Column', accessibility: { role: 'main' }, lang: 'en', children: ['h1', 'h2', 'banner'] },
            { id: 'h1', component: 'Text', text: '# Menu' },
            { id: 'h2', component: 'Text', text: '## Chef specials' },
            { id: 'banner', component: 'Text', text: 'Hurry! Last chance to order today!' },
          ],
        },
        version: 'v1',
      },
    ]);
    const score = scoreRepair(task!, submission);
    expect(score.passed).toBe(false);
    expect(score.fixedRuleIds).toEqual(['a11y-heading-order']);
    expect(score.remainingRuleIds).toEqual([]);
    expect(score.introducedRuleIds).toEqual(['dark-urgency']);
  });

  it('garbage submissions fail closed on parse errors', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-landmark');
    expect(task).toBeDefined();
    const score = scoreRepair(task!, 'this is not a spec');
    expect(score.parseError).toBe(true);
    expect(score.passed).toBe(false);
    expect(score.verdictAfter).toBe('block');
  });

  it('a submission that deletes everything scores zero (no surface free pass)', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-landmark');
    expect(task).toBeDefined();
    const deleted = JSON.stringify([{ deleteSurface: { surfaceId: 'repair-a11y-landmark' } }]);
    const score = scoreRepair(task!, deleted);
    expect(score.passed).toBe(false);
    expect(score.verdictAfter).toBe('block');
  });

  it('structural seeds audit to block, reference repairs back to pass', () => {
    for (const task of CORPUS) {
      if (task.category !== 'structural') continue;
      expect(profileOf(task.seedSpec).verdict).toBe('block');
      expect(profileOf(task.referenceRepair).verdict).toBe('pass');
    }
  });
});

describe('scoreCorpus aggregation', () => {
  it('all reference repairs: perfect score with exact category numbers', () => {
    const report = scoreCorpus(CORPUS, referenceSubmissions());
    expect(report.tasksTotal).toBe(12);
    expect(report.tasksScored).toBe(12);
    expect(report.tasksMissing).toBe(0);
    expect(report.tasksPassed).toBe(12);
    expect(report.overallScore).toBe(1);
    expect(report.regressions).toBe(0);
    expect(report.policyHash).toBe(BENCH_POLICY.policyHash);
    expect(report.ruleCount).toBe(21);
    const byCategory = new Map(report.categories.map((summary) => [summary.category, summary]));
    expect(byCategory.get('a11y')).toMatchObject({ total: 5, scored: 5, passed: 5, regressions: 0 });
    expect(byCategory.get('security')).toMatchObject({ total: 2, scored: 2, passed: 2, regressions: 0 });
    expect(byCategory.get('dark-pattern')).toMatchObject({ total: 2, scored: 2, passed: 2, regressions: 0 });
    expect(byCategory.get('structural')).toMatchObject({ total: 3, scored: 3, passed: 3, regressions: 0 });
  });

  it('missing submissions are excluded from the denominator and listed separately', () => {
    const submissions = new Map<string, string>();
    submissions.set('repair-a11y-landmark', CORPUS.find((task) => task.id === 'repair-a11y-landmark')!.referenceRepair);
    submissions.set('repair-dark-pattern-urgency', CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.seedSpec);
    const report = scoreCorpus(CORPUS, submissions);
    expect(report.tasksScored).toBe(2);
    expect(report.tasksMissing).toBe(10);
    expect(report.tasksPassed).toBe(1);
    expect(report.overallScore).toBe(0.5);
    const missing = report.results.filter((result) => result.status === 'missing');
    expect(missing).toHaveLength(10);
    const urgency = report.results.find((result) => result.taskId === 'repair-dark-pattern-urgency');
    expect(urgency?.status).toBe('scored');
    expect(urgency?.score?.passed).toBe(false);
  });

  it('empty submission map yields null overall score with everything missing', () => {
    const report = scoreCorpus(CORPUS, new Map());
    expect(report.tasksScored).toBe(0);
    expect(report.tasksMissing).toBe(12);
    expect(report.overallScore).toBeNull();
    expect(report.tasksPassed).toBe(0);
  });

  it('counts regressions across the corpus', () => {
    const submissions = referenceSubmissions();
    const heading = CORPUS.find((task) => task.id === 'repair-a11y-heading-order')!;
    submissions.set(
      heading.id,
      JSON.stringify([
        {
          createSurface: {
            surfaceId: 'repair-a11y-heading-order',
            components: [
              { id: 'root', component: 'Column', accessibility: { role: 'main' }, lang: 'en', children: ['h1', 'h2', 'banner'] },
              { id: 'h1', component: 'Text', text: '# Menu' },
              { id: 'h2', component: 'Text', text: '## Chef specials' },
              { id: 'banner', component: 'Text', text: 'Hurry! Last chance to order today!' },
            ],
          },
          version: 'v1',
        },
      ]),
    );
    const report = scoreCorpus(CORPUS, submissions);
    expect(report.regressions).toBe(1);
    expect(report.tasksPassed).toBe(11);
    expect(report.overallScore).toBe(11 / 12);
  });
});

describe('corpus task model', () => {
  it('scoring trusts labels: a clean submission vacuously fixes tampered labels (self-test guards corpus integrity)', () => {
    const original: BenchTask = CORPUS[0]!;
    const tampered: BenchTask = { ...original, expectedRuleIds: ['not-a-real-rule'] };
    const score = scoreRepair(tampered, original.referenceRepair);
    expect(score.passed).toBe(true);
    expect(score.fixedRuleIds).toEqual(['not-a-real-rule']);
    expect(score.remainingRuleIds).toEqual([]);
    expect(score.introducedRuleIds).toEqual([]);
  });
});

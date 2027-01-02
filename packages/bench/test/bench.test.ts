import { describe, expect, it } from 'vitest';
import {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
} from '@genui/policy';
import { CORPUS } from '../src/corpus';
import { BENCH_POLICY, profileOf, scoreCorpus, scoreRepair, scoreRepairSeries } from '../src/score';
import type { BenchTask } from '../src/types';

const ID_PATTERN = /^repair-(a11y|security|dark-pattern|structural)-[a-z0-9-]+$/;

function referenceSubmissions(): Map<string, readonly string[]> {
  const submissions = new Map<string, readonly string[]>();
  for (const task of CORPUS) {
    submissions.set(task.id, [task.referenceRepair]);
  }
  return submissions;
}

describe('corpus integrity', () => {
  it('has 21 tasks with unique ids in the four categories', () => {
    expect(CORPUS).toHaveLength(21);
    const ids = new Set(CORPUS.map((task) => task.id));
    expect(ids.size).toBe(21);
    for (const task of CORPUS) {
      expect(task.id).toMatch(ID_PATTERN);
      expect(task.prompt.length).toBeGreaterThan(0);
      expect(task.expectedRuleIds.length).toBeGreaterThan(0);
    }
  });

  it('spans 14 a11y / 2 security / 2 dark-pattern / 3 structural tasks', () => {
    const count = (category: string) =>
      CORPUS.filter((task) => task.category === category).length;
    expect(count('a11y')).toBe(14);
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

  it('shadow seeds stay pass; enforce and structural seeds block', () => {
    const blocking = new Set([
      'repair-structural-deep-chain',
      'repair-structural-text-budget',
      'repair-structural-list-budget',
      'repair-a11y-positive-tabindex',
      'repair-a11y-slider-range',
      'repair-a11y-choice-empty',
      'repair-a11y-tabs-empty',
    ]);
    for (const task of CORPUS) {
      expect(task.expectedVerdict).toBe(blocking.has(task.id) ? 'block' : 'pass');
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

  it('a surface created then deleted is an empty shell, not a free pass', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-landmark');
    expect(task).toBeDefined();
    const deletedShell = JSON.stringify([
      { createSurface: { surfaceId: 'repair-a11y-landmark' }, version: 'v1' },
      { deleteSurface: { surfaceId: 'repair-a11y-landmark' } },
    ]);
    const score = scoreRepair(task!, deletedShell);
    expect(score.passed).toBe(false);
    expect(score.verdictAfter).toBe('block');
  });

  it('KAN-503 deleted surfaces do not contribute rule hits or blocked verdicts', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-landmark');
    expect(task).toBeDefined();
    const reference = JSON.parse(task!.referenceRepair) as unknown[];
    const badDeleted = {
      createSurface: {
        surfaceId: 'dead-bad',
        components: [
          { id: 'root', component: 'Column', lang: 'en', children: ['t'] },
          { id: 't', component: 'Text', text: 'Account settings' },
        ],
      },
      version: 'v1',
    };
    const messages = [...reference, badDeleted, { deleteSurface: { surfaceId: 'dead-bad' } }];
    const profile = profileOf(JSON.stringify(messages));
    expect(profile.ruleIds).toEqual([]);
    expect(profile.verdict).toBe('pass');
    expect(scoreRepair(task!, JSON.stringify(messages)).passed).toBe(true);
  });

  it('KAN-503 a deleted deep-blocked surface cannot block surviving live surfaces', () => {
    const components: Record<string, unknown>[] = [
      { id: 'root', component: 'Column', accessibility: { role: 'main' }, lang: 'en', child: 'c1' },
    ];
    for (let i = 1; i <= 31; i++) components.push({ id: `c${i}`, component: 'Column', child: `c${i + 1}` });
    components.push({ id: 'c32', component: 'Text', text: 'deep' });
    const messages = [
      {
        createSurface: {
          surfaceId: 'live',
          components: [
            { id: 'root', component: 'Column', accessibility: { role: 'main' }, lang: 'en', children: ['t'] },
            { id: 't', component: 'Text', text: 'Hello' },
          ],
        },
        version: 'v1',
      },
      { createSurface: { surfaceId: 'dead-deep', components }, version: 'v1' },
      { deleteSurface: { surfaceId: 'dead-deep' } },
    ];
    const profile = profileOf(JSON.stringify(messages));
    expect(profile.surfaceCount).toBe(2);
    expect(profile.verdict).toBe('pass');
    expect(profile.ruleIds).toEqual([]);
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
    expect(report.tasksTotal).toBe(21);
    expect(report.tasksScored).toBe(21);
    expect(report.tasksMissing).toBe(0);
    expect(report.tasksPassed).toBe(21);
    expect(report.overallScore).toBe(1);
    expect(report.regressions).toBe(0);
    expect(report.policyHash).toBe(BENCH_POLICY.policyHash);
    expect(report.ruleCount).toBe(21);
    expect(report.tasksMultiRound).toBe(0);
    expect(report.firstRoundPassed).toBe(21);
    expect(report.medianRoundsToPass).toBe(1);
    const byCategory = new Map(report.categories.map((summary) => [summary.category, summary]));
    expect(byCategory.get('a11y')).toMatchObject({ total: 14, scored: 14, passed: 14, regressions: 0 });
    expect(byCategory.get('security')).toMatchObject({ total: 2, scored: 2, passed: 2, regressions: 0 });
    expect(byCategory.get('dark-pattern')).toMatchObject({ total: 2, scored: 2, passed: 2, regressions: 0 });
    expect(byCategory.get('structural')).toMatchObject({ total: 3, scored: 3, passed: 3, regressions: 0 });
  });

  it('missing submissions are excluded from the denominator and listed separately', () => {
    const submissions = new Map<string, readonly string[]>();
    submissions.set('repair-a11y-landmark', [CORPUS.find((task) => task.id === 'repair-a11y-landmark')!.referenceRepair]);
    submissions.set('repair-dark-pattern-urgency', [CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.seedSpec]);
    const report = scoreCorpus(CORPUS, submissions);
    expect(report.tasksScored).toBe(2);
    expect(report.tasksMissing).toBe(19);
    expect(report.tasksPassed).toBe(1);
    expect(report.overallScore).toBe(0.5);
    const missing = report.results.filter((result) => result.status === 'missing');
    expect(missing).toHaveLength(19);
    const urgency = report.results.find((result) => result.taskId === 'repair-dark-pattern-urgency');
    expect(urgency?.status).toBe('scored');
    expect(urgency?.score?.passed).toBe(false);
  });

  it('empty submission map yields null overall score with everything missing', () => {
    const report = scoreCorpus(CORPUS, new Map());
    expect(report.tasksScored).toBe(0);
    expect(report.tasksMissing).toBe(21);
    expect(report.overallScore).toBeNull();
    expect(report.tasksPassed).toBe(0);
    expect(report.medianRoundsToPass).toBeNull();
  });

  it('counts regressions across the corpus', () => {
    const submissions = referenceSubmissions();
    const heading = CORPUS.find((task) => task.id === 'repair-a11y-heading-order')!;
    submissions.set(
      heading.id,
      [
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
      ],
    );
    const report = scoreCorpus(CORPUS, submissions);
    expect(report.regressions).toBe(1);
    expect(report.tasksPassed).toBe(20);
    expect(report.overallScore).toBe(20 / 21);
  });
});

describe('multi-round repair scoring', () => {
  it('single-round series behaves exactly like scoreRepair', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-field-label')!;
    const series = scoreRepairSeries(task, [task.referenceRepair]);
    expect(series.rounds).toHaveLength(1);
    expect(series.firstRoundPassed).toBe(true);
    expect(series.eventuallyPassed).toBe(true);
    expect(series.roundsToPass).toBe(1);
    expect(series.finalScore?.passed).toBe(true);
    const direct = scoreRepair(task, task.referenceRepair);
    expect(series.finalScore).toEqual(direct);
  });

  it('uses the seed spec hit set as the first-round baseline, not task labels', () => {
    const original = CORPUS[0]!;
    const tampered: BenchTask = { ...original, expectedRuleIds: ['not-a-real-rule'] };
    const series = scoreRepairSeries(tampered, [original.referenceRepair]);
    expect(series.rounds).toHaveLength(1);
    const round = series.rounds[0]!;
    expect(round.fixedSincePrevious).toEqual([...profileOf(original.seedSpec).ruleIds].sort());
    expect(round.introducedSincePrevious).toEqual([]);
  });

  it('second-round fix records trajectory: round 1 fails, round 2 passes', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-empty-text')!;
    const round1 = task.seedSpec;
    const series = scoreRepairSeries(task, [round1, task.referenceRepair]);
    expect(series.rounds).toHaveLength(2);
    expect(series.firstRoundPassed).toBe(false);
    expect(series.eventuallyPassed).toBe(true);
    expect(series.roundsToPass).toBe(2);
    expect(series.finalScore?.passed).toBe(true);
    const first = series.rounds[0]!;
    expect(first.score.passed).toBe(false);
    expect(first.fixedSincePrevious).toEqual([]);
    expect(first.introducedSincePrevious).toEqual([]);
    const second = series.rounds[1]!;
    expect(second.score.passed).toBe(true);
    expect(second.fixedSincePrevious).toEqual(['a11y-empty-text']);
    expect(second.introducedSincePrevious).toEqual([]);
  });

  it('a fix that regresses later keeps the failing terminal state but records the pass', () => {
    const task = CORPUS.find((candidate) => candidate.id === 'repair-a11y-heading-order')!;
    const series = scoreRepairSeries(task, [task.referenceRepair, task.seedSpec]);
    expect(series.rounds).toHaveLength(2);
    expect(series.roundsToPass).toBe(1);
    expect(series.eventuallyPassed).toBe(true);
    expect(series.firstRoundPassed).toBe(true);
    expect(series.finalScore?.passed).toBe(false);
  });

  it('empty series never passes and has no final score', () => {
    const task = CORPUS[0]!;
    const series = scoreRepairSeries(task, []);
    expect(series.rounds).toHaveLength(0);
    expect(series.roundsToPass).toBeNull();
    expect(series.eventuallyPassed).toBe(false);
    expect(series.firstRoundPassed).toBe(false);
    expect(series.finalScore).toBeNull();
  });

  it('scoreCorpus aggregates multi-round metrics and only attaches series beyond one round', () => {
    const landmark = CORPUS.find((candidate) => candidate.id === 'repair-a11y-landmark')!;
    const urgency = CORPUS.find((candidate) => candidate.id === 'repair-dark-pattern-urgency')!;
    const submissions = new Map<string, readonly string[]>();
    submissions.set(landmark.id, [landmark.seedSpec, landmark.referenceRepair]);
    submissions.set(urgency.id, [urgency.referenceRepair]);
    const report = scoreCorpus(CORPUS, submissions);
    expect(report.tasksScored).toBe(2);
    expect(report.tasksMultiRound).toBe(1);
    expect(report.tasksPassed).toBe(2);
    expect(report.firstRoundPassed).toBe(1);
    expect(report.medianRoundsToPass).toBe(1.5);
    const landmarkResult = report.results.find((result) => result.taskId === landmark.id);
    expect(landmarkResult?.series?.rounds).toHaveLength(2);
    expect(landmarkResult?.series?.roundsToPass).toBe(2);
    const urgencyResult = report.results.find((result) => result.taskId === urgency.id);
    expect(urgencyResult?.series).toBeUndefined();
  });

  it('median rounds-to-pass spans both parity cases', () => {
    const landmark = CORPUS.find((candidate) => candidate.id === 'repair-a11y-landmark')!;
    const urgency = CORPUS.find((candidate) => candidate.id === 'repair-dark-pattern-urgency')!;
    const confirmshaming = CORPUS.find((candidate) => candidate.id === 'repair-dark-pattern-confirmshaming')!;
    const submissions = new Map<string, readonly string[]>();
    submissions.set(landmark.id, [landmark.seedSpec, landmark.referenceRepair]);
    submissions.set(urgency.id, [urgency.seedSpec, urgency.seedSpec, urgency.referenceRepair]);
    submissions.set(confirmshaming.id, [confirmshaming.referenceRepair]);
    const report = scoreCorpus(CORPUS, submissions);
    expect(report.tasksScored).toBe(3);
    expect(report.firstRoundPassed).toBe(1);
    expect(report.medianRoundsToPass).toBe(2);
  });
});

describe('corpus task model', () => {
  it('rejects unknown category and expectedVerdict labels instead of silently dropping tasks', () => {
    const original = CORPUS[0]!;
    const rounds = new Map([[original.id, [original.referenceRepair]]]);
    expect(() =>
      scoreCorpus([{ ...original, category: 'bogus' } as unknown as BenchTask], rounds),
    ).toThrow(RangeError);
    expect(() =>
      scoreCorpus([{ ...original, expectedVerdict: 'bogus' } as unknown as BenchTask], rounds),
    ).toThrow(RangeError);
  });

  it('rejects unknown bench task keys and array task records instead of silently dropping them', () => {
    const original = CORPUS[0]!;
    const rounds = new Map([[original.id, [original.referenceRepair]]]);
    expect(() =>
      scoreCorpus([{ ...original, expectedRuleId: original.expectedRuleIds } as unknown as BenchTask], rounds),
    ).toThrow(/unknown key "expectedRuleId"/);
    const arrayTask = Object.assign([], original) as unknown as BenchTask;
    expect(() => scoreCorpus([arrayTask], rounds)).toThrow(/bench task must be an object/);
  });

  it('scoreRepair and scoreRepairSeries reject unknown task keys consistently with scoreCorpus', () => {
    const original = CORPUS[0]!;
    const typo = { ...original, expectedRuleId: original.expectedRuleIds } as unknown as BenchTask;
    expect(() => scoreRepair(typo, original.referenceRepair)).toThrow(/unknown key "expectedRuleId"/);
    expect(() => scoreRepairSeries(typo, [original.referenceRepair])).toThrow(/unknown key "expectedRuleId"/);
    const arrayTask = Object.assign([], original) as unknown as BenchTask;
    expect(() => scoreRepair(arrayTask, original.referenceRepair)).toThrow(/bench task must be an object/);
    expect(() => scoreRepairSeries(arrayTask, [original.referenceRepair])).toThrow(/bench task must be an object/);
  });

  it('rejects non-enumerable unknown bench task keys', () => {
    const original = CORPUS[0]!;
    const rounds = new Map([[original.id, [original.referenceRepair]]]);
    const hiddenTask = { ...original } as unknown as Record<string, unknown>;
    Object.defineProperty(hiddenTask, 'expectedRuleId', {
      value: original.expectedRuleIds,
      enumerable: false,
    });
    expect(() => scoreCorpus([hiddenTask as unknown as BenchTask], rounds)).toThrow(
      /unknown key "expectedRuleId"/,
    );
    expect(() =>
      scoreRepair(hiddenTask as unknown as BenchTask, original.referenceRepair),
    ).toThrow(/unknown key "expectedRuleId"/);
  });

  it('rejects non-plain bench task records (KAN-534)', () => {
    const original = CORPUS[0]!;
    const rounds = new Map([[original.id, [original.referenceRepair]]]);
    const dateTask = Object.assign(new Date(), { ...original });
    const inheritedTask = Object.assign(Object.create({ marker: true }) as object, { ...original });
    for (const task of [dateTask, inheritedTask]) {
      expect(() => scoreRepair(task as unknown as BenchTask, original.referenceRepair)).toThrow(
        /bench task must be a plain object/,
      );
      expect(() => scoreRepairSeries(task as unknown as BenchTask, [original.referenceRepair])).toThrow(
        /bench task must be a plain object/,
      );
      expect(() => scoreCorpus([task as unknown as BenchTask], rounds)).toThrow(
        /bench task must be a plain object/,
      );
    }
  });

  it('scoreRepair and scoreRepairSeries reject duplicate expectedRuleIds', () => {
    const original = CORPUS[0]!;
    const ruleId = original.expectedRuleIds[0]!;
    const duplicated = { ...original, expectedRuleIds: [ruleId, ruleId] };
    expect(() => scoreRepair(duplicated, original.referenceRepair)).toThrow(/duplicate/);
    expect(() => scoreRepairSeries(duplicated, [original.referenceRepair])).toThrow(/duplicate/);
    const rounds = new Map([[original.id, [original.referenceRepair]]]);
    expect(() => scoreCorpus([duplicated], rounds)).toThrow(/duplicate/);
  });

  it('rejects scoring arrays carrying extra own named or symbol properties', () => {
    const original = CORPUS[0]!;
    const assertAllPathsReject = (decorate: (array: string[]) => void): void => {
      const expected = [...original.expectedRuleIds];
      decorate(expected);
      const task = { ...original, expectedRuleIds: expected } as BenchTask;
      expect(() => scoreRepair(task, original.referenceRepair)).toThrow(RangeError);
      expect(() => scoreRepairSeries(task, [original.referenceRepair])).toThrow(RangeError);
      expect(() => scoreCorpus([task], new Map())).toThrow(RangeError);

      const submissions = [original.referenceRepair];
      decorate(submissions);
      expect(() => scoreRepairSeries(original, submissions)).toThrow(RangeError);

      const tasks = [original];
      decorate(tasks as unknown as string[]);
      expect(() => scoreCorpus(tasks as unknown as BenchTask[], new Map())).toThrow(RangeError);

      const mapRounds = [original.referenceRepair];
      decorate(mapRounds);
      expect(() => scoreCorpus([original], new Map([[original.id, mapRounds]]))).toThrow(RangeError);
    };
    for (const enumerable of [true, false]) {
      assertAllPathsReject((array) => {
        Object.defineProperty(array, 'extra', { value: 'rule-x', enumerable, configurable: true });
      });
    }
    assertAllPathsReject((array) => {
      (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'rule-x';
    });
  });

  it('rejects sparse scoring arrays before scanning index descriptors', () => {
    const original = CORPUS[0]!;
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: prop === '0' ? 'rule-a' : 'rule-b' };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    const task = { ...original, expectedRuleIds: forged as unknown as string[] } as BenchTask;
    expect(() => scoreRepair(task, original.referenceRepair)).toThrow(/expectedRuleIds must not be sparse/);
    expect(() => scoreRepairSeries(task, [original.referenceRepair])).toThrow(/expectedRuleIds must not be sparse/);
    expect(reads).toBe(0);
  });

  it('rejects benchmark task objects carrying symbol own keys', () => {
    const original = CORPUS[0]!;
    const task: Record<string | symbol, unknown> = { ...original };
    task[Symbol('extra')] = 'hidden';
    expect(() => scoreRepair(task as unknown as BenchTask, original.referenceRepair)).toThrow(RangeError);
    expect(() => scoreRepairSeries(task as unknown as BenchTask, [original.referenceRepair])).toThrow(RangeError);
    expect(() => scoreCorpus([task as unknown as BenchTask], new Map())).toThrow(RangeError);
  });

  it('scoreRepair and scoreRepairSeries validate full task fields like scoreCorpus', () => {
    const original = CORPUS[0]!;
    const badTasks = [
      { ...original, category: 'bogus' },
      { ...original, expectedVerdict: 'bogus' },
      { ...original, seedSpec: 42 },
    ] as unknown as BenchTask[];
    for (const bad of badTasks) {
      expect(() => scoreRepair(bad, original.referenceRepair)).toThrow(RangeError);
      expect(() => scoreRepairSeries(bad, [original.referenceRepair])).toThrow(RangeError);
    }
  });

  it('rejects blank task text and blank expected rule ids instead of scoring them as fixed', () => {
    const original = CORPUS[0]!;
    for (const key of ['prompt', 'seedSpec', 'referenceRepair'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0']) {
        const bad = { ...original, [key]: blank } as BenchTask;
        expect(() => scoreRepair(bad, original.referenceRepair), key).toThrow(
          `bench task.${key} must be a non-empty string`,
        );
        expect(() => scoreRepairSeries(bad, [original.referenceRepair]), key).toThrow(
          `bench task.${key} must be a non-empty string`,
        );
        expect(() => scoreCorpus([bad], new Map()), key).toThrow(
          `bench task.${key} must be a non-empty string`,
        );
      }
    }
    for (const blank of ['', '   ', '\t\n', '\u2003']) {
      const bad = { ...original, expectedRuleIds: [blank] } as BenchTask;
      expect(() => scoreRepair(bad, original.referenceRepair)).toThrow(
        /expectedRuleIds\[0\] must be a non-empty string/,
      );
      expect(() => scoreRepairSeries(bad, [original.referenceRepair])).toThrow(
        /expectedRuleIds\[0\] must be a non-empty string/,
      );
      expect(() => scoreCorpus([bad], new Map())).toThrow(
        /expectedRuleIds\[0\] must be a non-empty string/,
      );
    }
  });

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

describe('bench scoring hostile descriptors', () => {
  it('rejects accessor-backed task and submissions fields without invoking getters', () => {
    let reads = 0;
    const original = CORPUS[0]!;
    const task: Record<string, unknown> = { ...original };
    Object.defineProperty(task, 'expectedRuleIds', {
      enumerable: true,
      get() {
        reads += 1;
        return original.expectedRuleIds;
      },
    });
    expect(() => scoreRepair(task as unknown as BenchTask, original.referenceRepair)).toThrow(RangeError);

    const seriesTask: Record<string, unknown> = { ...original };
    Object.defineProperty(seriesTask, 'seedSpec', {
      enumerable: true,
      get() {
        reads += 1;
        return original.seedSpec;
      },
    });
    expect(() => scoreRepairSeries(seriesTask as unknown as BenchTask, [original.referenceRepair])).toThrow(RangeError);

    const submissions: unknown[] = [original.referenceRepair];
    Object.defineProperty(submissions, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return original.referenceRepair;
      },
    });
    expect(() => scoreRepairSeries(original, submissions as unknown as readonly string[])).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable([], {});
    revoke();
    expect(() => scoreRepairSeries(original, revoked as unknown as readonly string[])).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(scoreRepair(original, original.referenceRepair).passed).toBe(true);
  });

  it('scoreCorpus snapshots tasks and task headers via own descriptors without running getters', () => {
    let reads = 0;
    const original = CORPUS[0]!;
    const rounds = new Map([[original.id, [original.referenceRepair]]]);

    const taskGetter: Record<string, unknown> = { ...original };
    Object.defineProperty(taskGetter, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        return original.id;
      },
    });
    expect(() => scoreCorpus([taskGetter] as unknown as BenchTask[], rounds)).toThrow(RangeError);

    const categoryGetter: Record<string, unknown> = { ...original };
    Object.defineProperty(categoryGetter, 'category', {
      enumerable: true,
      get() {
        reads += 1;
        return original.category;
      },
    });
    expect(() => scoreCorpus([categoryGetter] as unknown as BenchTask[], rounds)).toThrow(RangeError);

    const arrayGetter: unknown[] = [];
    Object.defineProperty(arrayGetter, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return original;
      },
    });
    arrayGetter.length = 1;
    expect(() => scoreCorpus(arrayGetter as unknown as BenchTask[], rounds)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable([], {});
    revoke();
    expect(() => scoreCorpus(revoked as unknown as BenchTask[], rounds)).toThrow(RangeError);

    const roundsProxy = new Proxy([original.referenceRepair], {
      get(target, prop, receiver) {
        if (prop === 'length') reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const report = scoreCorpus([original], new Map([[original.id, roundsProxy as unknown as readonly string[]]]));
    expect(report.tasksScored).toBe(1);
    expect(reads).toBe(0);
  });

  it('scoreCorpus validates and snapshots submissions through Map internals', () => {
    const original = CORPUS[0]!;
    for (const bad of [null, undefined, {}, [], new Set()]) {
      expect(() => scoreCorpus([original], bad as unknown as ReadonlyMap<string, readonly string[]>)).toThrow(
        RangeError,
      );
    }
    let reads = 0;
    const map = new Map<string, readonly string[]>([[original.id, [original.referenceRepair]]]);
    Object.defineProperty(map, 'get', {
      enumerable: false,
      get() {
        reads += 1;
        throw new Error('get must not run');
      },
    });
    const report = scoreCorpus([original], map);
    expect(report.tasksScored).toBe(1);
    expect(report.results[0]!.status).toBe('scored');
    expect(reads).toBe(0);
  });

  it('scoreCorpus rejects unknown or non-string submission task ids instead of ignoring them', () => {
    const original = CORPUS[0]!;
    expect(() =>
      scoreCorpus([original], new Map<string, readonly string[]>([['typo-task-id', [original.referenceRepair]]])),
    ).toThrow(/submissions has unknown task id "typo-task-id"/);
    expect(() =>
      scoreCorpus([original], new Map<unknown, readonly string[]>([[42, [original.referenceRepair]]]) as ReadonlyMap<
        string,
        readonly string[]
      >),
    ).toThrow(/submissions has unknown task id "42"/);
    expect(() =>
      scoreCorpus([original], new Map<string, readonly string[]>([['../escape', [original.referenceRepair]]])),
    ).toThrow(/submissions has unknown task id "\.\.\/escape"/);
  });

  it('scoreRepair rejects task ids that are not a single safe file-name segment', () => {
    const original = CORPUS[0]!;
    for (const id of ['', '.', '..', '../escape', 'nested/id', 'nested\\id']) {
      expect(() => scoreRepair({ ...original, id }, original.referenceRepair), id).toThrow(
        /task\.id must be a safe file-name segment/,
      );
    }
  });

  it('rejects an explicitly mapped undefined submission instead of treating it as missing (KAN-671)', () => {
    const original = CORPUS[0]!;
    expect(() =>
      scoreCorpus(
        [original],
        new Map<string, readonly string[]>([[original.id, undefined as unknown as readonly string[]]]),
      ),
    ).toThrow(/bench submissions must be an array/);
    const absent = scoreCorpus([original], new Map());
    expect(absent.results[0]!.status).toBe('missing');
    expect(absent.tasksMissing).toBe(1);
  });

  it('scoreCorpus rejects duplicate task ids before scoring any duplicate', () => {
    const original = CORPUS[0]!;
    const duplicate = { ...original };
    const rounds = new Map([[original.id, [original.referenceRepair]]]);
    expect(() => scoreCorpus([original, duplicate], rounds)).toThrow(
      `duplicate bench task id "${original.id}"`,
    );
  });
});
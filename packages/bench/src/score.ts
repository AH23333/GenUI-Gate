import type { VerdictAction } from '@genui/gate';
import {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
  evaluatePolicy,
} from '@genui/policy';
import type { CompiledPolicy } from '@genui/policy';
import { audit } from '../../audit/src/analyze';
import type { AuditReport } from '../../audit/src/types';
import type {
  BenchCategory,
  BenchReport,
  BenchTask,
  CategorySummary,
  RepairScore,
  SpecProfile,
  TaskScore,
} from './types';
import { CATEGORY_ORDER } from './corpus';

const VERDICT_RANK: Record<VerdictAction, number> = {
  pass: 0,
  transform: 1,
  requireApproval: 2,
  block: 3,
};

/**
 * 打分策略：三套 baseline preset 合并为单文档编译（12 条规则，id 无冲突）。
 * shadow 语义原样保留——打分只看规则命中集合的变化，裁决沿用 gate 聚合。
 * 单次编译 + 单个 policyHash：每次评分可追溯到确定的规则集。
 */
export const BENCH_POLICY: CompiledPolicy = compilePolicy({
  baseline: [
    ...(BASELINE_A11Y.baseline ?? []),
    ...(BASELINE_SECURITY.baseline ?? []),
    ...(BASELINE_DARKPATTERN.baseline ?? []),
  ],
});

function reportRuleIds(report: AuditReport): string[] {
  const ids = new Set<string>();
  for (const surfaceAudit of report.surfaces) {
    for (const hit of surfaceAudit.ruleHits) {
      ids.add(hit.ruleId);
    }
  }
  return [...ids].sort();
}

/**
 * 报告级裁决（打分口径，比 auditExitCode 更严）：
 * parse 错误、零 surface、任一 blocked surface 均计 block，否则取最差 surface 裁决。
 * 阻断空壳/删库式「修复」：surfaceCount=0 不给免费 pass。
 */
function reportVerdict(report: AuditReport): VerdictAction {
  if (report.parseError) return 'block';
  if (report.surfaceCount === 0) return 'block';
  let verdict: VerdictAction = 'pass';
  for (const surfaceAudit of report.surfaces) {
    const current: VerdictAction = surfaceAudit.blocked ? 'block' : surfaceAudit.verdict;
    if (VERDICT_RANK[current] > VERDICT_RANK[verdict]) {
      verdict = current;
    }
  }
  return verdict;
}

/** 确定性重审计：spec 文本 → 打分画像（纯函数，同输入同输出）。 */
export function profileOf(raw: string): SpecProfile {
  const report = audit(raw, {
    policy: (ir) => evaluatePolicy(BENCH_POLICY, ir),
    policyMeta: {
      policyHash: BENCH_POLICY.policyHash,
      ruleCount: BENCH_POLICY.rules.length,
    },
  });
  return {
    verdict: reportVerdict(report),
    ruleIds: reportRuleIds(report),
    parseError: report.parseError,
    surfaceCount: report.surfaceCount,
  };
}

/**
 * 修复评分（repair track 核心）：
 * fixed = 预期规则中已消失的；remaining = 预期规则中仍命中的；
 * introduced = 提交后新出现的（回归）。
 * passed = 无残留 + 无回归 + 裁决 pass + 无 parse 错误 + 至少一个 surface。
 */
export function scoreRepair(task: BenchTask, submission: string): RepairScore {
  const profile = profileOf(submission);
  const expected = [...task.expectedRuleIds].sort();
  const submissionRuleIds = [...profile.ruleIds];
  const remaining = expected.filter((id) => submissionRuleIds.includes(id));
  const fixed = expected.filter((id) => !submissionRuleIds.includes(id));
  const introduced = submissionRuleIds.filter((id) => !expected.includes(id));
  const passed =
    !profile.parseError &&
    profile.surfaceCount > 0 &&
    profile.verdict === 'pass' &&
    remaining.length === 0 &&
    introduced.length === 0;
  return {
    taskId: task.id,
    passed,
    parseError: profile.parseError,
    verdictAfter: profile.verdict,
    expectedRuleIds: expected,
    submissionRuleIds,
    fixedRuleIds: fixed,
    remainingRuleIds: remaining,
    introducedRuleIds: introduced,
  };
}

function summarizeCategory(
  category: BenchCategory,
  results: readonly TaskScore[],
): CategorySummary {
  const owned = results.filter((result) => result.category === category);
  const scored = owned.filter((result) => result.status === 'scored');
  let passed = 0;
  let regressions = 0;
  for (const result of scored) {
    const score = result.score;
    if (score !== undefined && score.passed) passed += 1;
    if (score !== undefined && score.introducedRuleIds.length > 0) regressions += 1;
  }
  return {
    category,
    total: owned.length,
    scored: scored.length,
    passed,
    regressions,
  };
}

/**
 * 整卷跑分：按语料顺序逐任务计分，缺失提交记 missing（不计入分母，单列统计），
 * 输出类目聚合 + 总分。overallScore = passed/scored，全缺交时为 null。
 */
export function scoreCorpus(
  tasks: readonly BenchTask[],
  submissions: ReadonlyMap<string, string>,
): BenchReport {
  const results: TaskScore[] = [];
  const scores: RepairScore[] = [];
  for (const benchTask of tasks) {
    const submission = submissions.get(benchTask.id);
    if (submission === undefined) {
      results.push({ taskId: benchTask.id, category: benchTask.category, status: 'missing' });
      continue;
    }
    const score = scoreRepair(benchTask, submission);
    scores.push(score);
    results.push({ taskId: benchTask.id, category: benchTask.category, status: 'scored', score });
  }
  const tasksPassed = scores.filter((score) => score.passed).length;
  const regressions = scores.filter((score) => score.introducedRuleIds.length > 0).length;
  return {
    policyHash: BENCH_POLICY.policyHash,
    ruleCount: BENCH_POLICY.rules.length,
    tasksTotal: tasks.length,
    tasksScored: scores.length,
    tasksMissing: results.length - scores.length,
    tasksPassed,
    overallScore: scores.length === 0 ? null : tasksPassed / scores.length,
    regressions,
    categories: CATEGORY_ORDER.map((category) => summarizeCategory(category, results)),
    results,
  };
}

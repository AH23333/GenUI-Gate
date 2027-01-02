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
  RepairSeries,
  RoundScore,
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
 * 打分策略：三套 baseline preset 合并为单文档编译（21 条规则，id 无冲突）。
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

function readOwnData(target: unknown, key: string, label: string): unknown {
  if (target === null || typeof target !== 'object') {
    throw new RangeError(`${label} must be an object`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError(`${label}.${key} is not readable`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function assertOnlyArrayIndexes(value: object, length: number, label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} keys are not readable`);
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError(`${label} must not carry extra properties`);
  }
  if (indexCount !== length) {
    throw new RangeError(`${label} must not be sparse (entries must be own data values)`);
  }
}

function readTaskString(task: unknown, key: string): string {
  const value = readOwnData(task, key, 'bench task');
  if (typeof value !== 'string') throw new RangeError(`bench task.${key} must be a string`);
  return value;
}

function readTaskNonBlankString(task: unknown, key: string): string {
  const value = readTaskString(task, key);
  if (value.trim() === '') throw new RangeError(`bench task.${key} must be a non-empty string`);
  return value;
}

function readTaskExpectedRuleIds(task: unknown): string[] {
  const value = readOwnData(task, 'expectedRuleIds', 'bench task');
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('bench task.expectedRuleIds is not readable');
  }
  if (!isArray) throw new RangeError('bench task.expectedRuleIds must be an array');
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(value as object, 'length');
  } catch {
    throw new RangeError('bench task.expectedRuleIds.length is not readable');
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new RangeError('bench task.expectedRuleIds.length must be an own data property');
  }
  assertOnlyArrayIndexes(value as object, lengthDescriptor.value, 'bench task.expectedRuleIds');
  const ids: string[] = [];
  for (let i = 0; i < lengthDescriptor.value; i += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value as object, String(i));
    } catch {
      throw new RangeError(`bench task.expectedRuleIds[${i}] is not readable`);
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError(`bench task.expectedRuleIds[${i}] must be an own data property`);
    }
    if (typeof descriptor.value !== 'string') {
      throw new RangeError(`bench task.expectedRuleIds[${i}] must be a string`);
    }
    if (descriptor.value.trim() === '') {
      throw new RangeError(`bench task.expectedRuleIds[${i}] must be a non-empty string`);
    }
    ids.push(descriptor.value);
  }
  if (new Set(ids).size !== ids.length) {
    throw new RangeError('bench task.expectedRuleIds must not contain duplicate rule ids');
  }
  return ids;
}

function readSubmissions(submissions: unknown): string[] {
  let isArray: boolean;
  try {
    isArray = Array.isArray(submissions);
  } catch {
    throw new RangeError('bench submissions is not readable');
  }
  if (!isArray) throw new RangeError('bench submissions must be an array');
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(submissions as object, 'length');
  } catch {
    throw new RangeError('bench submissions.length is not readable');
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new RangeError('bench submissions.length must be an own data property');
  }
  assertOnlyArrayIndexes(submissions as object, lengthDescriptor.value, 'bench submissions');
  const rounds: string[] = [];
  for (let i = 0; i < lengthDescriptor.value; i += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(submissions as object, String(i));
    } catch {
      throw new RangeError(`bench submissions[${i}] is not readable`);
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError(`bench submissions[${i}] must be an own data property`);
    }
    if (typeof descriptor.value !== 'string') {
      throw new RangeError(`bench submissions[${i}] must be a string`);
    }
    rounds.push(descriptor.value);
  }
  return rounds;
}

function snapshotArrayItems(value: unknown, label: string): unknown[] {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (!isArray) throw new RangeError(`${label} must be an array`);
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(value as object, 'length');
  } catch {
    throw new RangeError(`${label}.length is not readable`);
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new RangeError(`${label}.length must be an own data property`);
  }
  assertOnlyArrayIndexes(value as object, lengthDescriptor.value, label);
  const items: unknown[] = [];
  for (let i = 0; i < lengthDescriptor.value; i += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value as object, String(i));
    } catch {
      throw new RangeError(`${label}[${i}] is not readable`);
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError(`${label}[${i}] must be an own data property`);
    }
    items.push(descriptor.value);
  }
  return items;
}

function snapshotRounds(value: unknown): string[] {
  return snapshotArrayItems(value, 'bench submissions').map((item, index) => {
    if (typeof item !== 'string') {
      throw new RangeError(`bench submissions[${index}] must be a string`);
    }
    return item;
  });
}

const BENCH_TASK_KEYS = [
  'id',
  'category',
  'prompt',
  'seedSpec',
  'expectedRuleIds',
  'expectedVerdict',
  'referenceRepair',
] as const;

function assertKnownTaskKeys(task: unknown): void {
  if (task === null || typeof task !== 'object') {
    throw new RangeError('bench task must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(task);
  } catch {
    throw new RangeError('bench task must be an object');
  }
  if (isArray) throw new RangeError('bench task must be an object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(task);
  } catch {
    throw new RangeError('bench task must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('bench task must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(task);
  } catch {
    throw new RangeError('bench task must be a readable object');
  }
  for (const key of keys) {
    // A misspelled key (expectedRuleId vs expectedRuleIds) must not be silently
    // dropped from a benchmark task description. Symbol-keyed fields are not JSON
    // object keys either and must fail closed the same way.
    if (typeof key !== 'string' || !(BENCH_TASK_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(`bench task has unknown key "${String(key)}" (known: ${BENCH_TASK_KEYS.join(', ')})`);
    }
  }
}

function snapshotBenchTask(task: unknown): BenchTask {
  assertKnownTaskKeys(task);
  const id = readTaskString(task, 'id');
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    throw new RangeError('bench task.id must be a safe file-name segment');
  }
  const category = readTaskString(task, 'category');
  if (!(CATEGORY_ORDER as readonly string[]).includes(category)) {
    throw new RangeError('bench task.category must be a valid BenchCategory');
  }
  const expectedVerdict = readTaskString(task, 'expectedVerdict');
  if (!Object.hasOwn(VERDICT_RANK, expectedVerdict)) {
    throw new RangeError('bench task.expectedVerdict must be a valid VerdictAction');
  }
  return {
    id,
    category: category as BenchCategory,
    prompt: readTaskNonBlankString(task, 'prompt'),
    seedSpec: readTaskNonBlankString(task, 'seedSpec'),
    expectedRuleIds: readTaskExpectedRuleIds(task),
    expectedVerdict: expectedVerdict as BenchTask['expectedVerdict'],
    referenceRepair: readTaskNonBlankString(task, 'referenceRepair'),
  };
}
function reportRuleIds(report: AuditReport): string[] {
  const ids = new Set<string>();
  for (const surfaceAudit of report.surfaces) {
    if (surfaceAudit.deleted) continue;
    for (const hit of surfaceAudit.ruleHits) {
      ids.add(hit.ruleId);
    }
  }
  return [...ids].sort();
}

/**
 * 报告级裁决（打分口径，比 auditExitCode 更严）：
 * parse 错误、零 surface、零存活 surface、任一 blocked surface 均计 block，
 * 否则取最差 surface 裁决。
 * 阻断空壳/删库式「修复」：零 surface 或 create+delete 后零存活 surface 不给免费 pass。
 */
function reportVerdict(report: AuditReport): VerdictAction {
  if (report.parseError) return 'block';
  if (report.surfaceCount === 0 || report.liveSurfaceCount === 0) return 'block';
  let verdict: VerdictAction = 'pass';
  for (const surfaceAudit of report.surfaces) {
    if (surfaceAudit.deleted) continue;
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
function scoreRepairResolved(
  taskId: string,
  expectedRuleIds: readonly string[],
  submission: string,
): RepairScore {
  const profile = profileOf(submission);
  const expected = [...expectedRuleIds].sort();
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
    taskId,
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

export function scoreRepair(task: BenchTask, submission: string): RepairScore {
  const snapshot = snapshotBenchTask(task);
  return scoreRepairResolved(snapshot.id, snapshot.expectedRuleIds, submission);
}

/**
 * 多轮修复评测：agent 在 gate 报告反馈下逐轮重试。
 * 每轮先按 scoreRepair 计分，另记相对上一轮的轨迹增量
 * （第 1 轮的参照基线是种子 spec 的命中集合）。
 * 终轮评分即该任务的最终评分；roundsToPass = 首次通过的轮次。
 */
export function scoreRepairSeries(task: BenchTask, submissions: readonly string[]): RepairSeries {
  const snapshot = snapshotBenchTask(task);
  const taskId = snapshot.id;
  const expectedRuleIds = snapshot.expectedRuleIds;
  const seedSpec = snapshot.seedSpec;
  const submissionRounds = readSubmissions(submissions);
  const rounds: RoundScore[] = [];
  let previousRuleIds: readonly string[] = [...profileOf(seedSpec).ruleIds].sort();
  let roundsToPass: number | null = null;
  let finalScore: RepairScore | null = null;
  for (let index = 0; index < submissionRounds.length; index++) {
    const score = scoreRepairResolved(taskId, expectedRuleIds, submissionRounds[index]!);
    const fixedSincePrevious = previousRuleIds.filter((id) => !score.submissionRuleIds.includes(id));
    const introducedSincePrevious = score.submissionRuleIds.filter((id) => !previousRuleIds.includes(id));
    rounds.push({
      round: index + 1,
      score,
      fixedSincePrevious,
      introducedSincePrevious,
    });
    if (score.passed && roundsToPass === null) {
      roundsToPass = index + 1;
    }
    previousRuleIds = score.submissionRuleIds;
    finalScore = score;
  }
  return {
    taskId,
    rounds,
    roundsToPass,
    firstRoundPassed: rounds.length > 0 && rounds[0]!.score.passed,
    eventuallyPassed: roundsToPass !== null,
    finalScore,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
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
 * 每个提交值是一轮数组（单轮提交就是长度 1 的数组）：
 * 终轮评分即任务评分；另聚合首轮通过率与轮次中位数（多轮口径）。
 */
function snapshotSubmissions(submissions: unknown): ReadonlyMap<unknown, unknown> {
  if (submissions === null || typeof submissions !== 'object') {
    throw new RangeError('submissions must be a Map');
  }
  const copy = new Map<unknown, unknown>();
  try {
    const iterator = Map.prototype.entries.call(submissions) as IterableIterator<[unknown, unknown]>;
    while (true) {
      const next = iterator.next();
      if (next.done === true) break;
      copy.set(next.value[0], next.value[1]);
    }
  } catch {
    throw new RangeError('submissions must be a Map');
  }
  return copy;
}

export function scoreCorpus(
  tasks: readonly BenchTask[],
  submissions: ReadonlyMap<string, readonly string[]>,
): BenchReport {
  const results: TaskScore[] = [];
  const scores: RepairScore[] = [];
  const seriesList: RepairSeries[] = [];
  const taskItems = snapshotArrayItems(tasks, 'bench tasks');
  const submissionMap = snapshotSubmissions(submissions);
  const seenTaskIds = new Set<string>();
  const benchTasks: BenchTask[] = [];
  for (const rawTask of taskItems) {
    const benchTask = snapshotBenchTask(rawTask);
    if (seenTaskIds.has(benchTask.id)) {
      throw new RangeError(`duplicate bench task id "${benchTask.id}"`);
    }
    seenTaskIds.add(benchTask.id);
    benchTasks.push(benchTask);
  }
  for (const key of submissionMap.keys()) {
    if (typeof key !== 'string' || !seenTaskIds.has(key)) {
      throw new RangeError(`submissions has unknown task id "${String(key)}"`);
    }
  }
  for (const benchTask of benchTasks) {
    if (!submissionMap.has(benchTask.id)) {
      results.push({ taskId: benchTask.id, category: benchTask.category, status: 'missing' });
      continue;
    }
    const rawRounds = submissionMap.get(benchTask.id);
    const rounds = snapshotRounds(rawRounds);
    if (rounds.length === 0) {
      results.push({ taskId: benchTask.id, category: benchTask.category, status: 'missing' });
      continue;
    }
    const series = scoreRepairSeries(benchTask, rounds);
    seriesList.push(series);
    const score = series.finalScore!;
    scores.push(score);
    results.push({
      taskId: benchTask.id,
      category: benchTask.category,
      status: 'scored',
      score,
      ...(series.rounds.length > 1 ? { series } : {}),
    });
  }
  const tasksPassed = scores.filter((score) => score.passed).length;
  const regressions = scores.filter((score) => score.introducedRuleIds.length > 0).length;
  const tasksMultiRound = seriesList.filter((series) => series.rounds.length > 1).length;
  const firstRoundPassed = seriesList.filter((series) => series.firstRoundPassed).length;
  const medianRoundsToPass = median(
    seriesList
      .filter((series) => series.eventuallyPassed)
      .map((series) => series.roundsToPass!),
  );
  return {
    policyHash: BENCH_POLICY.policyHash,
    ruleCount: BENCH_POLICY.rules.length,
    tasksTotal: taskItems.length,
    tasksScored: scores.length,
    tasksMissing: results.length - scores.length,
    tasksPassed,
    overallScore: scores.length === 0 ? null : tasksPassed / scores.length,
    regressions,
    tasksMultiRound,
    firstRoundPassed,
    medianRoundsToPass,
    categories: CATEGORY_ORDER.map((category) => summarizeCategory(category, results)),
    results,
  };
}

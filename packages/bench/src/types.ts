import type { VerdictAction } from '@genui/gate';

/** 语料类目（与根目录 docs/gqf 及 preset 命名对齐）。 */
export type BenchCategory = 'a11y' | 'security' | 'dark-pattern' | 'structural';

/**
 * 一个 repair-track 基准任务：agent 收到 prompt + seedSpec（含 gate 报告），
 * 产出修复后的 spec。评分只看确定性重审计结果，无 LLM judge。
 */
export interface BenchTask {
  /** 任务 id：`repair-<category>-<name>`，同时是 --dir 模式的文件名 `<id>.json`。 */
  readonly id: string;
  readonly category: BenchCategory;
  /** 交给 agent 的自然语言任务描述。 */
  readonly prompt: string;
  /** 带 bug 的种子 spec（JSON 消息数组文本）。 */
  readonly seedSpec: string;
  /** 种子重审计必须命中的规则 id 全集（标签须精确，--self-test 校验）。 */
  readonly expectedRuleIds: readonly string[];
  /** 种子重审计的裁决（shadow 规则不聚合，故多数任务为 pass，结构性任务为 block）。 */
  readonly expectedVerdict: VerdictAction;
  /** 已知好的参考修复（测试与 --self-test 用）。 */
  readonly referenceRepair: string;
}

/** 一次确定性重审计的浓缩画像（audit 报告的打分投影）。 */
export interface SpecProfile {
  readonly verdict: VerdictAction;
  readonly ruleIds: readonly string[];
  readonly parseError: boolean;
  readonly surfaceCount: number;
}

/**
 * 多轮修复中的一轮：该轮提交的完整评分 + 相对上一轮的轨迹增量
 * （第 1 轮的参照基线是种子 spec 的命中集合）。
 */
export interface RoundScore {
  readonly round: number;
  readonly score: RepairScore;
  /** 相对上一轮新修复的规则 id。 */
  readonly fixedSincePrevious: readonly string[];
  /** 相对上一轮新引入的规则 id。 */
  readonly introducedSincePrevious: readonly string[];
}

/** 多轮修复评测：agent 在 gate 报告反馈下逐轮重试，终轮评分即任务评分。 */
export interface RepairSeries {
  readonly taskId: string;
  readonly rounds: readonly RoundScore[];
  /** 首次通过的轮次号（1-based）；从未通过为 null。 */
  readonly roundsToPass: number | null;
  /** 第 1 轮即通过（单发修复能力）。 */
  readonly firstRoundPassed: boolean;
  /** 是否曾在某一轮通过。 */
  readonly eventuallyPassed: boolean;
  /** 末轮评分（rounds 为空时为 null）。 */
  readonly finalScore: RepairScore | null;
}

/** 单个任务提交的评分结果。passed = 修复全部预期违规、无残留、无新引入、裁决 pass、可解析。 */
export interface RepairScore {
  readonly taskId: string;
  readonly passed: boolean;
  readonly parseError: boolean;
  readonly verdictAfter: VerdictAction;
  readonly expectedRuleIds: readonly string[];
  readonly submissionRuleIds: readonly string[];
  readonly fixedRuleIds: readonly string[];
  readonly remainingRuleIds: readonly string[];
  readonly introducedRuleIds: readonly string[];
}

/** 语料跑分中的一行：正常计分，或提交文件缺失（不计分，单列统计）。 */
export interface TaskScore {
  readonly taskId: string;
  readonly category: BenchCategory;
  readonly status: 'scored' | 'missing';
  readonly score?: RepairScore;
  /** 多轮提交的完整轨迹；仅当提交超过 1 轮时存在（单轮保持旧形状）。 */
  readonly series?: RepairSeries;
}

export interface CategorySummary {
  readonly category: BenchCategory;
  readonly total: number;
  readonly scored: number;
  readonly passed: number;
  readonly regressions: number;
}

export interface BenchReport {
  readonly policyHash: string;
  readonly ruleCount: number;
  readonly tasksTotal: number;
  readonly tasksScored: number;
  readonly tasksMissing: number;
  readonly tasksPassed: number;
  /** passed/scored；scored 为 0 时为 null（缺交不计入分母，单列报告）。 */
  readonly overallScore: number | null;
  readonly regressions: number;
  /** 提交了多轮（>1 轮）的任务数。 */
  readonly tasksMultiRound: number;
  /** 首轮即通过的任务数（多轮能力的单发口径）。 */
  readonly firstRoundPassed: number;
  /** 最终通过任务的轮次中位数；无人通过时为 null。 */
  readonly medianRoundsToPass: number | null;
  readonly categories: readonly CategorySummary[];
  readonly results: readonly TaskScore[];
}

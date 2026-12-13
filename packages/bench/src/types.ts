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
  readonly categories: readonly CategorySummary[];
  readonly results: readonly TaskScore[];
}

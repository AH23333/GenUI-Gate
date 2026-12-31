import type { FixRequest, Severity, TraceEntry, VerdictAction } from '@genui/gate';
import type { IRNode, JsonValue } from '@genui/ir';

/** 规则执行灰度（v2 §7.3）：off 跳过；shadow 只记录不参与聚合；enforce 生效 */
export type RuleMode = 'off' | 'shadow' | 'enforce';

/** 策略分层（v2 §7.1，自底向上单调收紧） */
export type PolicyLayerName = 'baseline' | 'org' | 'app' | 'runtime';

/**
 * 规则匹配条件（纯数据，v2 §7.2）：组件类型 + prop 存在性。
 * 不支持值匹配、不支持正则——需要更强表达力时扩展封闭字段集。
 */
export interface RuleMatch {
  component?: string;
  props?: {
    present?: string[];
    absent?: string[];
  };
}

/** 策略文档：分层规则集（数据，不是代码） */
export interface PolicyDocument {
  baseline?: PolicyRuleData[];
  org?: PolicyRuleData[];
  app?: PolicyRuleData[];
  runtime?: PolicyRuleData[];
}

/** 规则数据模型：封闭字段集（未知字段 = 编译错误，防代码形态注入，v2 §7.2） */
export interface PolicyRuleData {
  id: string;
  match?: RuleMatch;
  check?: string;
  severity: Severity;
  action: VerdictAction;
  mode?: RuleMode;
  fixer?: string;
  message: string;
}

/**
 * 组合级检查的树级上下文（1.5 baseline a11y 组合检查）：
 * 由 evaluatePolicy 在求值前对树做单遍文档序预计算（显式栈，与主遍历同序）。
 */
export interface TreeContext {
  /** 全树 landmark 节点数（props.accessibility.role 属于 ARIA landmark roles） */
  landmarks: number;
  /** 文档序标题跳级信息：path → 该标题节点之前最后一个标题的层级（null = 树中首个标题） */
  headingPrev: Map<string, number | null>;
  /** 全树任一节点声明了文档语言（props.lang 或 accessibility.language 非空字符串，WCAG 3.1.1 名源） */
  hasLang: boolean;
  /** 全树 main landmark 节点数（accessibility.role=main；文档应只有一个 main） */
  mains: number;
  /**
   * 求值遍历时预计算的子树文本索引（path → 子树含非空 text）。
   * interactive-name 只读该单视图快照，避免规则检查阶段重读状态型 slots/子节点。
   */
  subtreeHasText?: ReadonlyMap<string, boolean>;
}

/** 编译期检查谓词（内置具名，v2 §7.2：策略文档永远不可执行任意代码） */
export type Check = (node: IRNode, path: string, ctx: TreeContext) => boolean;

export interface CheckRegistry {
  [name: string]: Check;
}

export interface CompiledRule {
  id: string;
  layer: PolicyLayerName;
  matchComponent: string | null;
  presentProps: string[];
  absentProps: string[];
  check: string;
  checkFn: Check;
  severity: Severity;
  action: VerdictAction;
  mode: RuleMode;
  fixer: string | null;
  message: string;
}

/** 编译产物：索引化谓词表（按组件类型分桶，渲染期零解析开销，v2 §7.1） */
export interface CompiledPolicy {
  policyHash: string;
  rules: CompiledRule[];
  buckets: Map<string | null, number[]>;
  checks: CheckRegistry;
}

/** 策略求值输出：trace 条目 + fix 请求（transform 规则，交 gate fix 阶段） */
export interface PolicyEvaluation {
  entries: TraceEntry[];
  fixRequests: FixRequest[];
}

/** 编译错误的机器可读形态（含规则 ID，v2 §7.1：带规则 ID 报错；layer=null 为文档级错误） */
export interface PolicyIssue {
  layer: PolicyLayerName | null;
  ruleId: string | null;
  message: string;
}

export type { FixRequest, Severity, TraceEntry, VerdictAction };

export type { IRNode, JsonValue };

import { isValidVerdictCombo } from '@genui/gate';
import type { Severity, VerdictAction } from '@genui/gate';
import { canonicalHash } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import { BUILTIN_CHECKS } from './checks';
import type {
  CheckRegistry,
  CompiledPolicy,
  CompiledRule,
  PolicyDocument,
  PolicyIssue,
  PolicyLayerName,
  PolicyRuleData,
  RuleMode,
} from './types';

const ACTION_RANK: Record<VerdictAction, number> = {
  pass: 0,
  transform: 1,
  requireApproval: 2,
  block: 3,
};

const SEVERITY_RANK: Record<Severity, number> = {
  info: 0,
  warn: 1,
  error: 2,
  critical: 3,
};

const MODE_RANK: Record<RuleMode, number> = {
  off: 0,
  shadow: 1,
  enforce: 2,
};

const LAYER_ORDER: PolicyLayerName[] = ['baseline', 'org', 'app', 'runtime'];

const RULE_FIELDS = new Set(['id', 'match', 'check', 'severity', 'action', 'mode', 'fixer', 'message']);
const MATCH_FIELDS = new Set(['component', 'props']);
const PROPS_FIELDS = new Set(['present', 'absent']);

const NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

const SEVERITIES = ['info', 'warn', 'error', 'critical'] as const;
const ACTIONS = ['pass', 'transform', 'requireApproval', 'block'] as const;
const MODES = ['off', 'shadow', 'enforce'] as const;

function readEnumField<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  for (const candidate of allowed) {
    if (value === candidate) {
      return candidate;
    }
  }
  return null;
}

/** 编译错误（fail-closed：收集全部 issue 后抛出，gate 不吞） */
export class PolicyCompileError extends Error {
  readonly issues: readonly PolicyIssue[];

  constructor(issues: readonly PolicyIssue[]) {
    super(`policy compilation failed with ${issues.length} issue(s):\n${issues.map((issue) => `  [${issue.layer ?? 'document'}${issue.ruleId === null ? '' : `/${issue.ruleId}`}] ${issue.message}`).join('\n')}`);
    this.name = 'PolicyCompileError';
    this.issues = issues;
  }
}

interface Collector {
  issues: PolicyIssue[];
  add(layer: PolicyLayerName | null, ruleId: string | null, message: string): void;
}

function makeCollector(): Collector {
  const issues: PolicyIssue[] = [];
  return {
    issues,
    add(layer: PolicyLayerName, ruleId: string | null, message: string): void {
      issues.push({ layer, ruleId, message });
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  // Policy documents are plain JSON data: a custom prototype could smuggle fields
  // past the closed field set (Object.keys only sees own keys) and into validation.
  return proto === Object.prototype || proto === null;
}

function reportUnknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  layer: PolicyLayerName,
  ruleId: string | null,
  label: string,
  hint: string,
  collector: Collector,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      collector.add(layer, ruleId, `${label} has unknown field "${key}" (${hint})`);
    }
  }
}

function validateName(value: unknown, what: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !NAME_PATTERN.test(value)) {
    return `${what} must be a non-empty identifier (letters, digits, _, -, <= 64 chars)`;
  }
  return null;
}

function validateStringArray(value: unknown, what: string, errors: string[]): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${what} must be an array of prop names`);
    return null;
  }
  const names: string[] = [];
  for (const item of value) {
    const error = validateName(item, `${what} entry`);
    if (error !== null) {
      errors.push(error);
      return null;
    }
    names.push(item as string);
  }
  return names;
}

interface ValidatedMatch {
  component: string | null;
  present: string[];
  absent: string[];
}

function validateMatch(layer: PolicyLayerName, ruleId: string, value: unknown, collector: Collector): ValidatedMatch | null {
  if (value === undefined) return { component: null, present: [], absent: [] };
  if (!isObject(value)) {
    collector.add(layer, ruleId, 'match must be an object');
    return null;
  }
  reportUnknownFields(value, MATCH_FIELDS, layer, ruleId, 'match', 'closed set: component, props', collector);
  let component: string | null = null;
  if (value['component'] !== undefined) {
    const error = validateName(value['component'], 'match.component');
    if (error !== null) {
      collector.add(layer, ruleId, error);
      return null;
    }
    component = value['component'] as string;
  }
  if (value['props'] === undefined) {
    return { component, present: [], absent: [] };
  }
  if (!isObject(value['props'])) {
    collector.add(layer, ruleId, 'match.props must be an object');
    return null;
  }
  reportUnknownFields(value['props'], PROPS_FIELDS, layer, ruleId, 'match.props', 'closed set: present, absent', collector);
  const errors: string[] = [];
  const presentResult = validateStringArray(value['props']['present'], 'match.props.present', errors);
  const absentResult = validateStringArray(value['props']['absent'], 'match.props.absent', errors);
  if (presentResult === null || absentResult === null) {
    for (const message of errors) collector.add(layer, ruleId, message);
    return null;
  }
  return { component, present: presentResult, absent: absentResult };
}

/**
 * fixer 三态校验：返回 undefined = 校验失败（issue 已收集，调用方须 bail）；
 * null = 非 transform 规则无 fixer（合法）；string = fixer 名称。
 */
function validateFixer(action: VerdictAction, raw: unknown, layer: PolicyLayerName, ruleId: string, collector: Collector): string | null | undefined {
  if (action === 'transform') {
    if (raw === undefined) {
      collector.add(layer, ruleId, 'transform rules must declare a named fixer (v2 6.4)');
      return undefined;
    }
    const fixerError = validateName(raw, 'rule.fixer');
    if (fixerError !== null) {
      collector.add(layer, ruleId, fixerError);
      return undefined;
    }
    return raw as string;
  }
  if (raw !== undefined) {
    collector.add(layer, ruleId, `fixer is only allowed on transform rules (action is "${action}")`);
    return undefined;
  }
  return null;
}

function validateMessage(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200) {
    return null;
  }
  return raw;
}

function validateRule(layer: PolicyLayerName, value: unknown, collector: Collector): CompiledRule | null {
  if (!isObject(value)) {
    collector.add(layer, null, 'rule must be an object');
    return null;
  }
  reportUnknownFields(value, RULE_FIELDS, layer, null, 'rule', 'closed field set, v2 7.2: policy documents are data, not code', collector);
  const idError = validateName(value['id'], 'rule.id');
  if (idError !== null) {
    collector.add(layer, null, idError);
    return null;
  }
  const ruleId = value['id'] as string;

  const match = validateMatch(layer, ruleId, value['match'], collector);
  if (match === null) return null;

  const severity = readEnumField(value['severity'], SEVERITIES);
  if (severity === null) {
    collector.add(layer, ruleId, `invalid severity "${String(value['severity'])}"`);
    return null;
  }
  const action = readEnumField(value['action'], ACTIONS);
  if (action === null) {
    collector.add(layer, ruleId, `invalid action "${String(value['action'])}"`);
    return null;
  }
  if (!isValidVerdictCombo(severity, action)) {
    collector.add(layer, ruleId, `illegal severity+action combo "${severity}+${action}" (v2 6.2 matrix)`);
    return null;
  }

  const mode = value['mode'] === undefined ? 'enforce' : readEnumField(value['mode'], MODES);
  if (mode === null) {
    collector.add(layer, ruleId, `invalid mode "${String(value['mode'])}" (off | shadow | enforce)`);
    return null;
  }

  let check = 'always';
  if (value['check'] !== undefined) {
    const checkError = validateName(value['check'], 'rule.check');
    if (checkError !== null) {
      collector.add(layer, ruleId, checkError);
      return null;
    }
    check = value['check'] as string;
  }

  const fixer = validateFixer(action, value['fixer'], layer, ruleId, collector);
  if (fixer === undefined) return null;

  const message = validateMessage(value['message']);
  if (message === null) {
    collector.add(layer, ruleId, 'rule.message must be a non-empty string (<= 200 chars)');
    return null;
  }

  return {
    id: ruleId,
    layer,
    matchComponent: match.component,
    presentProps: match.present,
    absentProps: match.absent,
    check,
    checkFn: () => true,
    severity,
    action,
    mode,
    fixer,
    message,
  };
}

function hashableRule(rule: CompiledRule): JsonValue {
  const match: Record<string, JsonValue> = {};
  if (rule.matchComponent !== null) match['component'] = rule.matchComponent;
  if (rule.presentProps.length > 0 || rule.absentProps.length > 0) {
    const props: Record<string, JsonValue> = {};
    if (rule.presentProps.length > 0) props['present'] = rule.presentProps;
    if (rule.absentProps.length > 0) props['absent'] = rule.absentProps;
    match['props'] = props;
  }
  return {
    id: rule.id,
    layer: rule.layer,
    match,
    check: rule.check,
    severity: rule.severity,
    action: rule.action,
    mode: rule.mode,
    fixer: rule.fixer ?? null,
    message: rule.message,
  };
}

function findRelaxations(previous: CompiledRule, current: CompiledRule): string[] {
  const relaxations: string[] = [];
  if (ACTION_RANK[current.action] < ACTION_RANK[previous.action]) {
    relaxations.push(`action ${previous.action} -> ${current.action}`);
  }
  if (SEVERITY_RANK[current.severity] < SEVERITY_RANK[previous.severity]) {
    relaxations.push(`severity ${previous.severity} -> ${current.severity}`);
  }
  if (MODE_RANK[current.mode] < MODE_RANK[previous.mode]) {
    relaxations.push(`mode ${previous.mode} -> ${current.mode}`);
  }
  return relaxations;
}

export interface CompilePolicyOptions {
  /** 宿主侧内置谓词扩充（代码内注册，非文档侧；不可移除内置项） */
  checks?: CheckRegistry;
}

/**
 * 编译策略文档（v2 §7.1）：
 * - 文档根封闭字段集（仅 baseline/org/app/runtime）——非对象文档或未知顶层字段
 *   （如层名拼写错误 "basline"）→ 编译错误，绝不静默编译成空策略（fail-open）；
 * - 分层合并单调收紧——放宽低层规则（action/severity/mode 任一降档）→ 编译错误（带规则 ID）；
 * - 同层同 ID 重复 → 编译错误；
 * - 编译产物 = 索引化谓词表（按组件分桶），policyHash = 合并后规则集 canonical JSON 的 sha256；
 * - 任何校验失败 fail-closed 抛 PolicyCompileError（收集全部 issue），不产出半成品。
 */
export function compilePolicy(doc: PolicyDocument, options: CompilePolicyOptions = {}): CompiledPolicy {
  const collector = makeCollector();
  const rawDoc: unknown = doc;
  if (!isObject(rawDoc)) {
    collector.add(null, null, 'policy document must be an object');
    throw new PolicyCompileError(collector.issues);
  }
  for (const key of Object.keys(rawDoc)) {
    if (!(LAYER_ORDER as readonly string[]).includes(key)) {
      collector.add(null, null, `policy document has unknown field "${key}" (closed field set: baseline, org, app, runtime)`);
    }
  }
  // 宿主注册的 check 只能「扩充」：内置项后展开占位，宿主无法以同名覆盖/移除内置谓词
  const checks: CheckRegistry = { ...options.checks, ...BUILTIN_CHECKS };
  const rules: CompiledRule[] = [];
  const byId = new Map<string, CompiledRule>();

  for (const layer of LAYER_ORDER) {
    const layerRules = Object.hasOwn(rawDoc, layer) ? rawDoc[layer] : undefined;
    if (layerRules === undefined) continue;
    if (!Array.isArray(layerRules)) {
      collector.add(layer, null, 'layer must be an array of rules');
      continue;
    }
    const seen = new Set<string>();
    for (const raw of layerRules) {
      const compiled = validateRule(layer, raw, collector);
      if (compiled === null) continue;
      if (seen.has(compiled.id)) {
        collector.add(layer, compiled.id, `duplicate rule id "${compiled.id}" within layer`);
        continue;
      }
      seen.add(compiled.id);
      // own-property 查表：check 名来自 policy 文档（hostile 面），原型方法名（'toString' 等）
      // 裸查表会命中原型链静默通过编译且调用恒真（rule.checkFn 方法调用形态 this=rule）——
      // 必须走 Object.hasOwn（KAN-062 同类，KAN-064）。
      const checkFn = Object.hasOwn(checks, compiled.check) ? checks[compiled.check] : undefined;
      if (checkFn === undefined) {
        collector.add(layer, compiled.id, `unknown check "${compiled.check}"`);
        continue;
      }
      const previous = byId.get(compiled.id);
      if (previous !== undefined) {
        const relaxations = findRelaxations(previous, compiled);
        if (relaxations.length > 0) {
          collector.add(layer, compiled.id, `rule relaxes lower layer rule "${compiled.id}" (${relaxations.join(', ')}); merge is monotone tighten-only (v2 7.1)`);
          continue;
        }
      }
      const resolved: CompiledRule = { ...compiled, checkFn };
      byId.set(compiled.id, resolved);
      const existingIndex = rules.findIndex((rule) => rule.id === compiled.id);
      if (existingIndex >= 0) {
        rules[existingIndex] = resolved;
      } else {
        rules.push(resolved);
      }
    }
  }

  if (collector.issues.length > 0) {
    throw new PolicyCompileError(collector.issues);
  }

  const buckets = new Map<string | null, number[]>();
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    const key = rule.matchComponent;
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, [i]);
    } else {
      bucket.push(i);
    }
  }

  return {
    policyHash: canonicalHash(rules.map(hashableRule)),
    rules,
    buckets,
    checks,
  };
}

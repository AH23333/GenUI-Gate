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

/** Format an invalid enum value for issue messages without coercing objects. */
function describeInvalidEnumValue(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `<${typeof value}>`;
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

type SnapshotFailure = 'not-object' | 'accessor' | 'hostile' | 'extra-properties' | 'sparse';

type SnapshotResult<T> = { ok: true; value: T } | { ok: false; reason: SnapshotFailure };

function snapshotFailureMessage(label: string, reason: SnapshotFailure, expected: string): string {
  if (reason === 'accessor') return `${label} must not contain accessor properties`;
  if (reason === 'extra-properties') return `${label} must not carry extra properties`;
  if (reason === 'sparse') return `${label} must not be sparse`;
  if (reason === 'hostile') return `${label} could not be read safely`;
  return `${label} ${expected}`;
}

function snapshotPlainRecord(value: unknown): SnapshotResult<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return { ok: false, reason: 'not-object' };
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return { ok: false, reason: 'hostile' };
  }
  if (isArray) return { ok: false, reason: 'not-object' };
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: 'hostile' };
  }
  // Policy documents are plain JSON data: a custom prototype could smuggle fields
  // past the closed field set (own keys only) and into validation.
  if (proto !== Object.prototype && proto !== null) return { ok: false, reason: 'not-object' };
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return { ok: false, reason: 'hostile' };
  }
  if (ownKeys.some((key) => typeof key !== 'string')) {
    return { ok: false, reason: 'extra-properties' };
  }
  const keys = ownKeys as string[];
  const record: Record<string, unknown> = {};
  for (const key of keys) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return { ok: false, reason: 'hostile' };
    }
    if (descriptor === undefined) return { ok: false, reason: 'hostile' };
    if (!('value' in descriptor)) return { ok: false, reason: 'accessor' };
    Object.defineProperty(record, key, {
      value: descriptor.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return { ok: true, value: record };
}

function snapshotArray(value: unknown): SnapshotResult<unknown[]> {
  if (typeof value !== 'object' || value === null) return { ok: false, reason: 'not-object' };
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return { ok: false, reason: 'hostile' };
  }
  if (!isArray) return { ok: false, reason: 'not-object' };
  let length: number;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      return { ok: false, reason: 'hostile' };
    }
    length = descriptor.value;
  } catch {
    return { ok: false, reason: 'hostile' };
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return { ok: false, reason: 'hostile' };
  }
  let indexCount = 0;
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    return { ok: false, reason: 'extra-properties' };
  }
  // Sparse arrays/proxies must be rejected before scanning length descriptors or
  // materializing one placeholder per hole.
  if (indexCount !== length) return { ok: false, reason: 'sparse' };
  const items: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    } catch {
      return { ok: false, reason: 'hostile' };
    }
    if (descriptor === undefined) return { ok: false, reason: 'hostile' };
    if (!('value' in descriptor)) return { ok: false, reason: 'accessor' };
    items.push(descriptor.value);
  }
  return { ok: true, value: items };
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
  const snapshot = snapshotArray(value);
  if (!snapshot.ok) {
    errors.push(snapshotFailureMessage(what, snapshot.reason, 'must be an array of prop names'));
    return null;
  }
  const names: string[] = [];
  for (const item of snapshot.value) {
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
  const matchSnapshot = snapshotPlainRecord(value);
  if (!matchSnapshot.ok) {
    collector.add(layer, ruleId, snapshotFailureMessage('match', matchSnapshot.reason, 'must be an object'));
    return null;
  }
  const match = matchSnapshot.value;
  reportUnknownFields(match, MATCH_FIELDS, layer, ruleId, 'match', 'closed set: component, props', collector);
  let component: string | null = null;
  if (match['component'] !== undefined) {
    const error = validateName(match['component'], 'match.component');
    if (error !== null) {
      collector.add(layer, ruleId, error);
      return null;
    }
    component = match['component'] as string;
  }
  if (match['props'] === undefined) {
    return { component, present: [], absent: [] };
  }
  const propsSnapshot = snapshotPlainRecord(match['props']);
  if (!propsSnapshot.ok) {
    collector.add(layer, ruleId, snapshotFailureMessage('match.props', propsSnapshot.reason, 'must be an object'));
    return null;
  }
  const props = propsSnapshot.value;
  reportUnknownFields(props, PROPS_FIELDS, layer, ruleId, 'match.props', 'closed set: present, absent', collector);
  const errors: string[] = [];
  const presentResult = validateStringArray(props['present'], 'match.props.present', errors);
  const absentResult = validateStringArray(props['absent'], 'match.props.absent', errors);
  if (presentResult === null || absentResult === null) {
    for (const message of errors) collector.add(layer, ruleId, message);
    return null;
  }
  const overlapSeen = new Set<string>();
  for (const prop of presentResult) {
    if (absentResult.includes(prop) && !overlapSeen.has(prop)) {
      overlapSeen.add(prop);
      collector.add(
        layer,
        ruleId,
        `match.props cannot both require and forbid "${prop}" (contradictory match would never fire)`,
      );
    }
  }
  if (overlapSeen.size > 0) return null;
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
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 200) {
    return null;
  }
  return raw;
}

function validateRule(layer: PolicyLayerName, value: unknown, collector: Collector): CompiledRule | null {
  const ruleSnapshot = snapshotPlainRecord(value);
  if (!ruleSnapshot.ok) {
    collector.add(layer, null, snapshotFailureMessage('rule', ruleSnapshot.reason, 'must be an object'));
    return null;
  }
  const rule = ruleSnapshot.value;
  reportUnknownFields(rule, RULE_FIELDS, layer, null, 'rule', 'closed field set, v2 7.2: policy documents are data, not code', collector);
  const idError = validateName(rule['id'], 'rule.id');
  if (idError !== null) {
    collector.add(layer, null, idError);
    return null;
  }
  const ruleId = rule['id'] as string;

  const match = validateMatch(layer, ruleId, rule['match'], collector);
  if (match === null) return null;

  const severity = readEnumField(rule['severity'], SEVERITIES);
  if (severity === null) {
    collector.add(layer, ruleId, `invalid severity ${describeInvalidEnumValue(rule['severity'])}`);
    return null;
  }
  const action = readEnumField(rule['action'], ACTIONS);
  if (action === null) {
    collector.add(layer, ruleId, `invalid action ${describeInvalidEnumValue(rule['action'])}`);
    return null;
  }
  if (!isValidVerdictCombo(severity, action)) {
    collector.add(layer, ruleId, `illegal severity+action combo "${severity}+${action}" (v2 6.2 matrix)`);
    return null;
  }

  const mode = rule['mode'] === undefined ? 'enforce' : readEnumField(rule['mode'], MODES);
  if (mode === null) {
    collector.add(layer, ruleId, `invalid mode ${describeInvalidEnumValue(rule['mode'])} (off | shadow | enforce)`);
    return null;
  }

  let check = 'always';
  if (rule['check'] !== undefined) {
    const checkError = validateName(rule['check'], 'rule.check');
    if (checkError !== null) {
      collector.add(layer, ruleId, checkError);
      return null;
    }
    check = rule['check'] as string;
  }

  const fixer = validateFixer(action, rule['fixer'], layer, ruleId, collector);
  if (fixer === undefined) return null;

  const message = validateMessage(rule['message']);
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

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function findRelaxations(previous: CompiledRule, current: CompiledRule): string[] {
  const relaxations: string[] = [];
  if (
    current.matchComponent !== previous.matchComponent ||
    !sameStrings(current.presentProps, previous.presentProps) ||
    !sameStrings(current.absentProps, previous.absentProps) ||
    current.check !== previous.check ||
    current.fixer !== previous.fixer
  ) {
    relaxations.push('match/check/fixer changes are not allowed across layers');
  }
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
function copyBuiltinChecks(): Record<string, unknown> {
  const checks: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(BUILTIN_CHECKS)) {
    Object.defineProperty(checks, key, {
      value: (BUILTIN_CHECKS as Record<string, unknown>)[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return checks;
}

function snapshotCompileChecks(options: unknown, collector: Collector): CheckRegistry {
  const checks = copyBuiltinChecks();
  if (options === null || typeof options !== 'object') {
    collector.add(null, null, 'compile options must be an object');
    return checks as CheckRegistry;
  }
  let isArray = false;
  try {
    isArray = Array.isArray(options);
  } catch {
    collector.add(null, null, 'compile options could not be read safely');
    return checks as CheckRegistry;
  }
  if (isArray) {
    collector.add(null, null, 'compile options must be an object');
    return checks as CheckRegistry;
  }
  let optionsProto: object | null;
  try {
    optionsProto = Object.getPrototypeOf(options);
  } catch {
    collector.add(null, null, 'compile options could not be read safely');
    return checks as CheckRegistry;
  }
  if (optionsProto !== Object.prototype && optionsProto !== null) {
    collector.add(null, null, 'compile options must be a plain object');
    return checks as CheckRegistry;
  }
  let optionKeys: (string | symbol)[];
  try {
    optionKeys = Reflect.ownKeys(options);
  } catch {
    collector.add(null, null, 'compile options could not be read safely');
    return checks as CheckRegistry;
  }
  const listedOptionKeys = new Set<string>();
  for (const key of optionKeys) {
    // A misspelled option key ("check" vs "checks") must not be dropped:
    // the host would believe custom predicates were registered when they were not.
    if (typeof key !== 'string' || key !== 'checks') {
      collector.add(null, null, `compile options has unknown key "${String(key)}" (known: checks)`);
    } else {
      listedOptionKeys.add(key);
    }
  }
  let optionsDescriptor: PropertyDescriptor | undefined;
  try {
    optionsDescriptor = Object.getOwnPropertyDescriptor(options, 'checks');
  } catch {
    collector.add(null, null, 'compile options.checks could not be read safely');
    return checks as CheckRegistry;
  }
  if (optionsDescriptor === undefined) {
    if (listedOptionKeys.has('checks')) {
      collector.add(null, null, 'compile options.checks must be an own data property');
    }
    return checks as CheckRegistry;
  }
  if (!('value' in optionsDescriptor)) {
    collector.add(null, null, 'compile options.checks must not be an accessor property');
    return checks as CheckRegistry;
  }
  const host = optionsDescriptor.value as unknown;
  if (host === undefined || host === null) return checks as CheckRegistry;
  if (typeof host !== 'object') {
    collector.add(null, null, 'compile options.checks must be an object');
    return checks as CheckRegistry;
  }
  let hostProto: object | null;
  try {
    hostProto = Object.getPrototypeOf(host);
  } catch {
    collector.add(null, null, 'compile options.checks could not be read safely');
    return checks as CheckRegistry;
  }
  if (hostProto !== Object.prototype && hostProto !== null) {
    collector.add(null, null, 'compile options.checks must be a plain object');
    return checks as CheckRegistry;
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(host);
  } catch {
    collector.add(null, null, 'compile options.checks could not be read safely');
    return checks as CheckRegistry;
  }
  for (const key of keys) {
    if (typeof key !== 'string') {
      collector.add(null, null, `compile options.checks has unknown key "${String(key)}" (check names must be strings)`);
      continue;
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(host, key);
    } catch {
      collector.add(null, null, 'compile options.checks could not be read safely');
      return checks as CheckRegistry;
    }
    if (descriptor === undefined) {
      collector.add(null, null, 'compile options.checks could not be read safely');
      return checks as CheckRegistry;
    }
    if (!('value' in descriptor)) {
      collector.add(null, null, `compile options.checks.${key} must not be an accessor property`);
      return checks as CheckRegistry;
    }
    // 宿主注册项是代码：非函数值装进 checks 后会让 rule.checkFn 不可调用，
    // 编译静默通过、求值期才抛 TypeError——编译边界必须 fail-closed。
    if (typeof descriptor.value !== 'function') {
      collector.add(null, null, `compile options.checks.${key} must be a function`);
      return checks as CheckRegistry;
    }
    if (Object.hasOwn(BUILTIN_CHECKS, key)) continue;
    Object.defineProperty(checks, key, {
      value: descriptor.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return checks as CheckRegistry;
}

export function compilePolicy(doc: PolicyDocument, options: CompilePolicyOptions = {}): CompiledPolicy {
  const collector = makeCollector();
  const rawDoc: unknown = doc;
  const docSnapshot = snapshotPlainRecord(rawDoc);
  if (!docSnapshot.ok) {
    collector.add(null, null, snapshotFailureMessage('policy document', docSnapshot.reason, 'must be an object'));
    throw new PolicyCompileError(collector.issues);
  }
  const document = docSnapshot.value;
  for (const key of Object.keys(document)) {
    if (!(LAYER_ORDER as readonly string[]).includes(key)) {
      collector.add(null, null, `policy document has unknown field "${key}" (closed field set: baseline, org, app, runtime)`);
    }
  }
  // 宿主注册的 check 只能「扩充」：内置项后展开占位，宿主无法以同名覆盖/移除内置谓词
  const checks: CheckRegistry = snapshotCompileChecks(options, collector);
  const rules: CompiledRule[] = [];
  const byId = new Map<string, CompiledRule>();

  for (const layer of LAYER_ORDER) {
    const layerRules = Object.hasOwn(document, layer) ? document[layer] : undefined;
    if (layerRules === undefined) continue;
    const layerSnapshot = snapshotArray(layerRules);
    if (!layerSnapshot.ok) {
      collector.add(layer, null, snapshotFailureMessage('layer', layerSnapshot.reason, 'must be an array of rules'));
      continue;
    }
    const seen = new Set<string>();
    for (const raw of layerSnapshot.value) {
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

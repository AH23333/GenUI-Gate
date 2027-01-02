import type { IRNode } from '@genui/ir';
import { checkBudget, createBudgetPropVisitor, DEFAULT_BUDGETS, type Budgets } from './budget';
import { applyFixes, type Fixer, type FixRequest } from './fix';
import { cloneJsonValueSnapshot } from './json-clone';
import { DEFAULT_LIMITS, checkLimits, type Limits } from './limits';
import { checkSchema, snapshotCatalog, type Catalog } from './schema';
import type { GateResult, Severity, TraceEntry, VerdictAction } from './types';
import { checkWhitelist } from './whitelist';

const ACTION_RANK: Record<VerdictAction, number> = {
  pass: 0,
  transform: 1,
  requireApproval: 2,
  block: 3,
};

export function aggregate(trace: TraceEntry[]): VerdictAction {
  let isArray: boolean;
  try {
    isArray = Array.isArray(trace);
  } catch {
    return 'block';
  }
  if (!isArray) return 'block';
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(trace, 'length');
  } catch {
    return 'block';
  }
  const length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return 'block';
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(trace as object);
  } catch {
    return 'block';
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
    return 'block';
  }
  if (indexCount !== length) return 'block';

  let verdict: VerdictAction = 'pass';
  for (let i = 0; i < length; i += 1) {
    let entryDescriptor: PropertyDescriptor | undefined;
    let actionDescriptor: PropertyDescriptor | undefined;
    try {
      entryDescriptor = Object.getOwnPropertyDescriptor(trace, String(i));
      if (entryDescriptor === undefined || !('value' in entryDescriptor)) return 'block';
      const entry: unknown = entryDescriptor.value;
      if (typeof entry !== 'object' || entry === null) return 'block';
      // 只读自有数据描述符：访问器/revoked Proxy 不能执行 getter，也不能 fail-open。
      actionDescriptor = Object.getOwnPropertyDescriptor(entry, 'action');
    } catch {
      return 'block';
    }
    if (actionDescriptor === undefined || !('value' in actionDescriptor)) return 'block';
    const action: unknown = actionDescriptor.value;
    // Unknown actions must not disappear via prototype lookup / NaN comparison.
    if (typeof action !== 'string' || !Object.hasOwn(ACTION_RANK, action)) return 'block';
    if (ACTION_RANK[action as VerdictAction] > ACTION_RANK[verdict]) {
      verdict = action as VerdictAction;
    }
  }
  return verdict;
}

const LEGAL_COMBOS: Record<Severity, ReadonlySet<VerdictAction>> = {
  info: new Set<VerdictAction>(['pass']),
  warn: new Set<VerdictAction>(['pass', 'transform', 'requireApproval']),
  error: new Set<VerdictAction>(['transform', 'requireApproval', 'block']),
  critical: new Set<VerdictAction>(['block']),
};

export function isValidVerdictCombo(severity: Severity, action: VerdictAction): boolean {
  if (typeof severity !== 'string' || !Object.hasOwn(LEGAL_COMBOS, severity)) return false;
  return LEGAL_COMBOS[severity].has(action);
}

export function projectVerdict(action: VerdictAction): VerdictAction {
  return action === 'transform' ? 'pass' : action;
}

/**
 * policy 阶段求值结果（v2 §6.1 级 4）：enforce/shadow 条目 + transform 请求。
 * 由 `@genui/policy` 的 `evaluatePolicy(compiled, ir)` 满足（gate 不依赖 policy 包，
 * 以回调注入保持零依赖，KAN-005）。
 */
export interface PolicyEvaluation {
  entries: TraceEntry[];
  fixRequests: FixRequest[];
}

export type PolicyEvaluator = (ir: IRNode) => PolicyEvaluation;

export interface GateOptions {
  limits?: Partial<Limits>;
  catalog?: Catalog;
  budget?: Partial<Budgets>;
  /** policy 阶段求值器（v2 §6.1 级 4），典型形态 `(ir) => evaluatePolicy(compiled, ir)` */
  policy?: PolicyEvaluator;
  /** 具名修复器表（v2 §6.4/§6.7 fix 阶段）；transform 请求引用的名字缺失时 fail-closed 降级 block */
  fixers?: Readonly<Record<string, Fixer>>;
}

/**
 * 合并默认值与宿主覆写：显式 `undefined` 的键视作未指定并回落默认值。
 * 直接对象展开会让 `{ maxDepth: undefined }` 覆盖默认上限，使比较恒为 false（fail-open）。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function mergeDefined<T extends object>(defaults: T, overrides: Partial<T> | undefined, label: string): T {
  const merged: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  if (overrides !== undefined) {
    if (!isPlainRecord(overrides)) {
      throw new RangeError(`gate options.${label} must be an object`);
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(overrides);
    } catch {
      throw new RangeError(`gate options.${label} must be a readable object`);
    }
    for (const key of keys) {
      // A typo in an override key (maxNode vs maxNodes) must not merge as a
      // silent no-op: the host would believe the gate tightened while the
      // default stayed in force (fail-open by typo).
      if (typeof key !== 'string' || !Object.hasOwn(defaults, key)) {
        throw new RangeError(
          `gate options.${label} has unknown key "${String(key)}" (known: ${Object.keys(defaults).join(', ')})`,
        );
      }
      const read = readOwnField(overrides as object, key);
      // A stateful Proxy can list an allowed override key in ownKeys and then
      // hide its descriptor: treating that as "unset" silently kept the looser
      // default limit instead of failing the tightening.
      if (!read.ok || !read.present) {
        throw new RangeError(`gate options.${label}.${key} must be an own data property`);
      }
      if (read.value !== undefined) merged[key] = read.value;
    }
  }
  return merged as T;
}

const LIMIT_KEYS: readonly (keyof Limits)[] = ['maxDepth', 'maxNodes', 'maxChildrenPerNode', 'maxPropBytes'];
const BUDGET_KEYS: readonly (keyof Budgets)[] = ['maxTextLength', 'maxListLength'];

function assertFiniteNonNegative(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`gate: ${name} must be a finite non-negative number (safe integer)`);
  }
}

function assertLimitsAndBudgets(limits: Limits, budgets: Budgets): void {
  // 非有限值（NaN/Infinity）会让 `size > limit` 恒为 false，静默关闭限制检查（fail-open）。
  for (const key of LIMIT_KEYS) assertFiniteNonNegative(`limits.${key}`, limits[key]);
  for (const key of BUDGET_KEYS) assertFiniteNonNegative(`budget.${key}`, budgets[key]);
}

interface OwnField {
  ok: boolean;
  present: boolean;
  value: unknown;
}

function readOwnField(record: object, key: string): OwnField {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { ok: true, present: false, value: undefined };
    if (!('value' in descriptor)) return { ok: false, present: true, value: undefined };
    return { ok: true, present: true, value: descriptor.value };
  } catch {
    return { ok: false, present: true, value: undefined };
  }
}

function hasOnlyArrayIndexes(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        continue;
      }
    }
    return false;
  }
  return true;
}

type SnapshotResult<T> = { ok: true; value: T } | { ok: false; detail: string };

function snapshotOwnArray(raw: unknown, label: string): SnapshotResult<unknown[]> {
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    isArray = false;
  }
  if (!isArray) return { ok: false, detail: `${label} must be an array` };
  const lengthRead = readOwnField(raw as object, 'length');
  if (
    !lengthRead.ok ||
    !lengthRead.present ||
    typeof lengthRead.value !== 'number' ||
    !Number.isSafeInteger(lengthRead.value) ||
    lengthRead.value < 0
  ) {
    return { ok: false, detail: `${label} must have a valid array length descriptor` };
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw as object);
  } catch {
    return { ok: false, detail: `${label} is not readable` };
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < lengthRead.value && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    return { ok: false, detail: `${label} must not carry extra properties` };
  }
  if (indexCount !== lengthRead.value) {
    return { ok: false, detail: `${label} must not be sparse` };
  }
  const values: unknown[] = [];
  for (let i = 0; i < lengthRead.value; i += 1) {
    const read = readOwnField(raw as object, String(i));
    if (!read.ok || !read.present) {
      return { ok: false, detail: `${label}[${i}] must be an own data property` };
    }
    values.push(read.value);
  }
  return { ok: true, value: values };
}

function cloneOwnRecord(
  raw: unknown,
  label: string,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[],
): SnapshotResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, detail: `${label} must be an object` };
  }
  let rawIsArray = false;
  try {
    rawIsArray = Array.isArray(raw);
  } catch {
    return { ok: false, detail: `${label} is not readable` };
  }
  if (rawIsArray) return { ok: false, detail: `${label} must be an object` };
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(raw);
  } catch {
    return { ok: false, detail: `${label} is not readable` };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, detail: `${label} must be a plain object` };
  }
  let recordKeys: (string | symbol)[];
  try {
    recordKeys = Reflect.ownKeys(raw);
  } catch {
    return { ok: false, detail: `${label} is not readable` };
  }
  const listedKeys = new Set<string>();
  for (const key of recordKeys) {
    // A misspelled optional field (shadowActoin) must not silently disappear
    // from the policy evaluation that the gate reports and replays.
    if (typeof key !== 'string' || (!requiredKeys.includes(key) && !optionalKeys.includes(key))) {
      return { ok: false, detail: `${label} has unknown key "${String(key)}"` };
    }
    listedKeys.add(key);
  }
  const copy: Record<string, unknown> = {};
  for (const key of requiredKeys) {
    const read = readOwnField(raw, key);
    if (!read.ok || !read.present) {
      return { ok: false, detail: `${label}.${key} must be an own data property` };
    }
    copy[key] = read.value;
  }
  for (const key of optionalKeys) {
    const read = readOwnField(raw, key);
    if (!read.ok || (!read.present && listedKeys.has(key))) {
      return { ok: false, detail: `${label}.${key} must be an own data property` };
    }
    if (read.present) copy[key] = read.value;
  }
  return { ok: true, value: copy };
}

const TRACE_REQUIRED_KEYS = ['ruleId', 'severity', 'action', 'nodePath', 'message'] as const;
const TRACE_OPTIONAL_KEYS = ['before', 'after', 'shadowAction'] as const;
const FIX_REQUEST_KEYS = ['ruleId', 'severity', 'nodePath', 'fixer', 'message'] as const;
const SEVERITY_VALUES: readonly Severity[] = ['info', 'warn', 'error', 'critical'];
const ACTION_VALUES: readonly VerdictAction[] = ['pass', 'transform', 'requireApproval', 'block'];

function validateTraceEntrySnapshot(record: Record<string, unknown>, label: string): string | null {
  for (const key of ['ruleId', 'nodePath', 'message']) {
    if (typeof record[key] !== 'string') return `${label}.${key} must be a string`;
  }
  if ((record.ruleId as string).trim() === '') {
    return `${label}.ruleId must be a non-empty string`;
  }
  if (!SEVERITY_VALUES.includes(record.severity as Severity)) {
    return `${label}.severity must be a valid severity`;
  }
  if (!ACTION_VALUES.includes(record.action as VerdictAction)) {
    return `${label}.action must be a valid VerdictAction`;
  }
  const hasShadowAction =
    Object.hasOwn(record, 'shadowAction') && record.shadowAction !== undefined;
  if (hasShadowAction) {
    if (!ACTION_VALUES.includes(record.shadowAction as VerdictAction)) {
      return `${label}.shadowAction must be a valid VerdictAction`;
    }
    if (record.action !== 'pass') {
      return `${label}.shadowAction is only valid on pass entries`;
    }
    if (
      !isValidVerdictCombo(record.severity as Severity, record.shadowAction as VerdictAction)
    ) {
      return `${label}.severity/shadowAction combination is not legal`;
    }
  } else if (
    !isValidVerdictCombo(record.severity as Severity, record.action as VerdictAction)
  ) {
    return `${label}.severity/action combination is not legal`;
  }
  // `before`/`after` are part of the TraceEntry JSON contract (v2 §6.3): a function,
  // NaN or Date smuggled in by a host evaluator would make the gate trace
  // non-serializable for every downstream consumer (audit JSON, MCP, devtools).
  // Validation happens once in the descriptor-safe snapshot below so a stateful
  // Proxy cannot pass a first view here and hand a second, invalid view to the
  // snapshot clone.
  return null;
}

function validateFixRequestSnapshot(record: Record<string, unknown>, label: string): string | null {
  for (const key of ['ruleId', 'nodePath', 'fixer', 'message']) {
    if (typeof record[key] !== 'string') return `${label}.${key} must be a string`;
    if ((record[key] as string).trim() === '') return `${label}.${key} must be a non-empty string`;
  }
  if (!SEVERITY_VALUES.includes(record.severity as Severity)) {
    return `${label}.severity must be a valid severity`;
  }
  if (record.severity !== 'warn' && record.severity !== 'error') {
    return `${label}.severity must be "warn" or "error" for a transform fix request`;
  }
  return null;
}

function policyRulePathKey(ruleId: string, nodePath: string): string {
  return JSON.stringify([ruleId, nodePath]);
}

function snapshotPolicyEvaluation(raw: unknown): SnapshotResult<PolicyEvaluation> {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, detail: 'evaluation must be an object' };
  }
  let rawIsArray = false;
  try {
    rawIsArray = Array.isArray(raw);
  } catch {
    return { ok: false, detail: 'evaluation is not readable' };
  }
  if (rawIsArray) return { ok: false, detail: 'evaluation must be an object' };
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(raw);
  } catch {
    return { ok: false, detail: 'evaluation is not readable' };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, detail: 'evaluation must be a plain object' };
  }
  let evaluationKeys: (string | symbol)[];
  try {
    evaluationKeys = Reflect.ownKeys(raw);
  } catch {
    return { ok: false, detail: 'evaluation is not readable' };
  }
  for (const key of evaluationKeys) {
    if (typeof key !== 'string' || (key !== 'entries' && key !== 'fixRequests')) {
      return { ok: false, detail: `evaluation has unknown key "${String(key)}"` };
    }
  }
  const entriesField = readOwnField(raw, 'entries');
  if (!entriesField.ok || !entriesField.present) {
    return { ok: false, detail: 'evaluation.entries must be an own data property' };
  }
  const fixRequestsField = readOwnField(raw, 'fixRequests');
  if (!fixRequestsField.ok || !fixRequestsField.present) {
    return { ok: false, detail: 'evaluation.fixRequests must be an own data property' };
  }
  const entriesArray = snapshotOwnArray(entriesField.value, 'evaluation.entries');
  if (!entriesArray.ok) return entriesArray;
  const fixRequestsArray = snapshotOwnArray(fixRequestsField.value, 'evaluation.fixRequests');
  if (!fixRequestsArray.ok) return fixRequestsArray;
  const entries: TraceEntry[] = [];
  for (let i = 0; i < entriesArray.value.length; i += 1) {
    const cloned = cloneOwnRecord(
      entriesArray.value[i],
      `evaluation.entries[${i}]`,
      TRACE_REQUIRED_KEYS,
      TRACE_OPTIONAL_KEYS,
    );
    if (!cloned.ok) return cloned;
    const fieldError = validateTraceEntrySnapshot(
      cloned.value as Record<string, unknown>,
      `evaluation.entries[${i}]`,
    );
    if (fieldError !== null) return { ok: false, detail: fieldError };
    for (const key of ['before', 'after'] as const) {
      const raw = cloned.value[key];
      if (raw === undefined) continue;
      const snapshot = cloneJsonValueSnapshot(raw, `evaluation.entries[${i}].${key}`);
      if (!snapshot.ok) return snapshot;
      cloned.value[key] = snapshot.value;
    }
    entries.push(cloned.value as unknown as TraceEntry);
  }
  const fixRequests: FixRequest[] = [];
  const seenFixRequestKeys = new Set<string>();
  for (let i = 0; i < fixRequestsArray.value.length; i += 1) {
    const cloned = cloneOwnRecord(
      fixRequestsArray.value[i],
      `evaluation.fixRequests[${i}]`,
      FIX_REQUEST_KEYS,
      [],
    );
    if (!cloned.ok) return cloned;
    const fieldError = validateFixRequestSnapshot(
      cloned.value as Record<string, unknown>,
      `evaluation.fixRequests[${i}]`,
    );
    if (fieldError !== null) return { ok: false, detail: fieldError };
    const request = cloned.value as unknown as FixRequest;
    const requestKey = policyRulePathKey(request.ruleId, request.nodePath);
    if (seenFixRequestKeys.has(requestKey)) {
      return { ok: false, detail: `evaluation.fixRequests[${i}] duplicates ruleId/nodePath` };
    }
    seenFixRequestKeys.add(requestKey);
    fixRequests.push(request);
  }
  const fixRequestKeys = new Set(fixRequests.map((request) => policyRulePathKey(request.ruleId, request.nodePath)));
  for (const entry of entries) {
    if (
      entry.shadowAction === undefined &&
      entry.action === 'transform' &&
      !fixRequestKeys.has(policyRulePathKey(entry.ruleId, entry.nodePath))
    ) {
      return { ok: false, detail: 'transform policy entry has no matching fix request' };
    }
  }
  return { ok: true, value: { entries, fixRequests } };
}

function evaluatePolicySnapshot(evaluate: PolicyEvaluator, ir: IRNode): SnapshotResult<PolicyEvaluation> {
  try {
    return snapshotPolicyEvaluation(evaluate(ir));
  } catch {
    return { ok: false, detail: 'policy evaluator threw an exception' };
  }
}

function unreadablePolicyTrace(detail: string): TraceEntry {
  return {
    ruleId: 'policy.unreadable-result',
    severity: 'critical',
    action: 'block',
    nodePath: '<root>',
    message: `policy evaluation result is unreadable (${detail})`,
  };
}

const LIMITS_STOP_RULES = new Set([
  'limits.unreadable-node',
  'limits.tree-cycle',
  'limits.node-count',
  'limits.children-count',
]);

function traceEntryKey(entry: TraceEntry): string {
  return JSON.stringify([entry.ruleId, entry.severity, entry.action, entry.nodePath, entry.message, entry.shadowAction]);
}

function appendDistinctTrace(target: TraceEntry[], additions: readonly TraceEntry[]): number {
  const seen = new Set(target.map(traceEntryKey));
  let appended = 0;
  for (const entry of additions) {
    const key = traceEntryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(entry);
    appended += 1;
  }
  return appended;
}

interface BoundaryRecheck {
  readonly trace: TraceEntry[];
  readonly hardLimit: boolean;
}

function recheckBoundariesForGate(
  ir: IRNode,
  limits: Limits,
  budgets: Budgets,
  catalog: Catalog | undefined,
): BoundaryRecheck {
  const budgetTrace: TraceEntry[] = [];
  const limitTrace = checkLimits(ir, limits, createBudgetPropVisitor(budgets, budgetTrace));
  const trace = [...limitTrace, ...budgetTrace];
  const hardLimit = limitTrace.some((entry) => LIMITS_STOP_RULES.has(entry.ruleId));
  if (!hardLimit && catalog !== undefined) {
    trace.push(...checkSchema(ir, catalog), ...checkWhitelist(ir, catalog));
  }
  return { trace, hardLimit };
}

const GATE_OPTION_KEYS: readonly (keyof GateOptions)[] = ['limits', 'catalog', 'budget', 'policy', 'fixers'];

export function gate(ir: IRNode, options: GateOptions = {}): GateResult {
  if (!isPlainRecord(options)) {
    throw new RangeError('gate options must be an object');
  }
  let optionKeys: (string | symbol)[];
  try {
    optionKeys = Reflect.ownKeys(options);
  } catch {
    throw new RangeError('gate options must be a readable object');
  }
  const listedOptionKeys = new Set<string>();
  for (const key of optionKeys) {
    // A typo at this level silently dropped a whole stage (e.g. `catalg` left
    // the whitelist/schema stage off while the host believed it was enforced).
    if (typeof key !== 'string' || !(GATE_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `gate options has unknown key "${String(key)}" (known: ${GATE_OPTION_KEYS.join(', ')})`,
      );
    }
    listedOptionKeys.add(key);
  }
  const readOption = (key: keyof GateOptions): unknown => {
    const read = readOwnField(options, key);
    if (!read.ok || (!read.present && listedOptionKeys.has(key))) {
      throw new RangeError(`gate options.${key} must be an own data property`);
    }
    return read.present ? read.value : undefined;
  };
  const limitsOption = readOption('limits');
  const budgetOption = readOption('budget');
  const catalogOption = readOption('catalog');
  const policyOption = readOption('policy');
  const fixersOption = readOption('fixers');
  if (policyOption !== undefined && typeof policyOption !== 'function') {
    throw new RangeError('gate options.policy must be a function');
  }
  if (fixersOption !== undefined && !isPlainRecord(fixersOption)) {
    throw new RangeError('gate options.fixers must be an object');
  }
  const limits: Limits = mergeDefined(DEFAULT_LIMITS, limitsOption as Partial<Limits> | undefined, 'limits');
  const budgets: Budgets = mergeDefined(DEFAULT_BUDGETS, budgetOption as Partial<Budgets> | undefined, 'budget');
  assertLimitsAndBudgets(limits, budgets);
  const inlineBudgetScan = catalogOption === undefined && policyOption === undefined;
  const budgetTrace: TraceEntry[] = [];
  const prePolicyBudgetTrace: TraceEntry[] = [];
  const visitBudgetProp = inlineBudgetScan
    ? createBudgetPropVisitor(budgets, budgetTrace)
    : policyOption !== undefined
      ? createBudgetPropVisitor(budgets, prePolicyBudgetTrace)
      : undefined;
  const trace: TraceEntry[] = checkLimits(ir, limits, visitBudgetProp);
  if (trace.some((entry) => entry.ruleId.startsWith('limits.'))) {
    if (inlineBudgetScan) trace.push(...budgetTrace);
    return { ir, verdict: 'block', trace };
  }
  const catalogSnapshot = catalogOption === undefined ? undefined : snapshotCatalog(catalogOption as Catalog);
  if (catalogSnapshot !== undefined) {
    trace.push(...checkSchema(ir, catalogSnapshot));
    trace.push(...checkWhitelist(ir, catalogSnapshot));
  }
  const prePolicyBlocking = trace.some(
    (entry) => entry.shadowAction === undefined && entry.action !== 'pass' && entry.action !== 'transform',
  );
  let workingIr = ir;
  if (policyOption !== undefined) {
    const evaluate = policyOption as PolicyEvaluator;
    const evaluationSnapshot = evaluatePolicySnapshot(evaluate, ir);
    if (!evaluationSnapshot.ok) {
      trace.push(unreadablePolicyTrace(evaluationSnapshot.detail));
      return { ir: workingIr, verdict: 'block', trace };
    }
    const evaluation = evaluationSnapshot.value;
    const initialLimitEntryKeys = new Set(
      trace.filter((entry) => entry.ruleId.startsWith('limits.')).map(traceEntryKey),
    );
    trace.push(...evaluation.entries);
    // Policy callbacks may mutate IR. Re-run the bounded limits walk after the
    // callback and collect budgets in that same pass, so an expanded DAG cannot
    // bypass maxNodes before the later policy/fix stages.
    const policyBudgetTrace: TraceEntry[] = [];
    const postPolicyLimits = checkLimits(ir, limits, createBudgetPropVisitor(budgets, policyBudgetTrace));
    const seenLimitEntries = new Set(initialLimitEntryKeys);
    for (const entry of postPolicyLimits) {
      const key = traceEntryKey(entry);
      if (!seenLimitEntries.has(key)) {
        trace.push(entry);
        seenLimitEntries.add(key);
      }
    }
    trace.push(...policyBudgetTrace);
    const prePolicyBudgetKeys = new Set(prePolicyBudgetTrace.map(traceEntryKey));
    const newPolicyBudgetTrace = policyBudgetTrace.filter(
      (entry) => entry.ruleId === 'budget.scan-budget' || !prePolicyBudgetKeys.has(traceEntryKey(entry)),
    );
    if (postPolicyLimits.length > 0 || newPolicyBudgetTrace.length > 0) {
      return { ir: workingIr, verdict: 'block', trace };
    }
    let postPolicyCatalogTrace: TraceEntry[] = [];
    if (catalogSnapshot !== undefined) {
      postPolicyCatalogTrace = [
        ...checkSchema(ir, catalogSnapshot),
        ...checkWhitelist(ir, catalogSnapshot),
      ];
      const newPostPolicyCatalogEntries = appendDistinctTrace(trace, postPolicyCatalogTrace);
      if (newPostPolicyCatalogEntries > 0) {
        return { ir: workingIr, verdict: 'block', trace };
      }
    }
    if (evaluation.fixRequests.length > 0) {
      // A fixer is only allowed to complete transform work.  If schema or
      // whitelist already blocks the pre-fix IR, or the same evaluation has an
      // enforce block/approval entry, keep the original IR so the fixer cannot
      // erase evidence or mutate the IR behind an already-blocked verdict.
      const hasNonTransformEnforcement =
        prePolicyBlocking ||
        evaluation.entries.some(
          (entry) => entry.shadowAction === undefined && entry.action !== 'pass' && entry.action !== 'transform',
        );
      if (hasNonTransformEnforcement) {
        return { ir: workingIr, verdict: aggregate(trace), trace };
      }
      const fixers = (fixersOption ?? {}) as Readonly<Record<string, Fixer>>;
      const fixResult = applyFixes(workingIr, evaluation.fixRequests, fixers, limits);
      const postFixBudgetTrace: TraceEntry[] = [];
      const postFixLimits = checkLimits(fixResult.ir, limits, createBudgetPropVisitor(budgets, postFixBudgetTrace));
      const newPostFixLimitEntries = appendDistinctTrace(trace, postFixLimits);
      const newPostFixBudgetEntries = appendDistinctTrace(trace, postFixBudgetTrace);
      if (postFixLimits.some((entry) => LIMITS_STOP_RULES.has(entry.ruleId))) {
        return { ir: workingIr, verdict: 'block', trace };
      }
      let postFixCatalogTrace: TraceEntry[] = [];
      if (catalogSnapshot !== undefined) {
        postFixCatalogTrace = [
          ...checkSchema(fixResult.ir, catalogSnapshot),
          ...checkWhitelist(fixResult.ir, catalogSnapshot),
        ];
      }
      const newPostFixCatalogEntries = catalogSnapshot === undefined ? 0 : appendDistinctTrace(trace, postFixCatalogTrace);
      if (newPostFixLimitEntries > 0 || newPostFixBudgetEntries > 0 || newPostFixCatalogEntries > 0) {
        return { ir: workingIr, verdict: 'block', trace };
      }
      // §6.4 完备性契约运行时复检：fix 后该规则不得再触发，仍触发则禁 transform
      // （降级 error+requireApproval，v2 §6.4「只能降级为 requireApproval/block」）。
      // 不完备修复的效果不得进入返回 IR（否则下一遍 gate 的规则判定漂移，违反 §15.0），
      // 故剔除后以剩余请求重跑 applyFixes；保留请求的完备性已由本次复检验证
      // （fixer 为节点级纯函数，剔除其他修复不影响保留节点的规则判定），不再二次复检。
      const recheckSnapshot = evaluatePolicySnapshot(evaluate, fixResult.ir);
      if (!recheckSnapshot.ok) {
        trace.push(unreadablePolicyTrace(`recheck: ${recheckSnapshot.detail}`));
        return { ir: workingIr, verdict: 'block', trace };
      }
      const recheck = recheckSnapshot.value;
      const recheckBoundaries = recheckBoundariesForGate(fixResult.ir, limits, budgets, catalogSnapshot);
      const newRecheckBoundaryEntries = appendDistinctTrace(trace, recheckBoundaries.trace);
      if (newRecheckBoundaryEntries > 0) {
        return { ir: workingIr, verdict: 'block', trace };
      }
      const initialPolicyEntryKeys = new Set(
        evaluation.entries
          .filter((entry) => entry.shadowAction === undefined)
          .map(traceEntryKey),
      );
      const newPostFixShadowEntries = recheck.entries.filter((entry) => entry.shadowAction !== undefined);
      appendDistinctTrace(trace, newPostFixShadowEntries);
      const newPostFixPolicyEntries = recheck.entries.filter(
        (entry) => entry.shadowAction === undefined && !initialPolicyEntryKeys.has(traceEntryKey(entry)),
      );
      if (appendDistinctTrace(trace, newPostFixPolicyEntries) > 0) {
        // A fixer must not smuggle a fresh policy violation into the returned IR.
        // Keep the pre-fix IR so the caller cannot render an unvalidated result.
        return { ir: workingIr, verdict: 'block', trace };
      }
      const stillFiring = new Set<string>();
      for (const entry of recheck.entries) {
        if (entry.shadowAction === undefined) {
          stillFiring.add(policyRulePathKey(entry.ruleId, entry.nodePath));
        }
      }
      const degradedKeys = new Set<string>();
      for (const entry of fixResult.trace) {
        if (entry.action === 'transform' && stillFiring.has(policyRulePathKey(entry.ruleId, entry.nodePath))) {
          degradedKeys.add(policyRulePathKey(entry.ruleId, entry.nodePath));
        }
      }
      if (degradedKeys.size === 0) {
        trace.push(...fixResult.trace);
        workingIr = fixResult.ir;
      } else {
        const keptRequests: FixRequest[] = [];
        for (const request of evaluation.fixRequests) {
          if (!degradedKeys.has(policyRulePathKey(request.ruleId, request.nodePath))) {
            keptRequests.push(request);
          }
        }
        const rerun = applyFixes(workingIr, keptRequests, fixers, limits);
        for (const entry of fixResult.trace) {
          if (degradedKeys.has(policyRulePathKey(entry.ruleId, entry.nodePath))) {
            trace.push({
              ruleId: entry.ruleId,
              severity: 'error',
              action: 'requireApproval',
              nodePath: entry.nodePath,
              message: `${entry.message}; fixer did not resolve the rule, transform degraded to requireApproval (v2 6.4)`,
            });
          }
        }
        trace.push(...rerun.trace);
        const rerunBudgetTrace: TraceEntry[] = [];
        const rerunLimits = checkLimits(rerun.ir, limits, createBudgetPropVisitor(budgets, rerunBudgetTrace));
        const newRerunLimitEntries = appendDistinctTrace(trace, rerunLimits);
        const newRerunBudgetEntries = appendDistinctTrace(trace, rerunBudgetTrace);
        if (rerunLimits.some((entry) => LIMITS_STOP_RULES.has(entry.ruleId))) {
          return { ir: workingIr, verdict: 'block', trace };
        }
        let newRerunCatalogEntries = 0;
        if (catalogSnapshot !== undefined) {
          newRerunCatalogEntries = appendDistinctTrace(trace, [
            ...checkSchema(rerun.ir, catalogSnapshot),
            ...checkWhitelist(rerun.ir, catalogSnapshot),
          ]);
        }
        if (newRerunLimitEntries > 0 || newRerunBudgetEntries > 0 || newRerunCatalogEntries > 0) {
          return { ir: workingIr, verdict: 'block', trace };
        }
        const rerunPolicySnapshot = evaluatePolicySnapshot(evaluate, rerun.ir);
        if (!rerunPolicySnapshot.ok) {
          trace.push(unreadablePolicyTrace('rerun: ' + rerunPolicySnapshot.detail));
          return { ir: workingIr, verdict: 'block', trace };
        }
        const rerunBoundaries = recheckBoundariesForGate(rerun.ir, limits, budgets, catalogSnapshot);
        const newRerunBoundaryEntries = appendDistinctTrace(trace, rerunBoundaries.trace);
        if (newRerunBoundaryEntries > 0) {
          return { ir: workingIr, verdict: 'block', trace };
        }
        const rerunStillFiringKeptRequests = rerunPolicySnapshot.value.entries.some(
          (entry) =>
            entry.shadowAction === undefined &&
            keptRequests.some((request) => request.ruleId === entry.ruleId && request.nodePath === entry.nodePath),
        );
        const newRerunShadowEntries = rerunPolicySnapshot.value.entries.filter(
          (entry) => entry.shadowAction !== undefined,
        );
        appendDistinctTrace(trace, newRerunShadowEntries);
        const newRerunPolicyEntries = rerunPolicySnapshot.value.entries.filter(
          (entry) => entry.shadowAction === undefined && !initialPolicyEntryKeys.has(traceEntryKey(entry)),
        );
        if (appendDistinctTrace(trace, newRerunPolicyEntries) > 0 || rerunStillFiringKeptRequests) {
          return { ir: workingIr, verdict: 'block', trace };
        }
        workingIr = rerun.ir;
      }
    }
  } else {
    trace.push(...(inlineBudgetScan ? budgetTrace : checkBudget(ir, budgets)));
  }
  return { ir: workingIr, verdict: aggregate(trace), trace };
}

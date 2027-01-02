import { isValidVerdictCombo } from '@genui/gate';
import type { GateResult, Severity, TraceEntry, VerdictAction } from '@genui/gate';
import { MAX_JSON_DEPTH, specHash } from '@genui/ir';
import { TxLedger } from '@genui/tx';
import type { IRNode, JsonValue } from '@genui/ir';
import type { TxLedgerEntry } from '@genui/tx';
import { arbitrate } from './arbitration';
import type { ArbitrationRequest, ArbitrationResult, ConfirmationPolicy } from './arbitration';
import { diffTrees } from './diff';
import type {
  AbortResult,
  AbortToken,
  CommitOptions,
  CommitResult,
  CommittedProposal,
  ProposalSessionOptions,
  RevertResult,
  SessionEvent,
  StageResult,
  StagedProposal,
} from './types';

const DEFAULT_RING_SIZE = 20;
const ACTION_RANK: Record<VerdictAction, number> = { pass: 0, transform: 1, requireApproval: 2, block: 3 };

interface ZoneState {
  locked: boolean;
  staged: StagedProposal | null;
  ring: CommittedProposal[];
  /** ring 内当前 applied 快照的下标；无快照时为 -1（v2 §10：仅 commit 边界快照） */
  cursor: number;
  inflight: AbortToken[];
}

type OwnRead =
  | { kind: 'data'; value: unknown }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

function readOwnField(record: object, key: string): OwnRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { kind: 'missing' };
    if (!('value' in descriptor)) return { kind: 'unreadable' };
    return { kind: 'data', value: descriptor.value };
  } catch {
    return { kind: 'unreadable' };
  }
}

function describeInvalidValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `<${typeof value}>`;
}

function readAbortMethod(token: unknown): ((this: AbortToken) => unknown) | null {
  if (token === null || typeof token !== 'object') return null;
  const own = readOwnField(token as object, 'abort');
  if (own.kind === 'unreadable') return null;
  if (own.kind === 'data') {
    return typeof own.value === 'function' ? (own.value as (this: AbortToken) => unknown) : null;
  }
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(token);
  } catch {
    return null;
  }
  for (let depth = 0; proto !== null && depth < 64; depth++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(proto, 'abort');
    } catch {
      return null;
    }
    if (descriptor !== undefined) {
      if (!('value' in descriptor)) return null;
      return typeof descriptor.value === 'function'
        ? (descriptor.value as (this: AbortToken) => unknown)
        : null;
    }
    try {
      proto = Object.getPrototypeOf(proto);
    } catch {
      return null;
    }
  }
  return null;
}

function snapshotArbitrationRequest(request: unknown): ArbitrationRequest {
  if (request === undefined) return {};
  if (request === null || typeof request !== 'object') {
    throw new RangeError('arbitration request must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(request);
  } catch {
    throw new RangeError('arbitration request must be an object');
  }
  if (isArray) throw new RangeError('arbitration request must be an object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(request);
  } catch {
    throw new RangeError('arbitration request must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('arbitration request must be a plain object');
  }
  let requestKeys: (string | symbol)[];
  try {
    requestKeys = Reflect.ownKeys(request);
  } catch {
    throw new RangeError('arbitration request must be a readable object');
  }
  const listedRequestKeys = new Set<string>();
  for (const key of requestKeys) {
    // userLock is tolerated-but-ignored because session lock state is authoritative;
    // any other unknown key (userPrefernce) must not silently fall back to defaults.
    if (
      typeof key !== 'string' ||
      (key !== 'userPreference' &&
        key !== 'platformPolicy' &&
        key !== 'agentRequest' &&
        key !== 'userLock')
    ) {
      throw new RangeError(`arbitration request has unknown key "${String(key)}" (known: userPreference, platformPolicy, agentRequest)`);
    }
    listedRequestKeys.add(key);
  }
  const snapshot: {
    userPreference?: ConfirmationPolicy;
    platformPolicy?: ConfirmationPolicy;
    agentRequest?: ConfirmationPolicy;
  } = {};
  for (const key of ['userPreference', 'platformPolicy', 'agentRequest'] as const) {
    const read = readOwnField(request, key);
    if (
      read.kind === 'unreadable' ||
      (read.kind === 'missing' && listedRequestKeys.has(key))
    ) {
      throw new RangeError(`arbitration request.${key} must be an own data property`);
    }
    if (read.kind === 'data' && read.value !== undefined) {
      snapshot[key] = read.value as ConfirmationPolicy;
    }
  }
  return snapshot;
}

const TRACE_REQUIRED_KEYS = ['ruleId', 'severity', 'action', 'nodePath', 'message'] as const;
const TRACE_OPTIONAL_KEYS = ['before', 'after', 'shadowAction'] as const;
const SEVERITY_VALUES: readonly Severity[] = ['info', 'warn', 'error', 'critical'];
const ACTION_VALUES: readonly VerdictAction[] = ['pass', 'transform', 'requireApproval', 'block'];

function assertDenseArrayIndexes(value: object, length: number, label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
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
  // Sparse arrays would make the indexed snapshot loop scan length entries,
  // letting a Proxy fake descriptors for a huge advertised length.
  if (indexCount !== length) {
    throw new RangeError(`${label} must not be sparse`);
  }
}


function snapshotTraceJson(
  value: unknown,
  label: string,
  depth = 0,
  active = new Set<object>(),
): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label} must be a JSON value`);
    return value;
  }
  if (typeof value !== 'object') throw new RangeError(`${label} must be a JSON value`);
  if (depth >= MAX_JSON_DEPTH) throw new RangeError(`${label} exceeds the JSON depth limit`);
  if (active.has(value)) throw new RangeError(`${label} contains a cycle`);
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  active.add(value);
  try {
    if (isArray) {
      const lengthRead = readOwnField(value as object, 'length');
      if (
        lengthRead.kind !== 'data' ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        throw new RangeError(`${label} must be a readable array`);
      }
      assertDenseArrayIndexes(value as object, lengthRead.value, label);
      const out: JsonValue[] = [];
      for (let i = 0; i < lengthRead.value; i++) {
        const read = readOwnField(value as object, String(i));
        if (read.kind !== 'data') throw new RangeError(`${label}[${i}] must be an own data property`);
        out.push(snapshotTraceJson(read.value, `${label}[${i}]`, depth + 1, active));
      }
      return out;
    }
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      throw new RangeError(`${label} is not readable`);
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError(`${label} must be a JSON value`);
    }
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(value as object);
    } catch {
      throw new RangeError(`${label} is not readable`);
    }
    for (const key of ownKeys) {
      if (typeof key !== 'string') throw new RangeError(`${label} must be a JSON value`);
    }
    const entries: { key: string; value: unknown }[] = [];
    for (const key of ownKeys as string[]) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value as object, key);
      } catch {
        throw new RangeError(`${label} keys are not readable`);
      }
      if (descriptor === undefined) {
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
      if (!('value' in descriptor)) {
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
      entries.push({ key, value: descriptor.value });
    }
    const out: Record<string, JsonValue> = {};
    for (const entry of entries) {
      const { key } = entry;
      Object.defineProperty(out, key, {
        value: snapshotTraceJson(entry.value, `${label}.${key}`, depth + 1, active),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    active.delete(value);
  }
}

/**
 * canonicalize()/specHash() ignore hidden non-enumerable object fields, while
 * gate, policy and diffTrees inspect them. Rejecting hidden fields before
 * staging keeps irPrimeHash bound to every field the other stages can observe.
 */
function assertNoHiddenIrOwnFields(
  value: unknown,
  label: string,
  depth = 0,
  active = new Set<object>(),
): void {
  if (value === null || typeof value !== 'object') return;
  if (depth > 256) throw new RangeError(`${label} nesting exceeds limit`);
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (active.has(value)) throw new RangeError(`${label} must not contain cycles`);
  active.add(value);
  try {
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(value);
    } catch {
      throw new RangeError(`${label} is not readable`);
    }
    for (const key of ownKeys) {
      if (isArray && key === 'length') continue;
      if (typeof key !== 'string') {
        throw new RangeError(`${label} must not carry symbol keys`);
      }
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        throw new RangeError(`${label}.${key} is not readable`);
      }
      if (descriptor === undefined) {
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
      if (!descriptor.enumerable) {
        throw new RangeError(`${label}.${key} must not be non-enumerable`);
      }
      if (!('value' in descriptor)) {
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
      assertNoHiddenIrOwnFields(descriptor.value, `${label}.${key}`, depth + 1, active);
    }
  } finally {
    active.delete(value);
  }
}

function freezeTraceJson<T extends JsonValue>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const record = value as unknown as Record<string, JsonValue>;
    for (const key of Object.keys(record)) freezeTraceJson(record[key]!);
    Object.freeze(value);
  }
  return value;
}

function freezeTraceEntry(entry: TraceEntry): TraceEntry {
  if (entry.before !== undefined) freezeTraceJson(entry.before);
  if (entry.after !== undefined) freezeTraceJson(entry.after);
  return Object.freeze(entry);
}

function validateTraceEntry(raw: unknown, label: string): TraceEntry {
  if (raw === null || typeof raw !== 'object') {
    throw new RangeError(`${label} must be an object`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (isArray) throw new RangeError(`${label} must be an object`);
  let entryProto: object | null;
  try {
    entryProto = Object.getPrototypeOf(raw);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (entryProto !== Object.prototype && entryProto !== null) {
    throw new RangeError(`${label} must be a plain object`);
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  const listedTraceKeys = new Set<string>();
  for (const key of keys) {
    if (
      typeof key !== 'string' ||
      (!(TRACE_REQUIRED_KEYS as readonly string[]).includes(key) &&
        !(TRACE_OPTIONAL_KEYS as readonly string[]).includes(key))
    ) {
      throw new RangeError(`${label} has unknown key "${String(key)}"`);
    }
    listedTraceKeys.add(key);
  }
  const copy: Record<string, unknown> = {};
  for (const key of TRACE_REQUIRED_KEYS) {
    const read = readOwnField(raw, key);
    if (read.kind !== 'data') {
      throw new RangeError(`${label}.${key} must be an own data property`);
    }
    copy[key] = read.value;
  }
  for (const key of TRACE_OPTIONAL_KEYS) {
    const read = readOwnField(raw, key);
    if (
      read.kind === 'unreadable' ||
      (read.kind === 'missing' && listedTraceKeys.has(key))
    ) {
      throw new RangeError(`${label}.${key} must be an own data property`);
    }
    if (read.kind === 'data' && read.value !== undefined) copy[key] = read.value;
  }
  for (const key of ['ruleId', 'nodePath', 'message'] as const) {
    if (typeof copy[key] !== 'string') {
      throw new RangeError(`${label}.${key} must be a string`);
    }
  }
  if ((copy.ruleId as string).trim() === '') {
    throw new RangeError(`${label}.ruleId must be a non-empty string`);
  }
  if (!SEVERITY_VALUES.includes(copy.severity as Severity)) {
    throw new RangeError(`${label}.severity must be a valid severity`);
  }
  if (!ACTION_VALUES.includes(copy.action as VerdictAction)) {
    throw new RangeError(`${label}.action must be a valid VerdictAction`);
  }
  if (Object.hasOwn(copy, 'shadowAction')) {
    if (!ACTION_VALUES.includes(copy.shadowAction as VerdictAction)) {
      throw new RangeError(`${label}.shadowAction must be a valid VerdictAction`);
    }
    if (copy.action !== 'pass') {
      throw new RangeError(`${label}.shadowAction is only valid on pass entries`);
    }
    if (!isValidVerdictCombo(copy.severity as Severity, copy.shadowAction as VerdictAction)) {
      throw new RangeError(`${label}.severity/shadowAction combination is not legal`);
    }
  } else if (!isValidVerdictCombo(copy.severity as Severity, copy.action as VerdictAction)) {
    throw new RangeError(`${label}.severity/action combination is not legal`);
  }
  for (const key of ['before', 'after'] as const) {
    if (Object.hasOwn(copy, key)) {
      copy[key] = snapshotTraceJson(copy[key], `${label}.${key}`);
    }
  }
  return freezeTraceEntry({
    ruleId: copy.ruleId as string,
    severity: copy.severity as Severity,
    action: copy.action as VerdictAction,
    nodePath: copy.nodePath as string,
    message: copy.message as string,
    ...(Object.hasOwn(copy, 'shadowAction')
      ? { shadowAction: copy.shadowAction as VerdictAction }
      : {}),
    ...(Object.hasOwn(copy, 'before') ? { before: copy.before as JsonValue } : {}),
    ...(Object.hasOwn(copy, 'after') ? { after: copy.after as JsonValue } : {}),
  });
}

function snapshotTraceEntries(raw: unknown): TraceEntry[] {
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    isArray = false;
  }
  if (!isArray) {
    throw new RangeError('gateResult.trace must be an array');
  }
  const lengthRead = readOwnField(raw as object, 'length');
  if (
    lengthRead.kind !== 'data' ||
    typeof lengthRead.value !== 'number' ||
    !Number.isSafeInteger(lengthRead.value) ||
    lengthRead.value < 0
  ) {
    throw new RangeError('gateResult.trace must have a valid array length');
  }
  assertDenseArrayIndexes(raw as object, lengthRead.value, 'gateResult.trace');
  const trace: TraceEntry[] = [];
  for (let i = 0; i < lengthRead.value; i++) {
    const read = readOwnField(raw as object, String(i));
    if (read.kind !== 'data') {
      throw new RangeError('gateResult.trace entries must be own data properties');
    }
    trace.push(validateTraceEntry(read.value, `gateResult.trace[${i}]`));
  }
  return trace;
}

const GATE_RESULT_KEYS = ['ir', 'verdict', 'trace'] as const;

function assertGateResultShape(gateResult: unknown): void {
  if (gateResult === null || typeof gateResult !== 'object') {
    throw new RangeError('gateResult must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(gateResult);
  } catch {
    throw new RangeError('gateResult must be an object');
  }
  if (isArray) throw new RangeError('gateResult must be an object');
  let gateProto: object | null;
  try {
    gateProto = Object.getPrototypeOf(gateResult);
  } catch {
    throw new RangeError('gateResult is not readable');
  }
  if (gateProto !== Object.prototype && gateProto !== null) {
    throw new RangeError('gateResult must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(gateResult);
  } catch {
    throw new RangeError('gateResult keys are not readable');
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !(GATE_RESULT_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `gateResult has unknown key "${String(key)}" (known: ${GATE_RESULT_KEYS.join(', ')})`,
      );
    }
  }
}

/** 仲裁轨迹 → gate TraceEntry（v2 §9.2「结果进 trace」：统一由 trace 渲染，禁 LLM 解释） */
function arbitrationTraceEntries(zone: string, arbitration: ArbitrationResult): TraceEntry[] {
  return arbitration.trace.map(
    (entry): TraceEntry => ({
      ruleId: `arbitration.${entry.level}`,
      severity: 'info',
      action: entry.outcome === 'deny' ? 'block' : 'pass',
      nodePath: '<root>',
      message: `zone "${zone}": ${entry.detail} [level=${entry.level} outcome=${entry.outcome}]`,
    }),
  );
}

function assertZone(zone: string): void {
  if (typeof zone !== 'string' || zone.trim() === '') {
    throw new RangeError('zone must be a non-empty string');
  }
  if (zone.trim() === '*') {
    // SessionMetrics 保留 '*' 作为全局聚合标签；在这里提前拒绝，避免事件发出后
    // 观察者拒绝导致 session 状态已变更而调用方看到异常（半落定）。
    throw new RangeError('zone "*" is reserved for the global aggregate report');
  }
}

/**
 * 提案状态机（v2 §9.1，单写者语义）：
 *
 * ```
 * proposal ──stage──► staged(preview) ──commit──► applied ──► superseded | reverted
 *                          │ abort
 *                          ▼
 *                       aborted（新提案到达 → 旧提案 aborted）
 * ```
 *
 * - 同一 zone 同时至多一个 staged（新 stage 使旧 staged aborted——写冲突在状态机层面消除）；
 * - 两阶段提交：stage 收 gate 结果生成 IR′ + diff，commit 落快照并应用；
 *   **预览与 commit 消费同一个 IR′ 对象**（本类不做任何再计算/再校验）；
 * - 快照仅 commit 边界、环形 N=20、带 irPrimeHash 防投毒（v2 §10）；
 * - commit 确认把门（fail-closed）：verdict requireApproval 或 confirmation
 *   user-confirm 时必须显式 confirmed: true；
 * - 确定性：全局单调 seq 计数（`p${seq}`），无时钟无随机；同一操作序列恒得同一状态。
 */
export class ProposalSession {
  private readonly ringSize: number;
  private readonly onEvent?: (event: SessionEvent) => void;
  /** 取证账本（方向清单⑤）：forensic 开启时每个迁移事件追加进哈希链；未开启 null */
  private readonly forensic: TxLedger | null;
  private readonly zones = new Map<string, ZoneState>();
  private nextSeq = 1;

  constructor(options: ProposalSessionOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new RangeError('ProposalSession options must be an object');
    }
    let isArrayOptions = false;
    try {
      isArrayOptions = Array.isArray(options);
    } catch {
      throw new RangeError('ProposalSession options must be an object');
    }
    if (isArrayOptions) throw new RangeError('ProposalSession options must be an object');
    let optionsProto: object | null;
    try {
      optionsProto = Object.getPrototypeOf(options);
    } catch {
      throw new RangeError('ProposalSession options must be an object');
    }
    if (optionsProto !== Object.prototype && optionsProto !== null) {
      throw new RangeError('ProposalSession options must be a plain object');
    }
    let optionKeys: (string | symbol)[];
    try {
      optionKeys = Reflect.ownKeys(options);
    } catch {
      throw new RangeError('ProposalSession options keys are not readable');
    }
    const knownOptionKeys = ['ringSize', 'onEvent', 'forensic'];
    const listedOptionKeys = new Set<string>();
    for (const key of optionKeys) {
      // A typo in an option key (forensik vs forensic, ringSiz vs ringSize) must
      // not be ignored: the forensic ledger would silently stay disabled.
      if (typeof key !== 'string' || !knownOptionKeys.includes(key)) {
        throw new RangeError(
          `ProposalSession options has unknown key "${String(key)}" (known: ${knownOptionKeys.join(', ')})`,
        );
      }
      listedOptionKeys.add(key);
    }
    const ringRead = readOwnField(options, 'ringSize');
    if (ringRead.kind === 'unreadable' || (ringRead.kind === 'missing' && listedOptionKeys.has('ringSize'))) {
      throw new RangeError('options.ringSize must be an own data property');
    }
    const ringSize =
      ringRead.kind === 'data' && ringRead.value !== undefined ? ringRead.value : DEFAULT_RING_SIZE;
    if (typeof ringSize !== 'number' || !Number.isSafeInteger(ringSize) || ringSize < 1) {
      throw new RangeError(`ringSize must be a positive safe integer, got ${describeInvalidValue(ringSize)}`);
    }
    const onEventRead = readOwnField(options, 'onEvent');
    if (onEventRead.kind === 'unreadable' || (onEventRead.kind === 'missing' && listedOptionKeys.has('onEvent'))) {
      throw new RangeError('options.onEvent must be an own data property');
    }
    const forensicRead = readOwnField(options, 'forensic');
    if (
      forensicRead.kind === 'unreadable' ||
      (forensicRead.kind === 'missing' && listedOptionKeys.has('forensic'))
    ) {
      throw new RangeError('options.forensic must be an own data property');
    }
    const forensicValue = forensicRead.kind === 'data' ? forensicRead.value : undefined;
    if (forensicValue !== undefined && typeof forensicValue !== 'boolean') {
      // 取证账本是事故复盘的权威来源：'true'/1 之类的真值被静默降级成 false
      // 会让宿主以为在记账、实际不落链（审计面 fail-open），故显式拒绝。
      throw new RangeError('options.forensic must be a boolean when provided');
    }
    this.ringSize = ringSize;
    const onEventValue = onEventRead.kind === 'data' ? onEventRead.value : undefined;
    if (onEventValue !== undefined && typeof onEventValue !== 'function') {
      throw new RangeError('options.onEvent must be a function when provided');
    }
    this.onEvent = onEventValue as ProposalSessionOptions['onEvent'];
    this.forensic = forensicValue === true ? new TxLedger() : null;
  }

  /**
   * 取证账本导出（方向清单⑤）：forensic 未启用返回 null；启用返回全链副本
   * （空链为 []）。每条 entry = { seq, kind, payload(完整事件), prevHash, hash }，
   * `@genui/tx` 的 verifyChain / inspectLedger 离线验证，`@genui/attest` 的
   * signLedgerAnchor 对 tip 签名锚定生产者身份。返回副本——调用方变异不影响会话。
   */
  forensicLedger(): readonly TxLedgerEntry[] | null {
    return this.forensic === null ? null : this.forensic.getEntries();
  }

  stage(zone: string, gateResult: GateResult, request: ArbitrationRequest = {}): StageResult {
    assertZone(zone);
    const requestSnapshot = snapshotArbitrationRequest(request);
    assertGateResultShape(gateResult);
    let verdict: unknown = undefined;
    if (gateResult !== null && typeof gateResult === 'object') {
      const verdictRead = readOwnField(gateResult, 'verdict');
      if (verdictRead.kind === 'unreadable') {
        throw new RangeError('gateResult.verdict must be an own data property');
      }
      if (verdictRead.kind === 'data') verdict = verdictRead.value;
    }
    if (verdict !== 'pass' && verdict !== 'transform' && verdict !== 'requireApproval' && verdict !== 'block') {
      // 未知 verdict 不能落到「既非 block 也非 requireApproval」的默认分支：
      // 拼写错误（如 'REQUIRE_APPROVAL'）会绕过 commit 的确认把门。
      throw new RangeError(`gateResult.verdict must be pass, transform, requireApproval, or block; got ${describeInvalidValue(verdict)}`);
    }
    // 只读当前 zone 状态并完成仲裁：非法 gateResult 必须在注册未知 zone 前失败，
    // 且锁定时仍要拒绝非法 verdict，不能先短路成 denied-user-lock。
    const existingState = this.zones.get(zone);
    // Session 锁状态后置展开 = 权威来源：宿主无法经 request 覆盖 lock（防御性，TS 类型已挡、JS 宿主也挡）
    const arbitration = arbitrate({ ...requestSnapshot, userLock: existingState?.locked === true });

    if (!arbitration.allowed) {
      this.emit({ kind: 'stage-denied', zone, reason: 'user-lock', seq: this.nextSeq });
      return { status: 'denied-user-lock', proposal: null, abortedPreviousId: null, arbitration };
    }
    if (verdict === 'block') {
      // 正常的 blocked 拒绝仍保留旧有可观察语义：该 zone 在 getZones 中注册。
      this.zoneState(zone);
      this.emit({ kind: 'stage-denied', zone, reason: 'blocked', seq: this.nextSeq });
      return { status: 'denied-blocked', proposal: null, abortedPreviousId: null, arbitration };
    }
    const irRead = readOwnField(gateResult as object, 'ir');
    if (irRead.kind === 'unreadable') {
      throw new RangeError('gateResult.ir must be an own data property');
    }
    const irPrime = (irRead.kind === 'data' ? irRead.value : undefined) as IRNode;
    const traceRead = readOwnField(gateResult as object, 'trace');
    if (traceRead.kind === 'unreadable') {
      throw new RangeError('gateResult.trace must be an own data property');
    }
    const baseTrace = snapshotTraceEntries(traceRead.kind === 'data' ? traceRead.value : undefined);
    for (const entry of baseTrace) {
      if (ACTION_RANK[entry.action] > ACTION_RANK[verdict]) {
        throw new RangeError(`gateResult.trace action "${entry.action}" is stronger than verdict "${verdict}"`);
      }
    }

    // 单写者：同 zone 至多一个 staged——新提案到达 → 旧提案 aborted（v2 §9.1）。
    // 先完成所有可失败计算（specHash/diffTrees/事件组装），再改状态并发事件：
    // 否则非法 gateResult（非 JSON IR / 畸形 IR 形状）抛错时已经发出 staged-aborted
    // 且旧 staged 仍在，状态机与事件流/取证账本不一致。
    const baseline = existingState === undefined ? null : (this.currentApplied(existingState)?.irPrime ?? null);
    assertNoHiddenIrOwnFields(irPrime, 'gateResult.ir');
    const irPrimeHash = specHash(irPrime);
    const diff = diffTrees(baseline, irPrime);
    const trace = Object.freeze(
      [...baseTrace, ...arbitrationTraceEntries(zone, arbitration)].map(freezeTraceEntry),
    );
    const seq = this.nextSeq;
    // 顶层冻结：确认把门与快照字段是安全边界，调用方拿到 stage/commit 返回值
    // 或 getStaged/getApplied 引用后不得篡改 verdict/confirmation/committedSeq
    // （嵌套 irPrime/diff 仍保持共享与既有编辑能力，这里只锁结构字段）。
    const proposal: StagedProposal = Object.freeze({
      id: `p${seq}`,
      zone,
      seq,
      irPrime,
      irPrimeHash,
      verdict,
      trace,
      arbitration,
      confirmation: arbitration.confirmation,
      diff,
    });
    const state = existingState ?? this.zoneState(zone);
    const abortedPrevious = state.staged;
    const abortedPreviousId = abortedPrevious?.id ?? null;
    if (abortedPrevious !== null) {
      // 先摘除旧 staged 再发事件：onEvent 观察者抛错时，事件流已记录旧提案 aborted，
      // 状态也必须同步清空，否则重试会重复发 staged-aborted 且旧提案仍可 commit。
      state.staged = null;
      this.emit({
        kind: 'staged-aborted',
        zone,
        proposalId: abortedPrevious.id,
        reason: 'superseded-by-newer',
        seq: this.nextSeq,
      });
    }
    this.nextSeq += 1;
    state.staged = proposal;
    this.emit({ kind: 'staged', zone, proposalId: proposal.id, seq, verdict: proposal.verdict });
    return { status: 'staged', proposal, abortedPreviousId, arbitration };
  }

  commit(zone: string, options: CommitOptions = {}): CommitResult {
    assertZone(zone);
    if (options === null || typeof options !== 'object') {
      throw new RangeError('commit options must be an object');
    }
    let isArrayOptions = false;
    try {
      isArrayOptions = Array.isArray(options);
    } catch {
      throw new RangeError('commit options must be an object');
    }
    if (isArrayOptions) throw new RangeError('commit options must be an object');
    let commitOptionsProto: object | null;
    try {
      commitOptionsProto = Object.getPrototypeOf(options);
    } catch {
      throw new RangeError('commit options must be an object');
    }
    if (commitOptionsProto !== Object.prototype && commitOptionsProto !== null) {
      throw new RangeError('commit options must be a plain object');
    }
    let commitOptionKeys: (string | symbol)[];
    try {
      commitOptionKeys = Reflect.ownKeys(options);
    } catch {
      throw new RangeError('commit options keys are not readable');
    }
    const knownCommitOptionKeys = ['confirmed', 'focusHint'];
    const listedCommitOptionKeys = new Set<string>();
    for (const key of commitOptionKeys) {
      // A misspelled commit option ("confirm", "focusHints") must fail loud:
      // silently ignoring it turned the call into an unconfirmed commit attempt.
      if (typeof key !== 'string' || !knownCommitOptionKeys.includes(key)) {
        throw new RangeError(
          `commit options has unknown key "${String(key)}" (known: ${knownCommitOptionKeys.join(', ')})`,
        );
      }
      listedCommitOptionKeys.add(key);
    }
    const confirmedRead = readOwnField(options, 'confirmed');
    if (
      confirmedRead.kind === 'unreadable' ||
      (confirmedRead.kind === 'missing' && listedCommitOptionKeys.has('confirmed'))
    ) {
      throw new RangeError('commit options.confirmed must be an own data property');
    }
    const confirmedValue = confirmedRead.kind === 'data' ? confirmedRead.value : undefined;
    if (confirmedValue !== undefined && typeof confirmedValue !== 'boolean') {
      throw new RangeError('commit options.confirmed must be a boolean when provided');
    }
    const confirmed = confirmedValue === true;
    const focusRead = readOwnField(options, 'focusHint');
    if (
      focusRead.kind === 'unreadable' ||
      (focusRead.kind === 'missing' && listedCommitOptionKeys.has('focusHint'))
    ) {
      throw new RangeError('commit options.focusHint must be an own data property');
    }
    const focusValue = focusRead.kind === 'data' ? focusRead.value : undefined;
    if (focusValue !== undefined && focusValue !== null && typeof focusValue !== 'string') {
      throw new RangeError('commit options.focusHint must be a string when provided');
    }
    if (typeof focusValue === 'string' && focusValue.trim() === '') {
      throw new RangeError('commit options.focusHint must be a non-empty string when provided');
    }
    const focusHint = typeof focusValue === 'string' ? focusValue : null;

    const state = this.zoneState(zone);
    const staged = state.staged;
    if (staged === null) {
      return { status: 'no-staged', proposal: null, supersededId: null };
    }
    // fail-closed 确认把门：gate 要求审批（requireApproval）或仲裁策略为 user-confirm 时，
    // 必须显式 confirmed: true（低风险 auto/never 直接放行）
    const needsConfirmation = staged.verdict === 'requireApproval' || staged.confirmation === 'user-confirm';
    if (needsConfirmation && !confirmed) {
      return { status: 'confirmation-required', proposal: null, supersededId: null };
    }

    const previous = this.currentApplied(state);
    const committedSeq = this.nextSeq;
    this.nextSeq += 1;
    const committed: CommittedProposal = Object.freeze({
      ...staged,
      committedSeq,
      focusHint,
      inflightCount: state.inflight.length,
    });

    // 仅 commit 边界落快照：截断 cursor 之后的重做尾巴，追加，超容量逐出最旧（环形 N）
    state.ring.length = state.cursor + 1;
    state.ring.push(committed);
    const evicted = state.ring.length > this.ringSize ? state.ring.shift()! : null;
    state.cursor = state.ring.length - 1;
    state.staged = null;

    // 状态先落定再发事件：snapshot-evicted 的 onEvent 抛错时不能留下
    // 「ring 已逐出/已推入新快照，但 staged 未清、cursor 未更新」的半提交状态。
    if (evicted !== null) {
      this.emit({ kind: 'snapshot-evicted', zone, proposalId: evicted.id });
    }

    const supersededId = previous?.id ?? null;
    this.emit({
      kind: 'committed',
      zone,
      proposalId: committed.id,
      committedSeq,
      supersededId,
      userConfirmed: confirmed,
    });
    return { status: 'committed', proposal: committed, supersededId };
  }

  abort(zone: string): AbortResult {
    assertZone(zone);
    const state = this.zoneState(zone);
    const staged = state.staged;
    if (staged === null) {
      return { status: 'no-staged', abortedId: null };
    }
    state.staged = null;
    this.emit({
      kind: 'staged-aborted',
      zone,
      proposalId: staged.id,
      reason: 'user-abort',
      seq: this.nextSeq,
    });
    return { status: 'aborted', abortedId: staged.id };
  }

  revert(zone: string, steps = 1): RevertResult {
    assertZone(zone);
    if (!Number.isSafeInteger(steps) || steps < 1) {
      throw new RangeError(`steps must be a positive integer, got ${describeInvalidValue(steps)}`);
    }
    const state = this.zoneState(zone);
    const targetIndex = state.cursor - steps;
    if (targetIndex < 0) {
      this.emit({ kind: 'revert-failed', zone, reason: 'no-snapshot', steps });
      return { status: 'no-snapshot', snapshot: null, revertedProposalId: null, cancelledInflight: 0 };
    }
    const target = state.ring[targetIndex]!;

    // 防投毒（v2 §10）：恢复前校验 irPrimeHash，不匹配即丢弃该快照（本条移出环形）。
    // 被投毒的 irPrime 可能含非 JSON 值（NaN/函数/循环引用），specHash 会抛
    // CanonicalizationError——同样按损坏快照 fail-closed 处理，不能让 revert 崩掉。
    let intact: boolean;
    try {
      intact = specHash(target.irPrime) === target.irPrimeHash;
    } catch {
      intact = false;
    }
    if (!intact) {
      state.ring.splice(targetIndex, 1);
      state.cursor -= 1;
      this.emit({ kind: 'revert-failed', zone, reason: 'snapshot-corrupted', steps });
      return { status: 'snapshot-corrupted', snapshot: null, revertedProposalId: null, cancelledInflight: 0 };
    }

    // 回滚执行序（v2 §10）：取消 inflight → 恢复 IR′（焦点恢复 best-effort：focusHint 随快照返还，宿主执行）
    // A staged preview is based on the old cursor. Reverting while it is
    // alive would leave session state and the adapter replay source diverged,
    // so abort it before moving the cursor.
    const staged = state.staged;
    if (staged !== null) {
      state.staged = null;
      this.emit({
        kind: 'staged-aborted',
        zone,
        proposalId: staged.id,
        reason: 'reverted',
        seq: this.nextSeq,
      });
    }

    const cancelledInflight = this.cancelInflight(state);
    const reverted = state.ring[state.cursor]!;
    state.cursor = targetIndex;
    this.emit({
      kind: 'reverted',
      zone,
      restoredProposalId: target.id,
      revertedProposalId: reverted.id,
      steps,
      cancelledInflight,
    });
    return { status: 'reverted', snapshot: target, revertedProposalId: reverted.id, cancelledInflight };
  }

  lockZone(zone: string): void {
    assertZone(zone);
    const state = this.zoneState(zone);
    if (state.locked) return;
    state.locked = true;
    const abortedStagedId = state.staged?.id ?? null;
    if (state.staged !== null) {
      // 与 stage 同纪律：先清空 staged 再回调观察者。观察者抛错时若仍保留旧 staged，
      // commit 会绕过 lock（commit 不查 locked）把已声明 zone-locked 的旧预览应用出去。
      state.staged = null;
      this.emit({
        kind: 'staged-aborted',
        zone,
        proposalId: abortedStagedId!,
        reason: 'zone-locked',
        seq: this.nextSeq,
      });
    }
    this.emit({ kind: 'zone-locked', zone, abortedStagedId });
  }

  unlockZone(zone: string): void {
    assertZone(zone);
    const state = this.zoneState(zone);
    if (!state.locked) return;
    state.locked = false;
    this.emit({ kind: 'zone-unlocked', zone });
  }

  /** 注册进行中请求（v2 §10）：回滚即取消；未注册的存量请求不承诺取消 */
  registerInflight(zone: string, token: AbortToken): void {
    assertZone(zone);
    const abort = readAbortMethod(token);
    if (abort === null) {
      throw new RangeError('inflight token must expose an abort() function');
    }
    this.zoneState(zone).inflight.push({
      abort: () => {
        abort.call(token);
      },
    });
  }

  getStaged(zone: string): StagedProposal | null {
    return this.readZone(zone)?.staged ?? null;
  }

  getApplied(zone: string): CommittedProposal | null {
    const state = this.readZone(zone);
    return state === undefined ? null : this.currentApplied(state);
  }

  /**
   * 全量快照历史（时间旅行调试器消费面，commit 序最旧→最新）：
   * - 含 cursor 之后的重做尾巴（revert 只移 cursor 不剪 ring）——完整时间线；
   * - 返回数组副本（快照对象本身不可变），外部修改不影响 ring；
   * - 无 commit 的 zone 返回空数组；applied 下标 = getRevertDepth()（cursor 即 applied 下标）。
   */
  getHistory(zone: string): readonly CommittedProposal[] {
    const state = this.readZone(zone);
    return state === undefined ? [] : [...state.ring];
  }

  /** 可回滚深度（cursor）：再深即 no-snapshot */
  getRevertDepth(zone: string): number {
    const state = this.readZone(zone);
    if (state === undefined || state.cursor < 0) return 0;
    return state.cursor;
  }

  isZoneLocked(zone: string): boolean {
    return this.readZone(zone)?.locked ?? false;
  }

  /** 全部 zone 名，按字典序（确定性） */
  getZones(): string[] {
    return [...this.zones.keys()].sort();
  }

  /** 只读查询：校验 zone 名但不注册未知 zone，避免读操作污染 getZones。 */
  private readZone(zone: string): ZoneState | undefined {
    assertZone(zone);
    return this.zones.get(zone);
  }

  private zoneState(zone: string): ZoneState {
    let state = this.zones.get(zone);
    if (state === undefined) {
      state = { locked: false, staged: null, ring: [], cursor: -1, inflight: [] };
      this.zones.set(zone, state);
    }
    return state;
  }

  private currentApplied(state: ZoneState): CommittedProposal | null {
    return state.cursor < 0 ? null : state.ring[state.cursor]!;
  }

  private cancelInflight(state: ZoneState): number {
    const tokens = state.inflight;
    state.inflight = [];
    // Best-effort: a hostile/failing abort() must not block the rollback or
    // leave the remaining in-flight requests uncancelled.
    for (const token of tokens) {
      try {
        token.abort();
      } catch {
        // Keep cancelling the rest; rollback proceeds regardless.
      }
    }
    return tokens.length;
  }

  private emit(event: SessionEvent): void {
    // 取证先于观察（方向清单⑤）：事件先落哈希链再回调宿主——账本是不可变
    // 事实记录，onEvent 是观察者（观察者抛错不吞事实，顺序即链序 = 事件序）。
    // SessionEvent 是 JSON 平坦结构（联合成员全部 string/number/boolean/null），
    // TxLedger.append 的 isJsonValue 校验恒通过。
    this.forensic?.append(event.kind, event as unknown as JsonValue);
    this.onEvent?.(event);
  }
}

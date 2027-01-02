import { A2UISession } from '@genui/adapter-a2ui';
import type { A2UIMessage, A2UIMessageKind, AdapterResult } from '@genui/adapter-a2ui';
import { DEFAULT_BUDGETS, DEFAULT_LIMITS, gate } from '@genui/gate';
import type { GateOptions, GateResult } from '@genui/gate';
import type { IRNode, JsonValue } from '@genui/ir';
import { PendingFrameQueue, ProposalSession, SessionMetrics } from '@genui/session';
import type {
  AbortResult,
  ArbitrationRequest,
  CommitResult,
  CommittedProposal,
  IngestResult,
  RevertResult,
  SessionMetricsOptions,
  StageResult,
  StagedProposal,
} from '@genui/session';
import { RuleProposer } from './proposer';
import type { ProposerGoal, ProposerRule } from './types';

/** 拒绝原因（v2 §14 失败矩阵 gate / renderer / pending 帧行，与 gate-react 控制器口径一致） */
export type LoopDenyReason = 'blocked' | 'user-lock' | 'gate-error';

export interface LoopDeniedState {
  readonly reason: LoopDenyReason;
  readonly message: string;
}

/** 面向渲染/断言的不可变状态快照 */
export interface ClosedLoopState {
  readonly zone: string;
  readonly surfaceId: string;
  readonly applied: CommittedProposal | null;
  readonly staged: StagedProposal | null;
  readonly denied: LoopDeniedState | null;
  readonly locked: boolean;
  readonly queueFrames: number;
  readonly resyncRequired: boolean;
}

/** 已提交帧记录：adapter 重放源（committedSeq 单调，与 session ring 的 commit 一一对应） */
export interface CommittedFrameRecord {
  readonly committedSeq: number;
  readonly message: A2UIMessage;
}

export interface ClosedLoopOptions {
  readonly rules: readonly ProposerRule[];
  readonly surfaceId: string;
  /** 提案 zone（默认 'main'） */
  readonly zone?: string;
  readonly gateOptions?: GateOptions;
  /** 快照环形容量（v2 §10，默认 20） */
  readonly ringSize?: number;
  readonly metricsOptions?: SessionMetricsOptions;
  /** 仲裁请求（v2 §9.2），逐帧透传 session.stage */
  readonly arbitration?: ArbitrationRequest;
}

const MESSAGE_KINDS: ReadonlySet<string> = new Set<string>([
  'createSurface',
  'updateComponents',
  'updateDataModel',
  'deleteSurface',
  'callRendererFunction',
  'agentFunctionResponse',
]);

const SURFACE_SCOPED_KINDS: ReadonlySet<string> = new Set<string>([
  'createSurface',
  'updateComponents',
  'updateDataModel',
  'deleteSurface',
  'callRendererFunction',
  'agentFunctionResponse',
]);

function errorMessage(error: unknown): string {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    isError = false;
  }
  if (isError) {
    let current: object | null = error as object;
    for (let depth = 0; current !== null && depth < 64; depth += 1) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(current, 'message');
      } catch {
        return 'Error';
      }
      if (descriptor !== undefined) {
        return 'value' in descriptor && typeof descriptor.value === 'string' ? descriptor.value : 'Error';
      }
      try {
        current = Object.getPrototypeOf(current);
      } catch {
        return 'Error';
      }
    }
    return 'Error';
  }
  if (typeof error === 'string') return error;
  if (error === null) return 'null';
  if (error === undefined) return 'undefined';
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return String(error);
  }
  if (typeof error === 'symbol') return error.toString();
  return `<${typeof error}>`;
}

/** 帧结构校验（fail-closed）：规则产出必须是一条合法 A2UI 消息 */
function asA2UIMessage(payload: JsonValue): A2UIMessage | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const kind: unknown = payload['kind'];
  const messagePayload: unknown = payload['payload'];
  if (typeof kind !== 'string' || !MESSAGE_KINDS.has(kind)) return null;
  if (typeof messagePayload !== 'object' || messagePayload === null || Array.isArray(messagePayload)) return null;
  return payload as unknown as A2UIMessage;
}

/** 隔离副本：帧来自 JSON 队列，深拷贝后调用方无法污染重放源或 staged 帧。 */
function cloneMessage(message: A2UIMessage): A2UIMessage {
  return JSON.parse(JSON.stringify(message)) as A2UIMessage;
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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function copyOwnDataRecord(value: Record<string, unknown>, label: string): Record<string, unknown> {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} keys are not readable`);
  }
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== 'string') {
      throw new RangeError(`${label} has unknown key "${String(key)}"`);
    }
    const read = readOwnField(value, key);
    if (read.kind !== 'data') {
      throw new RangeError(`${label}.${key} must be an own data property`);
    }
    Object.defineProperty(copy, key, {
      value: read.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function snapshotCatalogValue(value: unknown, label: string, active = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(label + ' must contain only JSON-like data');
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new RangeError(label + ' must contain only JSON-like data');
  }
  if (active.has(value)) {
    throw new RangeError(label + ' must not contain cycles');
  }
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const lengthRead = readOwnField(value, 'length');
      if (lengthRead.kind !== 'data' || typeof lengthRead.value !== 'number' || !Number.isSafeInteger(lengthRead.value) || lengthRead.value < 0) {
        throw new RangeError(label + ' must be a readable array');
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        throw new RangeError(label + ' keys are not readable');
      }
      const copy: unknown[] = [];
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key !== 'string' || !/^\d+$/.test(key) || Number(key) >= lengthRead.value || String(Number(key)) !== key) {
          throw new RangeError(label + ' has unknown key "' + String(key) + '"');
        }
        indexCount += 1;
      }
      // Reject sparse arrays/proxies before reading one descriptor per index.
      if (indexCount !== lengthRead.value) throw new RangeError(label + ' must not be sparse');
      for (let index = 0; index < lengthRead.value; index += 1) {
        const key = String(index);
        const read = readOwnField(value, key);
        if (read.kind !== 'data') throw new RangeError(label + '.' + key + ' must be an own data property');
        copy[Number(key)] = snapshotCatalogValue(read.value, label + '[' + key + ']', active);
      }
      return copy;
    }
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      throw new RangeError(label + ' prototype is not readable');
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError(label + ' must be a plain object');
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      throw new RangeError(label + ' keys are not readable');
    }
    const copy: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== 'string') throw new RangeError(label + ' has unknown key "' + String(key) + '"');
      const read = readOwnField(value, key);
      if (read.kind !== 'data') throw new RangeError(label + '.' + key + ' must be an own data property');
      Object.defineProperty(copy, key, {
        value: snapshotCatalogValue(read.value, label + '.' + key, active),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    active.delete(value);
  }
}

const GATE_OPTION_KEYS = ['limits', 'catalog', 'budget', 'policy', 'fixers'] as const;

function snapshotGateOptions(value: unknown): GateOptions {
  if (value === undefined) return {};
  if (!isObjectRecord(value)) throw new RangeError('options.gateOptions must be a plain object');
  const copy = copyOwnDataRecord(value, 'options.gateOptions');
  for (const key of Object.keys(copy)) {
    if (!(GATE_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `options.gateOptions has unknown key "${key}" (known: ${GATE_OPTION_KEYS.join(', ')})`,
      );
    }
  }
  if (copy['policy'] !== undefined && typeof copy['policy'] !== 'function') {
    throw new RangeError('options.gateOptions.policy must be a function');
  }
  for (const key of ['limits', 'budget', 'fixers'] as const) {
    const nested = copy[key];
    if (nested === undefined) continue;
    if (!isObjectRecord(nested)) {
      throw new RangeError(`options.gateOptions.${key} must be a plain object`);
    }
    // Snapshot mutable nested option records at construction: otherwise a host
    // editing limits/budget/fixers after creating the loop changes gating.
    const copied = copyOwnDataRecord(nested, `options.gateOptions.${key}`);
    if (key === 'fixers') {
      for (const fixerKey of Object.keys(copied)) {
        if (typeof copied[fixerKey] !== 'function') {
          throw new RangeError(
            `options.gateOptions.fixers.${fixerKey} must be a function`,
          );
        }
      }
    }
    if (key === 'limits' || key === 'budget') {
      const defaults = key === 'limits' ? DEFAULT_LIMITS : DEFAULT_BUDGETS;
      for (const nestedKey of Object.keys(copied)) {
        if (!Object.hasOwn(defaults, nestedKey)) {
          throw new RangeError(
            `options.gateOptions.${key} has unknown key "${nestedKey}" (known: ${Object.keys(defaults).join(', ')})`,
          );
        }
        const nestedValue = copied[nestedKey];
        if (
          nestedValue !== undefined &&
          (typeof nestedValue !== 'number' || !Number.isSafeInteger(nestedValue) || nestedValue < 0)
        ) {
          throw new RangeError(`options.gateOptions.${key}.${nestedKey} must be a finite non-negative number (safe integer)`);
        }
      }
    }
    copy[key] = copied;
  }
  if (copy.catalog !== undefined) {
    const catalog = snapshotCatalogValue(copy.catalog, 'options.gateOptions.catalog');
    if (!isObjectRecord(catalog)) {
      throw new RangeError('options.gateOptions.catalog must be a plain object');
    }
    copy.catalog = catalog;
  }
  return copy as GateOptions;
}

const ARBITRATION_KEYS = ['userPreference', 'platformPolicy', 'agentRequest'] as const;

function snapshotArbitration(value: unknown): ArbitrationRequest | undefined {
  if (value === undefined) return undefined;
  if (!isObjectRecord(value)) throw new RangeError('options.arbitration must be an object');
  let arbitrationKeys: (string | symbol)[];
  try {
    arbitrationKeys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError('options.arbitration keys are not readable');
  }
  const listedArbitrationKeys = new Set<string>();
  for (const key of arbitrationKeys) {
    // A misspelled arbitration key ("userPrefernce") used to be dropped, so the
    // platform policy applied while the host believed user preference won.
    if (typeof key !== 'string' || !(ARBITRATION_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `options.arbitration has unknown key "${String(key)}" (known: ${ARBITRATION_KEYS.join(', ')})`,
      );
    }
    listedArbitrationKeys.add(key);
  }
  const copy: Record<string, unknown> = {};
  for (const key of ARBITRATION_KEYS) {
    const read = readOwnField(value, key);
    if (read.kind === 'unreadable' || (read.kind === 'missing' && listedArbitrationKeys.has(key))) {
      throw new RangeError(`options.arbitration.${key} must be an own data property`);
    }
    if (read.kind === 'data' && read.value !== undefined) {
      // Invalid policy values would otherwise sit in the snapshot until
      // session.stage() rejects every frame as gate-error instead of failing
      // loud at construction like ProposalSession/arbitrate.
      const field = read.value;
      if (field !== 'user-confirm' && field !== 'auto' && field !== 'never') {
        throw new RangeError(`options.arbitration.${key} must be "user-confirm", "auto", or "never"`);
      }
      copy[key] = field;
    }
  }
  return copy as ArbitrationRequest;
}

/**
 * 闭环测量装置（v2 §17-P0 出口③）：提议 → Gate → 预览 → 确认 → 应用 → 回滚，
 * 全程无人工兜底、无 LLM、无时钟无随机——同一操作序列恒得同一状态。
 *
 * ```
 * RuleProposer.propose(goal) ──帧──► PendingFrameQueue（TD-004/005 入口兜底）
 *        │                                │ processQueue
 *        │                     takeOldest ▼
 *        │   adapter 重放 committed ──► adapter.apply(帧) ──► surface IR ──► gate()
 *        │                                                              │
 *        │            ┌─────────────────────────────────────────────────┘
 *        │            ▼ stage（v2 §9.1/§9.2）
 *        │     staged（预览 = irPrime + diff）          denied（blocked / user-lock / gate-error）
 *        │      │ confirm(confirmed:true)                └─► adapter 回滚到基线（fail-closed）
 *        │      ▼
 *        │   applied（commit 边界快照）+ 帧记录进 committedFrames
 *        └─ revert / discard / lock：session 迁移 + adapter 重放（协议状态一并恢复）
 * ```
 *
 * adapter 一致性不变量（性质测试锁定）：任意操作后，
 * `adapter ≡ reset + replay(getCommittedFrames()) + (staged ? apply(getStagedFrame()) : nothing)`。
 * 新提案一律基于 applied 基线（不叠加未确认效果）；denied/discard 的协议状态经全量重放回滚。
 */
export class ClosedLoop {
  readonly metrics: SessionMetrics;

  private readonly proposer: RuleProposer;
  private readonly adapter = new A2UISession();
  private readonly session: ProposalSession;
  private readonly queue = new PendingFrameQueue();
  private readonly surfaceId: string;
  private readonly zone: string;
  private readonly gateOptions: GateOptions;
  private readonly arbitration?: ArbitrationRequest;
  private committedFrames: CommittedFrameRecord[] = [];
  private stagedFrame: A2UIMessage | null = null;
  private denied: LoopDeniedState | null = null;
  private lastIngest: IngestResult | null = null;

  constructor(options: ClosedLoopOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('options must be an object');
    }
    let isArrayOptions = false;
    try {
      isArrayOptions = Array.isArray(options);
    } catch {
      isArrayOptions = false;
    }
    if (isArrayOptions) {
      throw new TypeError('options must be an object');
    }
    let optionsProto: object | null;
    try {
      optionsProto = Object.getPrototypeOf(options);
    } catch {
      throw new RangeError('options must be an object');
    }
    if (optionsProto !== Object.prototype && optionsProto !== null) {
      throw new RangeError('options must be a plain object');
    }
    let optionKeys: (string | symbol)[];
    try {
      optionKeys = Reflect.ownKeys(options);
    } catch {
      throw new RangeError('options keys are not readable');
    }
    const knownOptionKeys = [
      'surfaceId',
      'zone',
      'rules',
      'gateOptions',
      'arbitration',
      'metricsOptions',
      'ringSize',
    ];
    const listedOptionKeys = new Set<string>();
    for (const key of optionKeys) {
      // A typo in an option key (gateOption vs gateOptions, zoneName vs zone)
      // must not silently drop the host's intent: the loop would otherwise run
      // the gate without the configured catalog/policy or stage in "main".
      if (typeof key !== 'string' || !knownOptionKeys.includes(key)) {
        throw new RangeError(`options has unknown key "${String(key)}" (known: ${knownOptionKeys.join(', ')})`);
      }
      listedOptionKeys.add(key);
    }
    const surfaceRead = readOwnField(options, 'surfaceId');
    if (surfaceRead.kind === 'unreadable') {
      throw new RangeError('options.surfaceId must be an own data property');
    }
    const surfaceId = surfaceRead.kind === 'data' ? surfaceRead.value : undefined;
    if (
      typeof surfaceId !== 'string' ||
      (surfaceId.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(surfaceId))
    ) {
      throw new RangeError('options.surfaceId must be a non-empty string');
    }
    const zoneRead = readOwnField(options, 'zone');
    if (zoneRead.kind === 'unreadable' || (zoneRead.kind === 'missing' && listedOptionKeys.has('zone'))) {
      throw new RangeError('options.zone must be an own data property');
    }
    const rawZone = zoneRead.kind === 'data' ? zoneRead.value : undefined;
    const zone = rawZone === undefined ? 'main' : rawZone;
    if (typeof zone !== 'string' || zone.trim() === '') {
      throw new RangeError('zone must be a non-empty string');
    }
    if (zone.trim() === '*') {
      throw new RangeError('zone "*" is reserved for the global aggregate report');
    }
    const rulesRead = readOwnField(options, 'rules');
    if (rulesRead.kind === 'unreadable') {
      throw new TypeError('options.rules must be an own data property');
    }
    const rulesValue = rulesRead.kind === 'data' ? rulesRead.value : undefined;
    let rulesIsArray = false;
    try {
      rulesIsArray = Array.isArray(rulesValue);
    } catch {
      rulesIsArray = false;
    }
    if (!rulesIsArray) {
      throw new TypeError('options.rules must be an array of ProposerRule');
    }
    const rules = rulesValue as readonly ProposerRule[];
    const readOptional = (key: string): unknown => {
      const read = readOwnField(options, key);
      if (read.kind === 'unreadable' || (read.kind === 'missing' && listedOptionKeys.has(key))) {
        throw new RangeError(`options.${key} must be an own data property`);
      }
      return read.kind === 'data' ? read.value : undefined;
    };
    const gateOptions = readOptional('gateOptions');
    const arbitration = readOptional('arbitration');
    const metricsOptions = readOptional('metricsOptions');
    const ringSize = readOptional('ringSize');
    const safeGateOptions = snapshotGateOptions(gateOptions);
    if (metricsOptions !== undefined && !isObjectRecord(metricsOptions)) {
      throw new RangeError('options.metricsOptions must be an object');
    }
    const safeArbitration = snapshotArbitration(arbitration);
    this.surfaceId = surfaceId;
    this.zone = zone;
    this.gateOptions = safeGateOptions;
    this.arbitration = safeArbitration;
    this.metrics = new SessionMetrics((metricsOptions === undefined ? {} : metricsOptions) as SessionMetricsOptions);
    this.session = new ProposalSession({
      ...(ringSize !== undefined ? { ringSize: ringSize as number } : {}),
      onEvent: this.metrics.onEvent,
    });
    this.proposer = new RuleProposer(rules);
  }

  /** 规则 id 列表（注册序） */
  getRuleIds(): string[] {
    return this.proposer.getRuleIds();
  }

  /** 提议一帧：规则实例化 → 入队（TD-004/005 入口兜底）→ 帧边界 commit 流 → 状态快照 */
  propose(goal: ProposerGoal): ClosedLoopState {
    const frame = this.proposer.propose(goal);
    this.lastIngest = Object.freeze({ ...this.queue.ingest(frame) });
    this.processQueue();
    return this.state();
  }

  /** 最近一次入队结果（dropped-invalid / dropped-oversized 对测量可见） */
  getLastIngestResult(): IngestResult | null {
    return this.lastIngest;
  }

  /** 人工确认（Apply）：commit(confirmed: true) → 指标记 userConfirmed（KAN-026 口径） */
  confirm(): CommitResult {
    const staged = this.session.getStaged(this.zone);
    if (staged !== null && this.stagedFrame === null) {
      throw new Error('internal invariant violation: staged proposal without a source frame');
    }
    const result = this.session.commit(this.zone, { confirmed: true });
    if (result.status === 'committed' && result.proposal !== null) {
      this.committedFrames.push({
        committedSeq: result.proposal.committedSeq,
        message: this.stagedFrame!,
      });
      this.stagedFrame = null;
    }
    return result;
  }

  /** 人工拒绝（Discard）：abort + adapter 回滚到 applied 基线 */
  discard(): AbortResult {
    const result = this.session.abort(this.zone);
    if (result.status === 'aborted') this.rollbackAdapter();
    return result;
  }

  /** 回滚：session revert + adapter 重放到恢复点（dataModel 等协议状态一并恢复，v2 §10） */
  revert(steps = 1): RevertResult {
    const result = this.session.revert(this.zone, steps);
    if (result.status === 'reverted' && result.snapshot !== null) {
      // 剪除恢复点之后的帧记录（ring 内对应快照已不可达）
      const restoredSeq = result.snapshot.committedSeq;
      this.committedFrames = this.committedFrames.filter(
        (record) => record.committedSeq <= restoredSeq,
      );
    }
    this.rollbackAdapter();
    return result;
  }

  /** zone 锁定（v2 §9.2 最高优先级）：staged 被中止，adapter 回滚 */
  lock(): void {
    this.session.lockZone(this.zone);
    this.rollbackAdapter();
  }

  unlock(): void {
    this.session.unlockZone(this.zone);
  }

  /** 用户编辑了 pending 提案（v2 §11.2 编辑信号；随后 confirm 归 accept-after-edit） */
  noteUserEdit(): void {
    this.metrics.noteUserEdit(this.zone);
  }

  notePerfSample(label: string, ms: number): void {
    this.metrics.notePerfSample(label, ms);
  }

  /** 当前 adapter 协议状态快照（测量装置：外部可比对重放不变量） */
  adapterSnapshot(): AdapterResult {
    return this.adapter.snapshot();
  }

  /** 已提交帧记录（adapter 重放源，committedSeq 升序）；返回深拷贝，调用方变异不影响内部重放源 */
  getCommittedFrames(): readonly CommittedFrameRecord[] {
    return this.committedFrames.map((record) => ({
      committedSeq: record.committedSeq,
      message: cloneMessage(record.message),
    }));
  }

  /** 当前 staged 提案的源帧（无 staged 时为 null）；返回深拷贝，调用方变异不影响内部帧 */
  getStagedFrame(): A2UIMessage | null {
    return this.stagedFrame === null ? null : cloneMessage(this.stagedFrame);
  }

  state(): ClosedLoopState {
    return Object.freeze({
      zone: this.zone,
      surfaceId: this.surfaceId,
      applied: this.session.getApplied(this.zone),
      staged: this.session.getStaged(this.zone),
      denied: this.denied,
      locked: this.session.isZoneLocked(this.zone),
      queueFrames: this.queue.frameCount,
      resyncRequired: this.queue.resyncRequired,
    });
  }

  private setDenied(reason: LoopDenyReason, message: string): void {
    this.denied = Object.freeze({ reason, message });
  }

  private processQueue(): void {
    for (;;) {
      const frame = this.queue.takeOldest();
      if (frame === null) break;
      this.processFrame(frame.payload);
    }
  }

  private processFrame(payload: JsonValue): void {
    const frame = asA2UIMessage(payload);
    if (frame === null) {
      this.setDenied('gate-error', 'frame is not a valid A2UI message');
      this.rollbackAdapter();
      return;
    }
    let gateResult: GateResult;
    try {
      // 新提案基于 applied 基线（不叠加未确认效果）：先重放 committed 帧再应用新帧
      this.replayCommitted();
      const ir = this.applyFrame(frame);
      gateResult = gate(ir, this.gateOptions);
    } catch (error) {
      this.setDenied('gate-error', `frame evaluation failed: ${errorMessage(error)}`);
      this.rollbackAdapter();
      return;
    }
    let staged: StageResult;
    try {
      staged = this.session.stage(this.zone, gateResult, this.arbitration);
    } catch (error) {
      // 单帧隔离：stage 抛错（如非法 arbitration）不能中断 processQueue 丢下后续帧；
      // adapter 已应用未确认帧，回滚到 applied 基线并保留可观测 denied。
      this.setDenied('gate-error', `Staging failed: ${errorMessage(error)}`);
      this.rollbackAdapter();
      return;
    }
    if (staged.status === 'denied-blocked') {
      this.setDenied('blocked', 'proposal blocked by gate');
      this.rollbackAdapter();
      return;
    }
    if (staged.status === 'denied-user-lock') {
      this.setDenied('user-lock', 'zone is locked by user');
      this.rollbackAdapter();
      return;
    }
    this.denied = null;
    this.stagedFrame = frame;
  }

  /** 应用一帧并返回存活 surface 的 IR（surface 缺失/不可渲染即抛错 → gate-error，fail-closed） */
  private applyFrame(frame: A2UIMessage): IRNode {
    if (SURFACE_SCOPED_KINDS.has(frame.kind)) {
      const frameSurfaceId = frame.payload['surfaceId'];
      if (typeof frameSurfaceId !== 'string' || frameSurfaceId !== this.surfaceId) {
        throw new Error(`surface "${this.surfaceId}" is not renderable after applying frame`);
      }
    }
    this.adapter.apply(frame);
    const snapshot = this.adapter.snapshot();
    const firstIssue = snapshot.issues[0];
    if (firstIssue !== undefined) {
      throw new Error(`adapter rejected frame (${firstIssue.code})`);
    }
    const surface = snapshot.surfaces.find((entry) => entry.surfaceId === this.surfaceId);
    if (surface === undefined || surface.deleted || surface.ir === null) {
      throw new Error(`surface "${this.surfaceId}" is not renderable after applying frame`);
    }
    return surface.ir;
  }

  /** adapter 全量重放：reset + 依序应用已提交帧（v2 §5.2 重同步路径） */
  private replayCommitted(): void {
    this.adapter.reset();
    for (const record of this.committedFrames) {
      this.adapter.apply(record.message);
    }
  }

  /**
   * 丢弃未提交效果：adapter 重放到与 session 当前状态一致——
   * committed + staged（staged 存在则重放其源帧；被中止/提交后 stagedFrame 随之清空）。
   */
  private rollbackAdapter(): void {
    this.replayCommitted();
    const staged = this.session.getStaged(this.zone);
    if (staged === null) {
      this.stagedFrame = null;
      return;
    }
    if (this.stagedFrame === null) {
      throw new Error('internal invariant violation: staged proposal without a source frame');
    }
    this.adapter.apply(this.stagedFrame);
  }
}

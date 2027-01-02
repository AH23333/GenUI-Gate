import type { GateResult } from '@genui/gate';
import type { JsonValue } from '@genui/ir';
import { PendingFrameQueue } from '@genui/session';
import type {
  AbortResult,
  ArbitrationRequest,
  CommitResult,
  CommittedProposal,
  IngestResult,
  ProposalSession,
  RevertResult,
  StageResult,
  StagedProposal,
} from '@genui/session';

/** 拒绝/降级原因（v2 §14 失败矩阵 gate / renderer / pending 帧行） */
export type DeniedReason = 'blocked' | 'user-lock' | 'gate-error';

export interface DeniedState {
  readonly reason: DeniedReason;
  readonly message: string;
}

/** 面向渲染的不可变状态快照（GateSurface 经 useSyncExternalStore 订阅） */
export interface SurfaceState {
  readonly zone: string;
  readonly applied: CommittedProposal | null;
  readonly staged: StagedProposal | null;
  readonly denied: DeniedState | null;
  readonly locked: boolean;
  readonly queueFrames: number;
  readonly resyncRequired: boolean;
}

export interface GateSurfaceOptions {
  readonly zone: string;
  readonly session: ProposalSession;
  /** 帧 → gate 结果（宿主接线：adapter 解析帧后调 gate()；本控制器不解析协议） */
  readonly evaluate: (frame: JsonValue) => GateResult;
  readonly queue?: PendingFrameQueue;
  /**
   * 优先级仲裁请求（v2 §9.2），逐帧透传 session.stage。
   * autoCommit 只自动应用低风险提案（确认策略 auto/never）；
   * 保守默认 user-confirm 下 autoCommit 不生效——一切提案等人工确认。
   */
  readonly arbitration?: ArbitrationRequest;
  /**
   * 低风险提案（verdict pass/transform 且确认策略非 user-confirm）在帧边界自动 commit
   * （v2 §5.2 流式语义：commit 边界 verdict 为 pass/transform → 摘除 inert）。
   * 默认 false：一切提案进入人工预览（产品主叙事：预览 → 确认 → 回滚）。
   */
  readonly autoCommit?: boolean;
}

/**
 * `GateSurface` 所需的最小控制器契约（结构化接口，1.11 demo app 引入）：
 * `GateSurfaceController` 类实现之；宿主侧桥接对象（如 demo app 的 ClosedLoop 桥）亦可结构化满足。
 * 硬性要求：`getSnapshot` 须缓存——状态不变期间多次调用返回同一引用（useSyncExternalStore 要求）。
 */
export interface SurfaceController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => SurfaceState;
  confirm(): CommitResult;
  abortPreview(): AbortResult;
}

function readProposalDecisionField(proposal: StagedProposal, key: 'verdict' | 'confirmation'): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(proposal, key);
  } catch {
    throw new RangeError(`proposal.${key} is not readable`);
  }
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) {
    throw new RangeError(`proposal.${key} must be an own data property`);
  }
  return descriptor.value;
}

/** staged 提案是否需要人工确认（与 ProposalSession.commit 的 fail-closed 把门口径一致） */
function needsConfirmation(proposal: StagedProposal): boolean {
  // Read own data descriptors so prototype fields or accessors cannot decide
  // whether a staged proposal bypasses the confirmation gate.
  return (
    readProposalDecisionField(proposal, 'verdict') === 'requireApproval' ||
    readProposalDecisionField(proposal, 'confirmation') === 'user-confirm'
  );
}

function readStageResultField(
  staged: object,
  key: 'status' | 'proposal',
  required: boolean,
): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(staged, key);
  } catch {
    throw new RangeError(`staging result.${key} is not readable`);
  }
  if (descriptor === undefined) {
    if (required) throw new RangeError(`staging result.${key} must be an own data property`);
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new RangeError(`staging result.${key} must be an own data property`);
  }
  return descriptor.value;
}

function snapshotStageResult(staged: unknown): { status: unknown; proposal: unknown } {
  if (staged === null || typeof staged !== 'object') {
    throw new RangeError('expected an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(staged);
  } catch {
    throw new RangeError('staging result is not readable');
  }
  if (isArray) throw new RangeError('expected a plain object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(staged);
  } catch {
    throw new RangeError('staging result is not readable');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('expected a plain object');
  }
  return {
    status: readStageResultField(staged, 'status', true),
    proposal: readStageResultField(staged, 'proposal', false),
  };
}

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

function sameSurfaceState(a: SurfaceState, b: SurfaceState): boolean {
  return (
    a.applied === b.applied &&
    a.staged === b.staged &&
    a.denied === b.denied &&
    a.locked === b.locked &&
    a.queueFrames === b.queueFrames &&
    a.resyncRequired === b.resyncRequired
  );
}

function readQueuedPayload(frame: unknown): JsonValue {
  if (frame === null || typeof frame !== 'object') {
    throw new RangeError('queued frame must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(frame);
  } catch {
    throw new RangeError('queued frame is not readable');
  }
  if (isArray) throw new RangeError('queued frame must be an object');
  let frameProto: object | null;
  try {
    frameProto = Object.getPrototypeOf(frame);
  } catch {
    throw new RangeError('queued frame is not readable');
  }
  if (frameProto !== Object.prototype && frameProto !== null) {
    throw new RangeError('queued frame must be a plain object');
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(frame, 'payload');
  } catch {
    throw new RangeError('queued frame.payload is not readable');
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError('queued frame.payload must be an own data property');
  }
  return descriptor.value as JsonValue;
}

function readOwnData(target: object, key: string, label: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError(`${label}.${key} is not readable`);
  }
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function readListedData(
  target: object,
  key: string,
  label: string,
  listedKeys: ReadonlySet<string> | undefined,
): unknown {
  if (listedKeys === undefined || !listedKeys.has(key)) return readOwnData(target, key, label);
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

function readOwnOption(options: object, key: string, listedKeys?: ReadonlySet<string>): unknown {
  return readListedData(options, key, 'options', listedKeys);
}

function snapshotSessionRecord(value: unknown, label: string): unknown {
  if (value === null) return null;
  if (typeof value !== 'object') {
    throw new RangeError(`${label} must be a plain proposal object or null`);
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (isArray) throw new RangeError(`${label} must be a plain proposal object or null`);
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError(`${label} must be a plain proposal object or null`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, 'irPrime');
  } catch {
    throw new RangeError(`${label}.irPrime is not readable`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.irPrime must be an own data property`);
  }
  return value;
}

const ARBITRATION_KEYS = ['userPreference', 'platformPolicy', 'agentRequest'] as const;

function snapshotArbitration(value: unknown): ArbitrationRequest | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') {
    throw new RangeError('arbitration must be an object');
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('arbitration must be an object');
  }
  if (isArray) throw new RangeError('arbitration must be an object');
  let arbitrationProto: object | null;
  try {
    arbitrationProto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError('arbitration must be an object');
  }
  if (arbitrationProto !== Object.prototype && arbitrationProto !== null) {
    throw new RangeError('arbitration must be a plain object');
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError('arbitration keys are not readable');
  }
  const listedArbitrationKeys = new Set<string>();
  for (const key of ownKeys) {
    // A misspelled arbitration key ("userPrefernce") used to be dropped, so the
    // platform policy applied while the host believed user preference won.
    if (typeof key !== 'string' || !(ARBITRATION_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `arbitration has unknown key "${String(key)}" (known: ${ARBITRATION_KEYS.join(', ')})`,
      );
    }
    listedArbitrationKeys.add(key);
  }
  const copy: Record<string, unknown> = {};
  for (const key of ARBITRATION_KEYS) {
    // A stateful Proxy that lists an arbitration key in ownKeys and then hides
    // its descriptor must fail loud instead of dropping the chosen policy.
    const field = readListedData(value, key, 'arbitration', listedArbitrationKeys);
    if (field !== undefined) {
      // Invalid policy values would otherwise sit in the snapshot until
      // session.stage() rejects every frame as gate-error instead of failing
      // loud at controller construction like ProposalSession/arbitrate.
      if (field !== 'user-confirm' && field !== 'auto' && field !== 'never') {
        throw new RangeError(`arbitration.${key} must be "user-confirm", "auto", or "never"`);
      }
      copy[key] = field;
    }
  }
  return copy as ArbitrationRequest;
}

type MethodLookup =
  | { readonly kind: 'function'; readonly fn: (...args: never[]) => unknown }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unreadable' };

function readMethodDescriptor(target: object, name: string): MethodLookup {
  let current: object | null = target;
  for (let depth = 0; current !== null && depth < 64; depth += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, name);
    } catch {
      return { kind: 'unreadable' };
    }
    if (descriptor !== undefined) {
      if (!('value' in descriptor)) return { kind: 'unreadable' };
      if (typeof descriptor.value !== 'function') return { kind: 'invalid' };
      return { kind: 'function', fn: descriptor.value as (...args: never[]) => unknown };
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      return { kind: 'unreadable' };
    }
  }
  return { kind: 'invalid' };
}

interface QueueOps {
  ingest(payload: unknown): ReturnType<PendingFrameQueue['ingest']>;
  takeOldest(): ReturnType<PendingFrameQueue['takeOldest']>;
  clear(): void;
  frameCount(): number;
  resyncRequired(): boolean;
}

function readQueueMetric(target: object, name: 'frameCount' | 'resyncRequired'): MethodLookup {
  let current: object | null = target;
  for (let depth = 0; current !== null && depth < 64; depth += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, name);
    } catch {
      return { kind: 'unreadable' };
    }
    if (descriptor !== undefined) {
      if (depth === 0) return { kind: !('value' in descriptor) ? 'unreadable' : 'invalid' };
      if ('value' in descriptor) return { kind: 'invalid' };
      if (typeof descriptor.get !== 'function') return { kind: 'unreadable' };
      return { kind: 'function', fn: descriptor.get as (...args: never[]) => unknown };
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      return { kind: 'unreadable' };
    }
  }
  return { kind: 'invalid' };
}

function bindQueueMember(member: MethodLookup, queue: object, label: string): (...args: unknown[]) => unknown {
  if (member.kind === 'unreadable') throw new RangeError(`queue.${label} is not readable`);
  if (member.kind !== 'function') throw new TypeError('queue must be a PendingFrameQueue');
  return member.fn.bind(queue) as (...args: unknown[]) => unknown;
}

const INGEST_RESULT_KEYS = ['status', 'frameBytes', 'queueFrames', 'queueBytes', 'dropped', 'resync'] as const;
const INGEST_STATUSES = ['queued', 'dropped-invalid', 'dropped-oversized', 'overflow'] as const;

function validateIngestResult(raw: unknown): IngestResult {
  if (raw === null || typeof raw !== 'object') {
    throw new RangeError('queue.ingest result must be a plain object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    throw new RangeError('queue.ingest result is not readable');
  }
  if (isArray) throw new RangeError('queue.ingest result must be a plain object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(raw);
  } catch {
    throw new RangeError('queue.ingest result is not readable');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('queue.ingest result must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw);
  } catch {
    throw new RangeError('queue.ingest result keys are not readable');
  }
  for (const key of keys) {
    if (typeof key !== 'symbol' && !(INGEST_RESULT_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(`queue.ingest result has unknown key "${key}"`);
    }
    if (typeof key === 'symbol') throw new RangeError('queue.ingest result must not contain symbol keys');
  }
  const read = (key: (typeof INGEST_RESULT_KEYS)[number]): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(raw as object, key);
    } catch {
      throw new RangeError(`queue.ingest result.${key} is not readable`);
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError(`queue.ingest result.${key} must be an own data property`);
    }
    return descriptor.value;
  };
  const status = read('status');
  if (typeof status !== 'string' || !(INGEST_STATUSES as readonly string[]).includes(status)) {
    throw new RangeError('queue.ingest result.status must be queued, dropped-invalid, dropped-oversized, or overflow');
  }
  const frameBytes = read('frameBytes');
  const queueFrames = read('queueFrames');
  const queueBytes = read('queueBytes');
  const dropped = read('dropped');
  const resync = read('resync');
  for (const [name, value] of [
    ['frameBytes', frameBytes],
    ['queueFrames', queueFrames],
    ['queueBytes', queueBytes],
    ['dropped', dropped],
  ] as const) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`queue.ingest result.${name} must be a non-negative safe integer`);
    }
  }
  if (typeof resync !== 'boolean') {
    throw new RangeError('queue.ingest result.resync must be a boolean');
  }
  const statusValue = status as (typeof INGEST_STATUSES)[number];
  if (statusValue === 'queued') {
    if (frameBytes === 0 || resync || dropped !== 0) {
      throw new RangeError('queue.ingest result queued frame must be non-empty without drops or resync');
    }
  } else if (statusValue === 'dropped-invalid') {
    if (frameBytes !== 0 || resync || dropped !== 0) {
      throw new RangeError('queue.ingest result dropped-invalid must have zero bytes and no drops or resync');
    }
  } else if (statusValue === 'dropped-oversized') {
    if (frameBytes === 0 || resync || dropped !== 0) {
      throw new RangeError('queue.ingest result dropped-oversized must have positive bytes and no drops or resync');
    }
  } else if (!resync || dropped === 0 || frameBytes === 0) {
    throw new RangeError('queue.ingest result overflow must report dropped frames and resync');
  }
  return Object.freeze({
    status: statusValue,
    frameBytes: frameBytes as number,
    queueFrames: queueFrames as number,
    queueBytes: queueBytes as number,
    dropped: dropped as number,
    resync,
  });
}

const CONTROLLER_STAGED_KEYS = [
  'id',
  'zone',
  'seq',
  'irPrime',
  'irPrimeHash',
  'verdict',
  'trace',
  'arbitration',
  'confirmation',
  'diff',
] as const;
const CONTROLLER_COMMITTED_KEYS = [
  ...CONTROLLER_STAGED_KEYS,
  'committedSeq',
  'focusHint',
  'inflightCount',
] as const;
const CONTROLLER_COMMIT_RESULT_KEYS = ['status', 'proposal', 'supersededId'] as const;
const CONTROLLER_ABORT_RESULT_KEYS = ['status', 'abortedId'] as const;
const CONTROLLER_REVERT_RESULT_KEYS = ['status', 'snapshot', 'revertedProposalId', 'cancelledInflight'] as const;

function resultIsPlainObject(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    return false;
  }
  if (isArray) return false;
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(raw);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function resultField(record: object, key: string, label: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function assertResultKeys(record: object, allowed: readonly string[], label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`${label} keys must be readable`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}"`);
    }
  }
}

function assertResultNullableId(value: unknown, key: string, label: string): void {
  if (value !== null && (typeof value !== 'string' || value.trim() === '')) {
    throw new RangeError(`${label}.${key} must be a non-empty string or null`);
  }
}

function snapshotCommittedResultRecord(raw: unknown, label: string): Record<string, unknown> {
  if (!resultIsPlainObject(raw)) throw new RangeError(`${label} must be a plain object`);
  const record = raw as object;
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`${label} keys must be readable`);
  }
  const out: Record<string, unknown> = {};
  let hasIrPrime = false;
  for (const key of keys) {
    if (typeof key !== 'string' || !(CONTROLLER_COMMITTED_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}"`);
    }
    const value = resultField(record, key, label);
    if (key === 'irPrime') hasIrPrime = true;
    Object.defineProperty(out, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (!hasIrPrime) resultField(record, 'irPrime', label);
  return Object.freeze(out);
}

function validateControllerCommitResult(raw: unknown): CommitResult {
  const label = 'confirm result';
  if (!resultIsPlainObject(raw)) throw new RangeError(`${label} must be a plain object`);
  const record = raw as object;
  assertResultKeys(record, CONTROLLER_COMMIT_RESULT_KEYS, label);
  const status = resultField(record, 'status', label);
  if (status !== 'committed' && status !== 'no-staged' && status !== 'confirmation-required') {
    throw new RangeError(`${label}.status must be committed, no-staged, or confirmation-required`);
  }
  let proposal = resultField(record, 'proposal', label);
  const supersededId = resultField(record, 'supersededId', label);
  assertResultNullableId(supersededId, 'supersededId', label);
  if (status === 'committed') {
    proposal = snapshotCommittedResultRecord(proposal, `${label}.proposal`);
  } else if (proposal !== null) {
    throw new RangeError(`${label}.proposal must be null unless status is committed`);
  }
  return Object.freeze({
    status: status as CommitResult['status'],
    proposal: proposal as CommitResult['proposal'],
    supersededId: supersededId as string | null,
  });
}

function validateControllerAbortResult(raw: unknown): AbortResult {
  const label = 'abortPreview result';
  if (!resultIsPlainObject(raw)) throw new RangeError(`${label} must be a plain object`);
  const record = raw as object;
  assertResultKeys(record, CONTROLLER_ABORT_RESULT_KEYS, label);
  const status = resultField(record, 'status', label);
  if (status !== 'aborted' && status !== 'no-staged') {
    throw new RangeError(`${label}.status must be aborted or no-staged`);
  }
  const abortedId = resultField(record, 'abortedId', label);
  assertResultNullableId(abortedId, 'abortedId', label);
  if (status === 'aborted' && abortedId === null) {
    throw new RangeError(`${label}.abortedId must be a non-empty string when status is aborted`);
  }
  if (status === 'no-staged' && abortedId !== null) {
    throw new RangeError(`${label}.abortedId must be null when status is no-staged`);
  }
  return Object.freeze({
    status: status as AbortResult['status'],
    abortedId: abortedId as string | null,
  });
}

function validateControllerRevertResult(raw: unknown): RevertResult {
  const label = 'revert result';
  if (!resultIsPlainObject(raw)) throw new RangeError(`${label} must be a plain object`);
  const record = raw as object;
  assertResultKeys(record, CONTROLLER_REVERT_RESULT_KEYS, label);
  const status = resultField(record, 'status', label);
  if (status !== 'reverted' && status !== 'no-snapshot' && status !== 'snapshot-corrupted') {
    throw new RangeError(`${label}.status must be reverted, no-snapshot, or snapshot-corrupted`);
  }
  let snapshot = resultField(record, 'snapshot', label);
  const revertedProposalId = resultField(record, 'revertedProposalId', label);
  const cancelledInflight = resultField(record, 'cancelledInflight', label);
  assertResultNullableId(revertedProposalId, 'revertedProposalId', label);
  if (typeof cancelledInflight !== 'number' || !Number.isSafeInteger(cancelledInflight) || cancelledInflight < 0) {
    throw new RangeError(`${label}.cancelledInflight must be a non-negative safe integer`);
  }
  if (status === 'reverted') {
    snapshot = snapshotCommittedResultRecord(snapshot, `${label}.snapshot`);
    if (revertedProposalId === null) {
      throw new RangeError(`${label}.revertedProposalId must be a non-empty string when status is reverted`);
    }
  } else if (snapshot !== null || revertedProposalId !== null) {
    throw new RangeError(`${label}.snapshot and revertedProposalId must be null unless status is reverted`);
  }
  return Object.freeze({
    status: status as RevertResult['status'],
    snapshot: snapshot as RevertResult['snapshot'],
    revertedProposalId: revertedProposalId as string | null,
    cancelledInflight: cancelledInflight as number,
  });
}

function snapshotQueue(queue: PendingFrameQueue): QueueOps {
  if (queue === null || typeof queue !== 'object') {
    throw new TypeError('queue must be a PendingFrameQueue');
  }
  const ingest = bindQueueMember(readMethodDescriptor(queue, 'ingest'), queue, 'ingest');
  const takeOldest = bindQueueMember(readMethodDescriptor(queue, 'takeOldest'), queue, 'takeOldest');
  const clear = bindQueueMember(readMethodDescriptor(queue, 'clear'), queue, 'clear');
  const frameCount = bindQueueMember(readQueueMetric(queue, 'frameCount'), queue, 'frameCount');
  const resyncRequired = bindQueueMember(readQueueMetric(queue, 'resyncRequired'), queue, 'resyncRequired');
  return {
    ingest: (payload) => validateIngestResult(ingest(payload)),
    takeOldest: () => takeOldest() as ReturnType<PendingFrameQueue['takeOldest']>,
    clear: () => {
      clear();
    },
    frameCount: () => {
      const value = frameCount();
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new RangeError('queue.frameCount must be a non-negative safe integer');
      }
      return value;
    },
    resyncRequired: () => {
      const value = resyncRequired();
      if (typeof value !== 'boolean') {
        throw new RangeError('queue.resyncRequired must be a boolean');
      }
      return value;
    },
  };
}

const SESSION_METHODS = [
  'stage',
  'commit',
  'abort',
  'revert',
  'lockZone',
  'unlockZone',
  'getApplied',
  'getStaged',
  'isZoneLocked',
] as const;

/**
 * 帧边界 commit 流控制器（v2 §5.2）——纯逻辑、零 react 依赖、确定性：
 *
 * ```
 * 帧 payload ──ingest──► PendingFrameQueue（背压 + 整帧隔离）
 *      │
 *      └─processQueue──► takeOldest() ──► evaluate(帧) ──► ProposalSession.stage()
 *                            │                                │
 *                            │                 ┌──────────────┴──────────────┐
 *                            │             staged（pending-inert 预览）      denied
 *                            │             autoCommit 且低风险 → commit      └─► fallback（§14）
 *                            └─ resync 背压标志透出，宿主 reset + 重放后 clearQueue()
 * ```
 *
 * - 事件流：Session 迁移事件经宿主构造 ProposalSession 时注入的 onEvent 直达 SessionMetrics；
 * - autoCommit 的 commit 不带 confirmed → 指标记 autoApplied（userConfirmed=false）；
 *   人工确认走 confirm()（confirmed: true）→ acceptAsIs / acceptAfterEdit 口径（KAN-026）；
 * - evaluate 抛错：单帧 quarantine（denied=gate-error），队列继续（v2 §14 gate 行 fail-closed）。
 */
export class GateSurfaceController implements SurfaceController {
  private readonly zone: string;
  private readonly session: ProposalSession;
  private readonly queue: QueueOps;
  private readonly evaluate: (frame: JsonValue) => GateResult;
  private readonly autoCommit: boolean;
  private readonly arbitration?: ArbitrationRequest;
  private readonly listeners = new Set<() => void>();
  private denied: DeniedState | null = null;
  private state: SurfaceState;

  /** 绑定箭头（SessionMetrics.onEvent 同款）：可直接传给 useSyncExternalStore */
  readonly subscribe = (listener: () => void): (() => void) => {
    if (typeof listener !== 'function') {
      throw new TypeError('listener must be a function');
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SurfaceState => {
    return this.state;
  };

  constructor(options: GateSurfaceOptions) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('options must be an object');
    }
    let optionsIsArray: boolean;
    try {
      optionsIsArray = Array.isArray(options);
    } catch {
      throw new TypeError('options must be an object');
    }
    if (optionsIsArray) throw new TypeError('options must be an object');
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
    const knownOptionKeys = ['zone', 'session', 'queue', 'evaluate', 'autoCommit', 'arbitration'];
    const listedOptionKeys = new Set<string>();
    for (const key of optionKeys) {
      // A misspelled option key ("autoComit", "zoneName") used to be ignored:
      // the controller stayed in manual-confirm mode on the default zone.
      if (typeof key !== 'string' || !knownOptionKeys.includes(key)) {
        throw new RangeError(`options has unknown key "${String(key)}" (known: ${knownOptionKeys.join(', ')})`);
      }
      listedOptionKeys.add(key);
    }
    const zone = readOwnOption(options, 'zone', listedOptionKeys);
    const session = readOwnOption(options, 'session', listedOptionKeys);
    const queue = readOwnOption(options, 'queue', listedOptionKeys);
    const evaluate = readOwnOption(options, 'evaluate', listedOptionKeys);
    const autoCommit = readOwnOption(options, 'autoCommit', listedOptionKeys);
    const arbitration = readOwnOption(options, 'arbitration', listedOptionKeys);
    if (typeof zone !== 'string' || zone.trim() === '') {
      throw new RangeError('zone must be a non-empty string');
    }
    if (zone.trim() === '*') {
      throw new RangeError('zone "*" is reserved for the global aggregate report');
    }
    if (session === null || typeof session !== 'object') {
      throw new TypeError('session must be a ProposalSession');
    }
    const sessionProxy = Object.create(null) as Record<string, (...args: never[]) => unknown>;
    for (const name of SESSION_METHODS) {
      const method = readMethodDescriptor(session, name);
      if (method.kind === 'unreadable') throw new RangeError(`session.${name} is not readable`);
      if (method.kind !== 'function') throw new TypeError('session must be a ProposalSession');
      sessionProxy[name] = method.fn.bind(session) as (...args: never[]) => unknown;
    }
    if (typeof evaluate !== 'function') {
      throw new TypeError('evaluate must be a function');
    }
    if (autoCommit !== undefined && typeof autoCommit !== 'boolean') {
      throw new TypeError('autoCommit must be a boolean');
    }
    const safeArbitration = snapshotArbitration(arbitration);
    this.zone = zone;
    this.session = sessionProxy as unknown as ProposalSession;
    this.queue = snapshotQueue(queue === undefined ? new PendingFrameQueue() : (queue as PendingFrameQueue));
    this.evaluate = evaluate as (frame: JsonValue) => GateResult;
    this.autoCommit = autoCommit === true;
    this.arbitration = safeArbitration;
    this.state = this.computeState();
  }

  /** 帧入队（背压/整帧隔离语义见 PendingFrameQueue） */
  ingestFrame(payload: unknown): IngestResult {
    const result = this.queue.ingest(payload);
    this.refresh();
    return result;
  }

  /** 帧边界 commit 流：消费最旧帧直至清空，返回处理帧数 */
  processQueue(): number {
    let processed = 0;
    for (;;) {
      const frame = this.queue.takeOldest();
      if (frame === null) break;
      let payload: JsonValue;
      try {
        payload = readQueuedPayload(frame);
      } catch (error) {
        this.setDenied('gate-error', `Malformed queued frame: ${errorMessage(error)}`);
        processed += 1;
        continue;
      }
      this.processFrame(payload);
      processed += 1;
    }
    this.refresh();
    return processed;
  }

  /** 人工确认（Apply）：commit(confirmed: true) → 指标记 userConfirmed */
  confirm(): CommitResult {
    return this.runWithRefresh(() => validateControllerCommitResult(this.session.commit(this.zone, { confirmed: true })));
  }

  /** 人工拒绝（Discard） */
  abortPreview(): AbortResult {
    return this.runWithRefresh(() => validateControllerAbortResult(this.session.abort(this.zone)));
  }

  revert(steps = 1): RevertResult {
    return this.runWithRefresh(() =>
      validateControllerRevertResult(this.session.revert(this.zone, steps)),
    );
  }

  lock(): void {
    this.runWithRefresh(() => {
      this.session.lockZone(this.zone);
    });
  }

  unlock(): void {
    this.runWithRefresh(() => {
      this.session.unlockZone(this.zone);
    });
  }

  private runWithRefresh<T>(operation: () => T): T {
    let result: T;
    try {
      result = operation();
    } catch (error) {
      // Session first updates its state and then invokes observers; an observer
      // failure propagates from the operation even though the state landed.
      // Refresh so the snapshot still reflects that state, but never let a
      // subscriber failure mask the primary operation error.
      try {
        this.refresh();
      } catch {
        // Secondary refresh/listener error must not replace the operation error.
      }
      throw error;
    }
    this.refresh();
    return result;
  }

  /** 背压后重同步路径：清空帧队列（宿主随后 reset adapter + 全量重放） */
  clearQueue(): void {
    this.queue.clear();
    this.refresh();
  }

  private setDenied(reason: DeniedReason, message: string): void {
    this.denied = Object.freeze({ reason, message });
  }

  private processFrame(frame: JsonValue): void {
    let gateResult: GateResult;
    try {
      gateResult = this.evaluate(frame);
    } catch (error) {
      this.setDenied('gate-error', `Gate evaluation failed: ${errorMessage(error)}`);
      return;
    }
    let staged: StageResult;
    try {
      staged = this.session.stage(this.zone, gateResult, this.arbitration);
    } catch (error) {
      // 单帧隔离不止 evaluate：畸形 GateResult（非 JSON IR 等）会让 stage 抛错，
      // 不捕获会中断 processQueue 丢下后续帧且无 denied 观测。
      this.setDenied('gate-error', `Gate staging failed: ${errorMessage(error)}`);
      return;
    }
    let status: unknown;
    let proposal: unknown;
    try {
      const snapshot = snapshotStageResult(staged);
      status = snapshot.status;
      proposal = snapshot.proposal;
    } catch (error) {
      this.setDenied('gate-error', `Malformed staging result: ${errorMessage(error)}`);
      return;
    }
    if (status === 'denied-blocked') {
      this.setDenied('blocked', 'Proposal blocked by gate');
      return;
    }
    if (status === 'denied-user-lock') {
      this.setDenied('user-lock', 'Zone is locked by user');
      return;
    }
    if (status !== 'staged') {
      this.setDenied('gate-error', 'Malformed staging result: unknown status');
      return;
    }
    if (proposal === null || typeof proposal !== 'object') {
      this.setDenied('gate-error', 'Malformed staging result: proposal must be an object');
      return;
    }
    let proposalIsArray: boolean;
    try {
      proposalIsArray = Array.isArray(proposal);
    } catch (error) {
      this.setDenied('gate-error', `Malformed staging result: ${errorMessage(error)}`);
      return;
    }
    if (proposalIsArray) {
      this.setDenied('gate-error', 'Malformed staging result: proposal must be an object');
      return;
    }
    let proposalProto: object | null;
    try {
      proposalProto = Object.getPrototypeOf(proposal);
    } catch (error) {
      this.setDenied('gate-error', `Malformed staging result: ${errorMessage(error)}`);
      return;
    }
    if (proposalProto !== Object.prototype && proposalProto !== null) {
      this.setDenied('gate-error', 'Malformed staging result: proposal must be a plain object');
      return;
    }
    let needsConfirm: boolean;
    try {
      needsConfirm = needsConfirmation(proposal as StagedProposal);
    } catch (error) {
      this.setDenied('gate-error', `Malformed staging result: ${errorMessage(error)}`);
      return;
    }
    this.denied = null;
    if (this.autoCommit && !needsConfirm) {
      // 低风险自动应用（v2 §5.2）：不带 confirmed → 指标记 autoApplied
      try {
        validateControllerCommitResult(this.session.commit(this.zone));
      } catch (error) {
        // 单帧隔离同样覆盖 autoCommit：session 的 onEvent 观察者抛错不能
        // 中断 processQueue 丢下后续帧；state 已在 session 内落定，refresh 仍会反映。
        this.setDenied('gate-error', `Commit failed: ${errorMessage(error)}`);
      }
    }
  }

  private computeState(): SurfaceState {
    const locked = this.session.isZoneLocked(this.zone);
    if (typeof locked !== 'boolean') {
      throw new RangeError('session.isZoneLocked must return a boolean');
    }
    return Object.freeze({
      zone: this.zone,
      applied: snapshotSessionRecord(this.session.getApplied(this.zone), 'session.getApplied') as CommittedProposal | null,
      staged: snapshotSessionRecord(this.session.getStaged(this.zone), 'session.getStaged') as StagedProposal | null,
      denied: this.denied,
      locked,
      queueFrames: this.queue.frameCount(),
      resyncRequired: this.queue.resyncRequired(),
    });
  }

  private refresh(): void {
    const next = this.computeState();
    if (sameSurfaceState(this.state, next)) return;
    this.state = next;
    this.notifyListeners();
  }

  private notifyListeners(): void {
    // Snapshot subscribers so unsubscribe takes effect before that subscriber's
    // turn and newly-added subscribers wait for the next change. A throwing
    // subscriber must not block delivery to the remaining subscribers.
    const listeners = [...this.listeners];
    let failed = false;
    let firstError: unknown;
    for (const listener of listeners) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
    if (failed) throw firstError;
  }
}

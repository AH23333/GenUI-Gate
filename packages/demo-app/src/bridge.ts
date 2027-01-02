import type { SurfaceController, SurfaceState } from '@genui/gate-react';
import type { ClosedLoop, ClosedLoopState, ProposerGoal } from '@genui/proposer-example';
import type { AbortResult, CommitResult, RevertResult } from '@genui/session';

function sameDenied(a: SurfaceState['denied'], b: SurfaceState['denied']): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.reason === b.reason && a.message === b.message;
}

function sameSurfaceState(a: SurfaceState, b: SurfaceState): boolean {
  return (
    a.zone === b.zone &&
    a.applied === b.applied &&
    a.staged === b.staged &&
    sameDenied(a.denied, b.denied) &&
    a.locked === b.locked &&
    a.queueFrames === b.queueFrames &&
    a.resyncRequired === b.resyncRequired
  );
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

function bindLoopMethod(loop: object, name: string): (...args: unknown[]) => unknown {
  const method = readMethodDescriptor(loop, name);
  if (method.kind === 'unreadable') throw new RangeError(`loop.${name} is not readable`);
  if (method.kind !== 'function') throw new TypeError('loop must be a ClosedLoop');
  return method.fn.bind(loop) as (...args: unknown[]) => unknown;
}

interface LoopOps {
  propose(goal: ProposerGoal): ClosedLoopState;
  confirm(): CommitResult;
  discard(): AbortResult;
  state(): ClosedLoopState;
  revert(steps: number): RevertResult;
  lock(): void;
  unlock(): void;
}

function snapshotLoop(loop: ClosedLoop): LoopOps {
  if (loop === null || typeof loop !== 'object') {
    throw new TypeError('loop must be a ClosedLoop');
  }
  const propose = bindLoopMethod(loop, 'propose');
  const confirm = bindLoopMethod(loop, 'confirm');
  const discard = bindLoopMethod(loop, 'discard');
  const state = bindLoopMethod(loop, 'state');
  const revert = bindLoopMethod(loop, 'revert');
  const lock = bindLoopMethod(loop, 'lock');
  const unlock = bindLoopMethod(loop, 'unlock');
  return {
    propose: (goal) => propose(goal) as ClosedLoopState,
    confirm: () => confirm() as CommitResult,
    discard: () => discard() as AbortResult,
    state: () => state() as ClosedLoopState,
    revert: (steps) => revert(steps) as RevertResult,
    lock: () => {
      lock();
    },
    unlock: () => {
      unlock();
    },
  };
}
function readStateField(state: object, key: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(state, key);
  } catch {
    throw new RangeError(`loop state.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`loop state.${key} must be an own data property`);
  }
  return descriptor.value;
}

function isPlainObjectOrNull(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    return false;
  }
  if (isArray) return false;
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

const DENIED_KEYS = ['reason', 'message'] as const;
const DENIED_REASONS = ['blocked', 'user-lock', 'gate-error'] as const;
const STAGED_VERDICTS = ['pass', 'transform', 'requireApproval', 'block'] as const;
const STAGED_PROPOSAL_KEYS = [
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
const COMMITTED_PROPOSAL_KEYS = [
  ...STAGED_PROPOSAL_KEYS,
  'committedSeq',
  'focusHint',
  'inflightCount',
] as const;

function assertProposalKnownKeys(
  record: object,
  allowed: readonly string[],
  label: string,
): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`loop state.${label} keys must be readable`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(
        `loop state.${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`,
      );
    }
  }
}

const COMMIT_RESULT_KEYS = ['status', 'proposal', 'supersededId'] as const;
const ABORT_RESULT_KEYS = ['status', 'abortedId'] as const;
const REVERT_RESULT_KEYS = ['status', 'snapshot', 'revertedProposalId', 'cancelledInflight'] as const;

function readResultField(record: object, key: string, label: string): unknown {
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

function assertResultRecord(raw: unknown, label: string): Record<string, unknown> {
  if (raw === null || !isPlainObjectOrNull(raw)) {
    throw new RangeError(`${label} must be a plain object`);
  }
  return raw as Record<string, unknown>;
}

function assertResultKnownKeys(
  record: object,
  allowed: readonly string[],
  label: string,
): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`${label} keys must be readable`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`);
    }
  }
}

function assertNullableId(field: unknown, key: string, label: string): void {
  if (field !== null && (typeof field !== 'string' || field.trim() === '')) {
    throw new RangeError(`${label}.${key} must be a non-empty string or null`);
  }
}

function assertCommittedProposalRecord(raw: unknown, label: string): void {
  const record = assertResultRecord(raw, label);
  readResultField(record, 'irPrime', label);
  assertResultKnownKeys(record, COMMITTED_PROPOSAL_KEYS, label);
}

function validateCommitResult(raw: unknown): CommitResult {
  const label = 'loop confirm result';
  const record = assertResultRecord(raw, label);
  assertResultKnownKeys(record, COMMIT_RESULT_KEYS, label);
  const status = readResultField(record, 'status', label);
  if (status !== 'committed' && status !== 'no-staged' && status !== 'confirmation-required') {
    throw new RangeError(`${label}.status must be committed, no-staged, or confirmation-required`);
  }
  const proposal = readResultField(record, 'proposal', label);
  const supersededId = readResultField(record, 'supersededId', label);
  assertNullableId(supersededId, 'supersededId', label);
  if (status === 'committed') {
    if (proposal === null) {
      throw new RangeError(`${label}.proposal must be a committed proposal when status is committed`);
    }
    assertCommittedProposalRecord(proposal, `${label}.proposal`);
  } else if (proposal !== null) {
    throw new RangeError(`${label}.proposal must be null unless status is committed`);
  }
  return Object.freeze({
    status: status as CommitResult['status'],
    proposal: proposal as CommitResult['proposal'],
    supersededId: supersededId as string | null,
  });
}

function validateAbortResult(raw: unknown): AbortResult {
  const label = 'loop abort result';
  const record = assertResultRecord(raw, label);
  assertResultKnownKeys(record, ABORT_RESULT_KEYS, label);
  const status = readResultField(record, 'status', label);
  if (status !== 'aborted' && status !== 'no-staged') {
    throw new RangeError(`${label}.status must be aborted or no-staged`);
  }
  const abortedId = readResultField(record, 'abortedId', label);
  assertNullableId(abortedId, 'abortedId', label);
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

function validateRevertResult(raw: unknown): RevertResult {
  const label = 'loop revert result';
  const record = assertResultRecord(raw, label);
  assertResultKnownKeys(record, REVERT_RESULT_KEYS, label);
  const status = readResultField(record, 'status', label);
  if (status !== 'reverted' && status !== 'no-snapshot' && status !== 'snapshot-corrupted') {
    throw new RangeError(`${label}.status must be reverted, no-snapshot, or snapshot-corrupted`);
  }
  const snapshot = readResultField(record, 'snapshot', label);
  const revertedProposalId = readResultField(record, 'revertedProposalId', label);
  const cancelledInflight = readResultField(record, 'cancelledInflight', label);
  assertNullableId(revertedProposalId, 'revertedProposalId', label);
  if (typeof cancelledInflight !== 'number' || !Number.isSafeInteger(cancelledInflight) || cancelledInflight < 0) {
    throw new RangeError(`${label}.cancelledInflight must be a non-negative safe integer`);
  }
  if (status === 'reverted') {
    if (snapshot === null) {
      throw new RangeError(`${label}.snapshot must be a committed proposal when status is reverted`);
    }
    assertCommittedProposalRecord(snapshot, `${label}.snapshot`);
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

function readDeniedField(denied: object, key: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(denied, key);
  } catch {
    throw new RangeError(`loop state.denied.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`loop state.denied.${key} must be an own data property`);
  }
  return descriptor.value;
}

function snapshotDenied(raw: unknown): ClosedLoopState['denied'] {
  if (raw === null) return null;
  if (!isPlainObjectOrNull(raw)) throw new RangeError('loop state.denied must be a plain object or null');
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw as object);
  } catch {
    throw new RangeError('loop state.denied keys must be readable');
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !(DENIED_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `loop state.denied has unknown key "${String(key)}" (known: ${DENIED_KEYS.join(', ')})`,
      );
    }
  }
  const reason = readDeniedField(raw as object, 'reason');
  const message = readDeniedField(raw as object, 'message');
  if (typeof reason !== 'string' || !(DENIED_REASONS as readonly string[]).includes(reason)) {
    throw new RangeError('loop state.denied.reason must be blocked, user-lock, or gate-error');
  }
  if (typeof message !== 'string') {
    throw new RangeError('loop state.denied.message must be a string');
  }
  return Object.freeze({ reason, message }) as ClosedLoopState['denied'];
}

function readProposalField(record: object, key: string, label: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    throw new RangeError(`loop state.${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`loop state.${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function validateApplied(raw: unknown): ClosedLoopState['applied'] {
  if (!isPlainObjectOrNull(raw)) throw new RangeError('loop state.applied must be a plain object or null');
  if (raw !== null) {
    readProposalField(raw as object, 'irPrime', 'applied');
    assertProposalKnownKeys(raw as object, COMMITTED_PROPOSAL_KEYS, 'applied');
  }
  return raw as ClosedLoopState['applied'];
}

function validateStaged(raw: unknown): ClosedLoopState['staged'] {
  if (!isPlainObjectOrNull(raw)) throw new RangeError('loop state.staged must be a plain object or null');
  if (raw === null) return null;
  const verdict = readProposalField(raw as object, 'verdict', 'staged');
  if (typeof verdict !== 'string' || !(STAGED_VERDICTS as readonly string[]).includes(verdict)) {
    throw new RangeError('loop state.staged.verdict must be a valid VerdictAction');
  }
  readProposalField(raw as object, 'irPrime', 'staged');
  assertProposalKnownKeys(raw as object, STAGED_PROPOSAL_KEYS, 'staged');
  return raw as ClosedLoopState['staged'];
}

function snapshotLoopState(raw: unknown): ClosedLoopState {
  if (raw === null || typeof raw !== 'object') {
    throw new RangeError('loop state must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    throw new RangeError('loop state must be an object');
  }
  if (isArray) throw new RangeError('loop state must be an object');
  let stateProto: object | null;
  try {
    stateProto = Object.getPrototypeOf(raw);
  } catch {
    throw new RangeError('loop state must be an object');
  }
  if (stateProto !== Object.prototype && stateProto !== null) {
    throw new RangeError('loop state must be a plain object');
  }
  const stateKeys = ['zone', 'surfaceId', 'applied', 'staged', 'denied', 'locked', 'queueFrames', 'resyncRequired'];
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(raw);
  } catch {
    throw new RangeError('loop state keys must be readable');
  }
  for (const key of ownKeys) {
    if (typeof key !== 'string' || !stateKeys.includes(key)) {
      throw new RangeError(`loop state has unknown key "${String(key)}" (known: ${stateKeys.join(', ')})`);
    }
  }
  const zone = readStateField(raw, 'zone');
  const surfaceId = readStateField(raw, 'surfaceId');
  const applied = readStateField(raw, 'applied');
  const staged = readStateField(raw, 'staged');
  const denied = readStateField(raw, 'denied');
  const locked = readStateField(raw, 'locked');
  const queueFrames = readStateField(raw, 'queueFrames');
  const resyncRequired = readStateField(raw, 'resyncRequired');
  if (typeof zone !== 'string') throw new RangeError('loop state.zone must be a string');
  if (typeof surfaceId !== 'string') throw new RangeError('loop state.surfaceId must be a string');
  if (zone.trim() === '') throw new RangeError('loop state.zone must be a non-empty string');
  if (zone.trim() === '*') throw new RangeError('loop state.zone "*" is reserved');
  if (surfaceId.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(surfaceId)) {
    throw new RangeError('loop state.surfaceId must be a non-empty string');
  }
  if (!isPlainObjectOrNull(applied)) throw new RangeError('loop state.applied must be a plain object or null');
  if (!isPlainObjectOrNull(staged)) throw new RangeError('loop state.staged must be a plain object or null');
  const safeApplied = validateApplied(applied);
  const safeStaged = validateStaged(staged);
  const safeDenied = snapshotDenied(denied);
  if (typeof locked !== 'boolean') throw new RangeError('loop state.locked must be a boolean');
  if (typeof queueFrames !== 'number' || !Number.isSafeInteger(queueFrames) || queueFrames < 0) {
    throw new RangeError('loop state.queueFrames must be a non-negative safe integer');
  }
  if (typeof resyncRequired !== 'boolean') throw new RangeError('loop state.resyncRequired must be a boolean');
  return Object.freeze({
    zone,
    surfaceId,
    applied: safeApplied,
    staged: safeStaged,
    denied: safeDenied,
    locked,
    queueFrames,
    resyncRequired,
  });
}

/**
 * `ClosedLoop` → `GateSurface` 桥（1.11 demo app，v3 §6-M1）：
 *
 * - 把 `ClosedLoopState` 字段级映射为 `SurfaceState`（仅丢弃 surfaceId——渲染面不需要）；
 * - `getSnapshot` 缓存：状态不变期间恒返回同一引用（useSyncExternalStore 硬性要求）；
 * - 字段比对决定通知——无变化不 notify（unlock 未锁、revert 无快照等 no-op 路径）；
 * - 交互方法全部委托 ClosedLoop 并回传结果（metrics 事件由 loop 内部 onEvent 直达 SessionMetrics）。
 */
export class LoopBridge implements SurfaceController {
  private readonly loop: ClosedLoop;
  private readonly ops: LoopOps;
  private readonly listeners = new Set<() => void>();
  private snapshot: SurfaceState;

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
    return this.snapshot;
  };

  constructor(loop: ClosedLoop) {
    this.ops = snapshotLoop(loop);
    this.loop = loop;
    this.snapshot = this.mapState(this.ops.state());
  }

  /** 被桥接的闭环（DemoApp 渲染体经此读 metrics） */
  getLoop(): ClosedLoop {
    return this.loop;
  }

  /** 提议一帧（goal 确定性：同 goal 恒同一帧） */
  propose(goal: ProposerGoal): ClosedLoopState {
    return this.runWithSync(() => snapshotLoopState(this.ops.propose(goal)));
  }

  confirm(): CommitResult {
    return this.runWithSync(() => validateCommitResult(this.ops.confirm()));
  }

  abortPreview(): AbortResult {
    return this.runWithSync(() => validateAbortResult(this.ops.discard()));
  }

  revert(steps = 1): RevertResult {
    return this.runWithSync(() => validateRevertResult(this.ops.revert(steps)));
  }

  lock(): void {
    this.runWithSync(() => {
      this.ops.lock();
    });
  }

  unlock(): void {
    this.runWithSync(() => {
      this.ops.unlock();
    });
  }

  private runWithSync<T>(operation: () => T): T {
    let result: T;
    try {
      result = operation();
    } catch (error) {
      // A loop method can mutate state and then throw (observer failure).
      // Sync so snapshots/subscribers observe the landed state, but preserve
      // the primary operation error if a subscriber also throws during sync.
      try {
        this.sync();
      } catch {
        // Secondary sync/listener error must not replace the operation error.
      }
      throw error;
    }
    this.sync();
    return result;
  }

  private mapState(raw: unknown): SurfaceState {
    const state = snapshotLoopState(raw);
    return Object.freeze({
      zone: state.zone,
      applied: state.applied,
      staged: state.staged,
      denied: state.denied,
      locked: state.locked,
      queueFrames: state.queueFrames,
      resyncRequired: state.resyncRequired,
    });
  }

  private sync(): void {
    const next = this.mapState(this.ops.state());
    if (sameSurfaceState(this.snapshot, next)) return;
    this.snapshot = next;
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

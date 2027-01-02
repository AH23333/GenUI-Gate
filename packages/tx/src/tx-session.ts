import { isJsonValue } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import type {
  AbortToken,
  AbortTxResult,
  ActionResolver,
  CommittedBatch,
  CommittedTx,
  CommittedUnit,
  CommitTxResult,
  RebuildOrphan,
  RebuildReport,
  RebuildUnresolvedAction,
  RebuildUnresolvedUnit,
  RollbackTxResult,
  StageTxResult,
  StagedBatch,
  StagedTx,
  StagedUnit,
  TxAction,
} from './types';
import { TxLedger } from './ledger';
import type { TxLedgerEntry } from './ledger';
import { cloneJsonValue } from './json-snapshot';

/**
 * @genui/tx 切片 2/3/5：TxSession 事务状态机（KAN-038/039/041）。
 *
 * 语义（session 提案状态机的动作泛化，KAN-025 同源纪律）：
 * - **状态决策同步、动作执行异步**——stage/stageBatch/abort/lock 同步纯决
 *   策，commit（apply）与 rollback（补偿）是 I/O 边界 await 执行；确定性
 *   纪律覆盖控制流与账落序，不覆盖 I/O 时序；
 * - **单写者**：同会话至多一个 staged 单元——新 stage/stageBatch 顶替旧
 *   staged（superseded-by-newer，KAN-025 同语义）；commit/rollback 互斥
 *   进行中再入 → RangeError fail-loud（宿主 bug 不静默排队）；
 * - **批 = all-or-nothing 原子单元**（KAN-039）：commit 任一动作失败 →
 *   已应用前缀逆序自动补偿（ledger 先记 commit-failed 再记各 revert——
 *   时间序诚实）；补偿也失败 → 孤儿动作数入结果（orphaned > 0 必须查
 *   账本取证，不静默）；
 * - **撤销失败停链 + 重试跳过已补偿**：批撤销按动作逆序，失败留栈可重
 *   试；重试只补未补偿动作（**不要求宿主补偿幂等**）；单元全补偿才出栈；
 * - **inflight 取消（切片 5，session §10 对齐）**：宿主为已提交单元注册
 *   AbortToken；该单元回滚时**先取消全部 token 再执行补偿**（回滚执行
 *   序对齐 session §10：取消 inflight → 恢复）；未注册的存量操作不承诺
 *   取消；commit/rollback 进行中注册 → RangeError（单写者把门延伸）；
 * - **确认把门 fail-closed**：requiresConfirmation 时 commit 必须显式
 *   `confirmed: true`（§9.2 保守默认优先）；
 * - **证据契约 fail-loud**：apply 返回非 JSON 证据 = commit-failed（取证
 *   链断裂是失败不是警告）；
 * - **全操作落哈希链账本**（切片 1）：每条带上下文进链——agent 行为取
 *   证链（第四批③）。
 */

interface StagedSlot {
  readonly unit: StagedUnit;
  /** 单笔 = [action]；批 = 按应用序 */
  readonly actions: readonly TxAction[];
}

interface CommitSlotAction {
  readonly action: TxAction;
  readonly evidence: JsonValue;
  compensated: boolean;
}

interface CommittedSlot {
  readonly unit: CommittedUnit;
  readonly actions: readonly CommitSlotAction[];
  /** 该单元已注册的进行中操作令牌（切片 5）：单元回滚即取消 */
  readonly inflight: AbortToken[];
}

export interface TxSessionOptions {
  /** 注入共享账本（跨会话取证/续链）；默认新账本 */
  readonly ledger?: TxLedger;
}

function errorMessage(error: unknown): string {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    // Revoked proxies can throw even during instanceof.
  }
  if (isError) {
    let current: object | null = error as object;
    for (let depth = 0; current !== null && depth < 64; depth += 1) {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(current, 'message');
        if (descriptor !== undefined) {
          return 'value' in descriptor && typeof descriptor.value === 'string' ? descriptor.value : 'Error';
        }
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
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint' || typeof error === 'symbol') {
    return String(error);
  }
  return `<${typeof error}>`;
}

/** 重建结果（切片 6b）：会话 + 报告——重建即回答「哪些能自动善后、哪些必须人工」 */
export interface RebuildResult {
  readonly session: TxSession;
  readonly report: RebuildReport;
}

/** 重放中的动作行（evidence 来自 commit 条目；compensated 来自 revert 条目） */
interface ReplayedAction {
  readonly kind: string;
  readonly describe: JsonValue;
  readonly evidence: JsonValue;
  compensated: boolean;
}

/** 重放中的存活单元（commit 入栈、全量补偿出栈） */
interface ReplayedUnit {
  readonly txId: string;
  readonly unitType: 'single' | 'batch';
  readonly kind: string | null;
  readonly actions: readonly ReplayedAction[];
  readonly requiresConfirmation: boolean;
}

/** 重放中的 staged 描述（来自 stage 条目；崩溃留 staged 的报告原料） */
interface ReplayedStaged {
  readonly txId: string;
  readonly unitType: 'single' | 'batch';
  readonly kind: string | null;
  readonly actions: readonly { kind: string; describe: JsonValue }[];
  readonly requiresConfirmation: boolean;
}

/** 会话词汇条目的 payload 必为对象（TxSession 写入的形态；违反 = 结构坏，恢复路径 fail-loud） */
function payloadObject(entry: TxLedgerEntry): Record<string, JsonValue> {
  const payload = entry.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new RangeError(`ledger entry ${entry.seq} (${entry.kind}): payload must be an object`);
  }
  return payload as Record<string, JsonValue>;
}

function requireString(payload: Record<string, JsonValue>, key: string, seq: number): string {
  const value = payload[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RangeError(`ledger entry ${seq} (${key}): expected a non-empty string`);
  }
  return value;
}

function requireInt(payload: Record<string, JsonValue>, key: string, seq: number): number {
  const value = payload[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(`ledger entry ${seq} (${key}): expected an integer`);
  }
  return value;
}

function requireDescribe(payload: Record<string, JsonValue>, key: string, seq: number): JsonValue {
  const value = payload[key];
  if (value === undefined || !isJsonValue(value)) {
    throw new RangeError(`ledger entry ${seq} (${key}): expected a JSON value`);
  }
  return value;
}

function txNumberOf(txId: string, seq: number): number {
  const match = /^t([1-9]\d*)$/.exec(txId);
  if (match === null) {
    throw new RangeError(`ledger entry ${seq}: malformed txId ${JSON.stringify(txId)}`);
  }
  const value = Number(match[1]!);
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(value + 1)) {
    throw new RangeError(`ledger entry ${seq}: malformed txId ${JSON.stringify(txId)}`);
  }
  return value;
}

/** 未解析动作的占位实现：apply/rollback 共用一个确定性抛错——回滚停在该单元（复用既有 revert-failed 停链机制），账本记录原因；报告已预先告知宿主 */
function missingAction(kind: string, reason: string): TxAction {
  const fail = async (): Promise<never> => {
    throw new RangeError(`action ${kind} has no live implementation at rebuild (${reason})`);
  };
  return { kind, describe: null, apply: fail, rollback: fail };
}

function toStagedUnit(staged: ReplayedStaged): StagedUnit {
  if (staged.unitType === 'batch') {
    const batch: StagedBatch = {
      unit: 'batch',
      id: staged.txId,
      actions: staged.actions.map((action) => ({ kind: action.kind, describe: action.describe })),
      requiresConfirmation: staged.requiresConfirmation,
    };
    return batch;
  }
  const single: StagedTx = {
    unit: 'single',
    id: staged.txId,
    kind: staged.kind!,
    describe: staged.actions[0]!.describe,
    requiresConfirmation: staged.requiresConfirmation,
  };
  return single;
}

function toCommittedUnit(unit: ReplayedUnit): CommittedUnit {
  if (unit.unitType === 'batch') {
    const batch: CommittedBatch = deepFreeze({
      unit: 'batch',
      id: unit.txId,
      actions: unit.actions.map((action) => ({ kind: action.kind, describe: cloneJson(action.describe) })),
      requiresConfirmation: unit.requiresConfirmation,
      evidence: unit.actions.map((action) => cloneJson(action.evidence)),
    });
    return batch;
  }
  const single: CommittedTx = deepFreeze({
    unit: 'single',
    id: unit.txId,
    kind: unit.kind!,
    describe: cloneJson(unit.actions[0]!.describe),
    requiresConfirmation: unit.requiresConfirmation,
    evidence: cloneJson(unit.actions[0]!.evidence),
  });
  return single;
}

function readActionField(
  action: object,
  key: string,
  errorMessage: string,
  listedKeys: ReadonlySet<string>,
): { present: true; value: unknown } | { present: false } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(action, key);
  } catch {
    throw new RangeError(errorMessage);
  }
  if (descriptor === undefined) {
    if (listedKeys.has(key)) {
      throw new RangeError(`action.${key} must be an own data property`);
    }
    return { present: false };
  }
  if (!('value' in descriptor)) {
    throw new RangeError(`action.${key} must be an own data property`);
  }
  return { present: true, value: descriptor.value };
}

function readResolverActionField(
  action: object,
  key: string,
  errorMessage: string,
): { present: true; value: unknown } | { present: false } {
  let current: object | null = action;
  for (let depth = 0; current !== null && depth < 64; depth += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, key);
    } catch {
      throw new RangeError(errorMessage);
    }
    if (descriptor !== undefined) {
      if (!('value' in descriptor)) throw new RangeError('resolver action.' + key + ' must be a data property');
      return { present: true, value: descriptor.value };
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      throw new RangeError(errorMessage);
    }
  }
  if (current !== null) throw new RangeError('resolver action.' + key + ' prototype chain is too deep');
  return { present: false };
}

const ACTION_KEYS = ['kind', 'describe', 'requiresConfirmation', 'validate', 'apply', 'rollback'] as const;

/** Snapshot action fields via own data descriptors; callbacks keep their original `this`. */
function snapshotAction(action: unknown): TxAction {
  if (action === null || typeof action !== 'object') {
    throw new RangeError('action must be an object');
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(action);
  } catch {
    throw new RangeError('action must be an object');
  }
  if (isArray) throw new RangeError('action must be an object');
  let actionProto: object | null;
  try {
    actionProto = Object.getPrototypeOf(action);
  } catch {
    throw new RangeError('action must be an object');
  }
  if (actionProto !== Object.prototype && actionProto !== null) {
    throw new RangeError('action must be a plain object');
  }
  let actionKeys: (string | symbol)[];
  try {
    actionKeys = Reflect.ownKeys(action);
  } catch {
    throw new RangeError('action keys are not readable');
  }
  const listedActionKeys = new Set<string>();
  for (const key of actionKeys) {
    if (typeof key !== 'string' || !(ACTION_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `action has unknown key "${String(key)}" (known: ${ACTION_KEYS.join(', ')})`,
      );
    }
    listedActionKeys.add(key);
  }
  const kindField = readActionField(
    action,
    'kind',
    'action.kind must be a non-empty string',
    listedActionKeys,
  );
  if (
    !kindField.present ||
    typeof kindField.value !== 'string' ||
    kindField.value.trim() === ''
  ) {
    throw new RangeError('action.kind must be a non-empty string');
  }
  const describeField = readActionField(
    action,
    'describe',
    'action.describe must be a JSON value',
    listedActionKeys,
  );
  if (!describeField.present) {
    throw new RangeError('action.describe must be a JSON value');
  }
  let describeSnapshot: JsonValue;
  try {
    describeSnapshot = cloneJson(describeField.value as JsonValue);
  } catch {
    throw new RangeError('action.describe must be a JSON value');
  }
  const requiresConfirmationField = readActionField(
    action,
    'requiresConfirmation',
    'action.requiresConfirmation must be a data property',
    listedActionKeys,
  );
  if (
    requiresConfirmationField.present &&
    requiresConfirmationField.value !== undefined &&
    typeof requiresConfirmationField.value !== 'boolean'
  ) {
    throw new RangeError('action.requiresConfirmation must be a boolean');
  }
  const validateField = readActionField(
    action,
    'validate',
    'action.validate must be a data property',
    listedActionKeys,
  );
  const applyField = readActionField(
    action,
    'apply',
    'action.apply must be a data property',
    listedActionKeys,
  );
  const rollbackField = readActionField(
    action,
    'rollback',
    'action.rollback must be a data property',
    listedActionKeys,
  );
  if (
    validateField.present &&
    validateField.value !== undefined &&
    typeof validateField.value !== 'function'
  ) {
    throw new RangeError('action.validate must be a function');
  }
  if (!applyField.present || typeof applyField.value !== 'function') {
    throw new RangeError('action.apply must be a function');
  }
  if (!rollbackField.present || typeof rollbackField.value !== 'function') {
    throw new RangeError('action.rollback must be a function');
  }
  const snapshot: Record<string, unknown> = {
    kind: kindField.value,
    describe: describeSnapshot,
    requiresConfirmation:
      requiresConfirmationField.present && requiresConfirmationField.value === true,
  };
  if (validateField.present && validateField.value !== undefined) {
    snapshot['validate'] = (validateField.value as () => void).bind(action);
  }
  snapshot['apply'] = (applyField.value as () => Promise<JsonValue>).bind(action);
  snapshot['rollback'] = (rollbackField.value as (evidence: JsonValue) => Promise<void>).bind(action);
  return snapshot as unknown as TxAction;
}

function snapshotActionList(actions: unknown): TxAction[] {
  let isArray: boolean;
  try {
    isArray = Array.isArray(actions);
  } catch {
    throw new RangeError('stageBatch requires at least one action');
  }
  if (!isArray) throw new RangeError('stageBatch requires at least one action');
  let length: number;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(actions as object, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      throw new RangeError('stageBatch requires at least one action');
    }
    length = descriptor.value;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('stageBatch requires at least one action');
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(actions as object);
  } catch {
    throw new RangeError('stageBatch actions are not readable');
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
    throw new RangeError('stageBatch actions must not carry extra properties');
  }
  if (length === 0) throw new RangeError('stageBatch requires at least one action');
  if (indexCount !== length) {
    throw new RangeError('stageBatch actions must not be sparse');
  }
  const list: TxAction[] = [];
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(actions as object, String(i));
    } catch {
      throw new RangeError(`stageBatch actions[${i}] could not be read`);
    }
    if (descriptor === undefined) {
      throw new RangeError(`stageBatch actions[${i}] must be an own data property`);
    }
    if (!('value' in descriptor)) {
      throw new RangeError(`stageBatch actions[${i}] must be a data property`);
    }
    list.push(descriptor.value as TxAction);
  }
  return list;
}

/** Snapshot a JSON value into session-owned storage (callers may keep mutating their input). */
function cloneJson<T extends JsonValue>(value: T): T {
  return cloneJsonValue(value);
}

/** Freeze session-owned JSON data recursively so exposed units cannot be mutated in place. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** 会话词汇条目种类（其余 kind 视为宿主自记条目，重放时跳过但计数） */
const SESSION_ENTRY_KINDS = new Set([
  'stage',
  'stage-denied',
  'stage-aborted',
  'commit',
  'commit-denied',
  'commit-failed',
  'revert',
  'revert-failed',
  'lock',
  'unlock',
]);

/** 批内全部动作都补偿完成才算单元出栈 */

type OwnRead = { kind: 'data'; value: unknown } | { kind: 'missing' } | { kind: 'unreadable' };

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

export class TxSession {
  private readonly ledger: TxLedger;
  private nextTxNumber = 1;
  private staged: StagedSlot | null = null;
  private readonly committed: CommittedSlot[] = [];
  private locked = false;
  private mutating = false;

  constructor(options: TxSessionOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new RangeError('TxSession options must be an object');
    }
    let isArrayOptions = false;
    try {
      isArrayOptions = Array.isArray(options);
    } catch {
      throw new RangeError('TxSession options must be an object');
    }
    if (isArrayOptions) throw new RangeError('TxSession options must be an object');
    let optionsProto: object | null;
    try {
      optionsProto = Object.getPrototypeOf(options);
    } catch {
      throw new RangeError('TxSession options must be an object');
    }
    if (optionsProto !== Object.prototype && optionsProto !== null) {
      throw new RangeError('TxSession options must be a plain object');
    }
    let optionKeys: (string | symbol)[];
    try {
      optionKeys = Reflect.ownKeys(options);
    } catch {
      throw new RangeError('TxSession options keys are not readable');
    }
    let ledgerListed = false;
    for (const key of optionKeys) {
      // A misspelled option key ("ledgr") used to be ignored: the session
      // silently created a private ledger instead of using the injected one.
      if (typeof key !== 'string' || key !== 'ledger') {
        throw new RangeError(`TxSession options has unknown key "${String(key)}" (known: ledger)`);
      }
      ledgerListed = true;
    }
    const ledgerRead = readOwnField(options, 'ledger');
    if (
      ledgerRead.kind === 'unreadable' ||
      (ledgerRead.kind === 'missing' && ledgerListed)
    ) {
      throw new RangeError('options.ledger must be an own data property');
    }
    const ledger = ledgerRead.kind === 'data' ? ledgerRead.value : undefined;
    if (ledger !== undefined && !(ledger instanceof TxLedger)) {
      throw new RangeError('options.ledger must be a TxLedger');
    }
    this.ledger = ledger ?? new TxLedger();
  }

  getLedger(): TxLedger {
    return this.ledger;
  }

  /**
   * 会话重建（切片 6b）：从既有账本重放全部会话词汇条目，恢复已提交栈
   * （含逐动作 compensated 标记——撤销中间崩溃可续滚、重试跳过已补偿）、
   * 锁态与 txId 计数（跨重启不重号）。活的动作实现由 resolver 按
   * (kind, describe) 重建；解析失败的动作 unresolved——所在单元仍入栈
   * （副作用真实存在）但回滚在该单元停链（missingAction 占位确定性抛错，
   * 复用 revert-failed 停链机制），报告预先告知宿主。
   *
   * 语义要点：
   * - 崩溃留在 staged 的单元**不复活**（账本无法区分「未 apply」与
   *   「apply 中崩溃」，复活 = 双重执行风险）——进报告 pendingStage，
   *   宿主核实后自行处置，getStaged() 返回 null；
   * - revert 带 reason 'commit-atomic' 属失败单元的原子撤销，不碰栈；
   *   其 revert-failed（含撤销中间崩溃留下的未补偿前缀）→ 孤儿进报告，
   *   人工处置；
   * - 结构不变量违反（commit 无匹配 staged、revert 不匹配栈顶、
   *   重放中断原子撤销等）→ RangeError fail-loud：恢复路径宁可拒绝
   *   重建也不静默捏造状态；
   * - 重建假设账本是**单会话日志**（条目无 session id）——多会话共享
   *   一本账本时不可用 rebuild；
   * - 未知 kind 的宿主自记条目跳过（账本是通用取证链），计入
   *   replayedEntries。
   */
  static rebuild(ledger: TxLedger, resolver: ActionResolver): RebuildResult {
    if (typeof resolver !== 'function') {
      throw new RangeError('rebuild requires an ActionResolver function');
    }
    const stack: ReplayedUnit[] = [];
    let staged: ReplayedStaged | null = null;
    let locked = false;
    let nextTx = 1;
    let replayedEntries = 0;
    const orphaned: RebuildOrphan[] = [];
    // 批 commit 原子撤销上下文：补偿失败或中途崩溃时，未补偿前缀 = 孤儿
    let pendingAtomic: {
      txId: string;
      unitType: 'single' | 'batch';
      kinds: readonly string[];
      remaining: number;
    } | null = null;
    let pendingLockAbort = false;
    // 普通 revert 的 step 序列：存活回滚每次 attempt 从 1 递增；崩溃/重启或
    // revert-failed 后下一次 attempt 可重新从 1 开始，因此只允许「紧邻
    // 上一条普通 revert 的 step+1」或「从 1 重置」，其余伪造序列 fail-loud。
    let lastNormalRevertStep: number | null = null;

    const trackTx = (payload: Record<string, JsonValue>, seq: number): string => {
      const txId = requireString(payload, 'txId', seq);
      nextTx = Math.max(nextTx, txNumberOf(txId, seq) + 1);
      return txId;
    };
    // 每个事务只在首次入账（stage / stage-denied）时占用 txId；之后的事件只能引用
    // 已有 id。伪造账本重号会混淆取证与下一次分配的 nextTxId，重放必须 fail-loud。
    const seenTxIds = new Set<string>();
    const startTx = (payload: Record<string, JsonValue>, seq: number): string => {
      const txId = trackTx(payload, seq);
      if (seenTxIds.has(txId)) {
        throw new RangeError(`ledger entry ${seq}: txId ${JSON.stringify(txId)} was already used`);
      }
      seenTxIds.add(txId);
      return txId;
    };

    for (const entry of ledger.getEntries()) {
      replayedEntries += 1;
      if (!SESSION_ENTRY_KINDS.has(entry.kind)) continue;
      const previousNormalRevertStep: number | null = lastNormalRevertStep;
      lastNormalRevertStep = null;
      const seq = entry.seq;
      const payload = payloadObject(entry);
      if (pendingLockAbort && entry.kind !== 'lock') {
        throw new RangeError(`ledger entry ${seq} (${entry.kind}): stage-aborted reason "locked" must be followed by lock`);
      }
      if (pendingAtomic !== null && entry.kind !== 'revert' && entry.kind !== 'revert-failed') {
        throw new RangeError(
          `ledger entry ${seq} (${entry.kind}): interrupted commit-atomic undo of ${pendingAtomic.txId}`,
        );
      }
      switch (entry.kind) {
        case 'stage': {
          const txId = startTx(payload, seq);
          if (locked) {
            throw new RangeError(`ledger entry ${seq} (stage): staged ${txId} while locked`);
          }
          const unitType = payload.unitType;
          if (unitType !== 'single' && unitType !== 'batch') {
            throw new RangeError(`ledger entry ${seq} (stage): unitType must be 'single' or 'batch'`);
          }
          if (staged !== null) {
            throw new RangeError(
              `ledger entry ${seq} (stage): staged ${staged.txId} was never aborted or committed`,
            );
          }
          if (typeof payload.requiresConfirmation !== 'boolean') {
            throw new RangeError(
              `ledger entry ${seq} (stage): requiresConfirmation must be a boolean`,
            );
          }
          const requiresConfirmation = payload.requiresConfirmation;
          if (unitType === 'batch') {
            const rawActions = payload.actions;
            if (!Array.isArray(rawActions) || rawActions.length === 0) {
              throw new RangeError(`ledger entry ${seq} (stage): batch actions must be a non-empty array`);
            }
            const actions = rawActions.map((raw, index) => {
              if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
                throw new RangeError(`ledger entry ${seq} (stage): actions[${index}] must be an object`);
              }
              const record = raw as Record<string, JsonValue>;
              return {
                kind: requireString(record, 'actionKind', seq),
                describe: requireDescribe(record, 'describe', seq),
              };
            });
            staged = { txId, unitType: 'batch', kind: null, actions, requiresConfirmation };
          } else {
            const kind = requireString(payload, 'actionKind', seq);
            const describe = requireDescribe(payload, 'describe', seq);
            staged = { txId, unitType: 'single', kind, actions: [{ kind, describe }], requiresConfirmation };
          }
          break;
        }
        case 'stage-denied': {
          startTx(payload, seq);
          if (
            payload.reason !== 'locked' &&
            payload.reason !== 'validation' &&
            payload.reason !== 'ledger-depth'
          ) {
            throw new RangeError(
              `ledger entry ${seq} (stage-denied): reason must be one of "locked", "validation", "ledger-depth"`,
            );
          }
          if (payload.unitType !== 'single' && payload.unitType !== 'batch') {
            throw new RangeError(
              `ledger entry ${seq} (stage-denied): unitType must be 'single' or 'batch'`,
            );
          }
          if (payload.unitType === 'single') {
            if (payload.reason === 'locked' || payload.reason === 'validation') {
              requireString(payload, 'actionKind', seq);
              if (payload.reason === 'validation' && typeof payload.error !== 'string') {
                throw new RangeError(`ledger entry ${seq} (stage-denied): error must be a string`);
              }
            }
          } else if (payload.reason === 'locked') {
            const actionCount = requireInt(payload, 'actionCount', seq);
            if (actionCount < 1) {
              throw new RangeError(
                `ledger entry ${seq} (stage-denied): actionCount must be a positive integer`,
              );
            }
          } else if (payload.reason === 'validation') {
            const failedActionIndex = requireInt(payload, 'failedActionIndex', seq);
            if (failedActionIndex < 0) {
              throw new RangeError(
                `ledger entry ${seq} (stage-denied): failedActionIndex must be a non-negative integer`,
              );
            }
            requireString(payload, 'actionKind', seq);
            if (typeof payload.error !== 'string') {
              throw new RangeError(`ledger entry ${seq} (stage-denied): error must be a string`);
            }
          }
          if (payload.reason === 'locked' && !locked) {
            throw new RangeError(
              `ledger entry ${seq} (stage-denied): reason "locked" requires the session to be locked`,
            );
          }
          if (payload.reason !== 'locked' && locked) {
            throw new RangeError(
              `ledger entry ${seq} (stage-denied): reason "${payload.reason}" cannot occur while the session is locked`,
            );
          }
          break;
        }
        case 'stage-aborted': {
          const txId = trackTx(payload, seq);
          if (staged === null || staged.txId !== txId) {
            throw new RangeError(
              `ledger entry ${seq} (stage-aborted): no staged transaction matching ${JSON.stringify(txId)}`,
            );
          }
          if (
            payload.reason !== 'locked' &&
            payload.reason !== 'superseded-by-newer' &&
            payload.reason !== 'user-abort'
          ) {
            throw new RangeError(
              `ledger entry ${seq} (stage-aborted): reason must be one of "locked", "superseded-by-newer", "user-abort"`,
            );
          }
          if (payload.reason === 'locked') {
            if (locked) {
              throw new RangeError(`ledger entry ${seq} (stage-aborted): locked abort cannot occur while already locked`);
            }
            pendingLockAbort = true;
          } else if (locked) {
            throw new RangeError(`ledger entry ${seq} (stage-aborted): reason "${payload.reason}" cannot occur while locked`);
          }
          staged = null;
          break;
        }
        case 'commit': {
          const txId = trackTx(payload, seq);
          if (staged === null || staged.txId !== txId) {
            throw new RangeError(
              `ledger entry ${seq} (commit): no staged transaction matching ${JSON.stringify(txId)}`,
            );
          }
          const unitType = payload.unitType;
          if (unitType !== staged.unitType) {
            throw new RangeError(`ledger entry ${seq} (commit): unitType mismatch for ${txId}`);
          }
          const actions: ReplayedAction[] = [];
          if (unitType === 'batch') {
            const rawActions = payload.actions;
            if (!Array.isArray(rawActions) || rawActions.length !== staged.actions.length) {
              throw new RangeError(`ledger entry ${seq} (commit): batch actions must match the staged unit`);
            }
            for (let i = 0; i < rawActions.length; i++) {
              const raw = rawActions[i]!;
              if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
                throw new RangeError(`ledger entry ${seq} (commit): actions[${i}] must be an object`);
              }
              const record = raw as Record<string, JsonValue>;
              const kind = requireString(record, 'actionKind', seq);
              if (kind !== staged.actions[i]!.kind) {
                throw new RangeError(`ledger entry ${seq} (commit): actionKind mismatch at index ${i}`);
              }
              actions.push({
                kind,
                describe: staged.actions[i]!.describe,
                evidence: requireDescribe(record, 'evidence', seq),
                compensated: false,
              });
            }
          } else {
            const kind = requireString(payload, 'actionKind', seq);
            if (kind !== staged.kind) {
              throw new RangeError(`ledger entry ${seq} (commit): actionKind mismatch`);
            }
            actions.push({
              kind,
              describe: staged.actions[0]!.describe,
              evidence: requireDescribe(payload, 'evidence', seq),
              compensated: false,
            });
          }
          stack.push({
            txId,
            unitType,
            kind: staged.kind,
            actions,
            requiresConfirmation: staged.requiresConfirmation,
          });
          staged = null;
          break;
        }
        case 'commit-denied': {
          const txId = trackTx(payload, seq);
          if (staged === null || staged.txId !== txId) {
            throw new RangeError(
              `ledger entry ${seq} (commit-denied): no staged transaction matching ${JSON.stringify(txId)}`,
            );
          }
          if (!staged.requiresConfirmation) {
            throw new RangeError(
              `ledger entry ${seq} (commit-denied): staged ${txId} does not require confirmation`,
            );
          }
          if (payload.reason !== 'confirmation-required') {
            throw new RangeError(
              `ledger entry ${seq} (commit-denied): reason must be "confirmation-required"`,
            );
          }
          break;
        }
        case 'commit-failed': {
          const txId = trackTx(payload, seq);
          if (staged === null || staged.txId !== txId) {
            throw new RangeError(
              `ledger entry ${seq} (commit-failed): no staged transaction matching ${JSON.stringify(txId)}`,
            );
          }
          if (payload.unitType !== staged.unitType) {
            throw new RangeError(`ledger entry ${seq} (commit-failed): unitType mismatch for ${txId}`);
          }
          if (typeof payload.error !== 'string') {
            throw new RangeError(`ledger entry ${seq} (commit-failed): error must be a string`);
          }
          const rawApplied = payload.appliedEvidence;
          if (!Array.isArray(rawApplied)) {
            throw new RangeError(`ledger entry ${seq} (commit-failed): appliedEvidence must be an array`);
          }
          if (rawApplied.length > staged.actions.length) {
            throw new RangeError(`ledger entry ${seq} (commit-failed): appliedEvidence exceeds staged actions`);
          }
          const failedAtIndex = requireInt(payload, 'failedAtIndex', seq);
          if (failedAtIndex !== rawApplied.length || failedAtIndex >= staged.actions.length) {
            throw new RangeError(
              `ledger entry ${seq} (commit-failed): failedAtIndex must equal appliedEvidence length and precede a staged action`,
            );
          }
          const rawUnrecordable = payload.unrecordableAction;
          let unrecordableKind: string | undefined;
          if (rawUnrecordable !== undefined) {
            if (typeof rawUnrecordable !== 'object' || rawUnrecordable === null || Array.isArray(rawUnrecordable)) {
              throw new RangeError(`ledger entry ${seq} (commit-failed): unrecordableAction must be an object`);
            }
            const unrecordable = rawUnrecordable as Record<string, JsonValue>;
            const actionIndex = requireInt(unrecordable, 'actionIndex', seq);
            unrecordableKind = requireString(unrecordable, 'actionKind', seq);
            if (actionIndex !== rawApplied.length || actionIndex >= staged.actions.length) {
              throw new RangeError(`ledger entry ${seq} (commit-failed): unrecordable action index does not follow applied evidence`);
            }
            if (unrecordableKind !== staged.actions[actionIndex]!.kind) {
              throw new RangeError(`ledger entry ${seq} (commit-failed): unrecordable action kind mismatch`);
            }
          }
          const appliedKinds = staged.actions.slice(0, rawApplied.length).map((action) => action.kind);
          if (unrecordableKind !== undefined) appliedKinds.push(unrecordableKind);
          pendingAtomic =
            appliedKinds.length > 0
              ? {
                  txId,
                  unitType: staged.unitType,
                  kinds: appliedKinds,
                  remaining: appliedKinds.length,
                }
              : null;
          staged = null;
          break;
        }
        case 'revert': {
          const txId = trackTx(payload, seq);
          if (payload.reason !== undefined && payload.reason !== 'commit-atomic') {
            throw new RangeError(
              `ledger entry ${seq} (revert): reason must be absent or "commit-atomic"`,
            );
          }
          const step = requireInt(payload, 'step', seq);
          if (step < 1) {
            throw new RangeError(`ledger entry ${seq} (revert): step must be a positive integer`);
          }
          const reason = payload.reason === 'commit-atomic' ? 'commit-atomic' : null;
          if (reason === 'commit-atomic') {
            if (pendingAtomic === null || pendingAtomic.txId !== txId) {
              throw new RangeError(
                `ledger entry ${seq} (revert): no pending commit-atomic undo matching ${JSON.stringify(txId)}`,
              );
            }
            if (payload.unitType !== pendingAtomic.unitType) {
              throw new RangeError(`ledger entry ${seq} (revert): unitType mismatch for ${txId}`);
            }
            const actionIndex = requireInt(payload, 'actionIndex', seq);
            if (actionIndex !== pendingAtomic.remaining - 1) {
              throw new RangeError(
                `ledger entry ${seq} (revert): actionIndex ${actionIndex} does not match the atomic undo position`,
              );
            }
            const kind = requireString(payload, 'actionKind', seq);
            if (kind !== pendingAtomic.kinds[actionIndex]) {
              throw new RangeError(`ledger entry ${seq} (revert): actionKind mismatch at index ${actionIndex}`);
            }
            const expectedStep = pendingAtomic.kinds.length - actionIndex;
            if (step !== expectedStep) {
              throw new RangeError(
                `ledger entry ${seq} (revert): commit-atomic step ${step} does not match expected ${expectedStep}`,
              );
            }
            pendingAtomic.remaining -= 1;
            if (pendingAtomic.remaining <= 0) pendingAtomic = null;
            break;
          }
          if (pendingAtomic !== null) {
            throw new RangeError(
              `ledger entry ${seq} (revert): interrupted commit-atomic undo of ${pendingAtomic.txId}`,
            );
          }
          const top = stack[stack.length - 1];
          if (top === undefined || top.txId !== txId) {
            throw new RangeError(
              `ledger entry ${seq} (revert): no committed unit matching ${JSON.stringify(txId)} at stack top`,
            );
          }
          if (payload.unitType !== top.unitType) {
            throw new RangeError(`ledger entry ${seq} (revert): unitType mismatch for ${txId}`);
          }
          const actionIndex = requireInt(payload, 'actionIndex', seq);
          if (actionIndex < 0 || actionIndex >= top.actions.length) {
            throw new RangeError(`ledger entry ${seq} (revert): actionIndex ${actionIndex} out of bounds for ${txId}`);
          }
          if (top.actions[actionIndex]!.compensated) {
            throw new RangeError(
              `ledger entry ${seq} (revert): action ${actionIndex} of ${txId} already compensated`,
            );
          }
          let expectedIndex = -1;
          for (let i = top.actions.length - 1; i >= 0; i--) {
            if (!top.actions[i]!.compensated) {
              expectedIndex = i;
              break;
            }
          }
          if (actionIndex !== expectedIndex) {
            throw new RangeError(
              `ledger entry ${seq} (revert): actionIndex ${actionIndex} is out of order; next uncompensated action is ${expectedIndex}`,
            );
          }
          const kind = requireString(payload, 'actionKind', seq);
          if (kind !== top.actions[actionIndex]!.kind) {
            throw new RangeError(`ledger entry ${seq} (revert): actionKind mismatch at index ${actionIndex}`);
          }
          if (previousNormalRevertStep === null) {
            if (step !== 1) {
              throw new RangeError(
                `ledger entry ${seq} (revert): step ${step} must be 1 at the start of a rollback attempt`,
              );
            }
          } else if (step !== 1 && step !== previousNormalRevertStep + 1) {
            throw new RangeError(
              `ledger entry ${seq} (revert): step ${step} must be 1 or ${previousNormalRevertStep + 1}`,
            );
          }
          if (payload.cancelledInflight !== undefined) {
            const cancelledInflight = requireInt(payload, 'cancelledInflight', seq);
            if (!Number.isSafeInteger(cancelledInflight) || cancelledInflight < 1) {
              throw new RangeError(
                `ledger entry ${seq} (revert): cancelledInflight must be a positive integer`,
              );
            }
          }
          top.actions[actionIndex]!.compensated = true;
          if (top.actions.every((action) => action.compensated)) {
            stack.pop();
          } else {
            lastNormalRevertStep = step;
          }
          break;
        }
        case 'revert-failed': {
          const txId = trackTx(payload, seq);
          if (payload.reason !== undefined && payload.reason !== 'commit-atomic') {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): reason must be absent or "commit-atomic"`,
            );
          }
          if (typeof payload.error !== 'string') {
            throw new RangeError(`ledger entry ${seq} (revert-failed): error must be a string`);
          }
          const reason = payload.reason === 'commit-atomic' ? 'commit-atomic' : null;
          if (reason === 'commit-atomic') {
            if (pendingAtomic === null || pendingAtomic.txId !== txId) {
              throw new RangeError(
                `ledger entry ${seq} (revert-failed): no pending commit-atomic undo matching ${JSON.stringify(txId)}`,
              );
            }
            if (payload.unitType !== pendingAtomic.unitType) {
              throw new RangeError(`ledger entry ${seq} (revert-failed): unitType mismatch for ${txId}`);
            }
            const actionIndex = requireInt(payload, 'actionIndex', seq);
            if (actionIndex !== pendingAtomic.remaining - 1) {
              throw new RangeError(
                `ledger entry ${seq} (revert-failed): actionIndex ${actionIndex} does not match the atomic undo position`,
              );
            }
            const kind = requireString(payload, 'actionKind', seq);
            if (kind !== pendingAtomic.kinds[actionIndex]) {
              throw new RangeError(`ledger entry ${seq} (revert-failed): actionKind mismatch at index ${actionIndex}`);
            }
            for (let i = 0; i <= actionIndex; i++) {
              orphaned.push({ txId, actionIndex: i, kind: pendingAtomic.kinds[i]! });
            }
            pendingAtomic = null;
            break;
          }
          if (pendingAtomic !== null) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): interrupted commit-atomic undo of ${pendingAtomic.txId}`,
            );
          }
          const top = stack[stack.length - 1];
          if (top === undefined || top.txId !== txId) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): no committed unit matching ${JSON.stringify(txId)} at stack top`,
            );
          }
          if (payload.unitType !== top.unitType) {
            throw new RangeError(`ledger entry ${seq} (revert-failed): unitType mismatch for ${txId}`);
          }
          const actionIndex = requireInt(payload, 'actionIndex', seq);
          if (actionIndex < 0 || actionIndex >= top.actions.length) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): actionIndex ${actionIndex} out of bounds for ${txId}`,
            );
          }
          if (top.actions[actionIndex]!.compensated) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): action ${actionIndex} of ${txId} already compensated`,
            );
          }
          let expectedIndex = -1;
          for (let i = top.actions.length - 1; i >= 0; i--) {
            if (!top.actions[i]!.compensated) {
              expectedIndex = i;
              break;
            }
          }
          if (actionIndex !== expectedIndex) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): actionIndex ${actionIndex} is out of order; next uncompensated action is ${expectedIndex}`,
            );
          }
          const kind = requireString(payload, 'actionKind', seq);
          if (kind !== top.actions[actionIndex]!.kind) {
            throw new RangeError(`ledger entry ${seq} (revert-failed): actionKind mismatch at index ${actionIndex}`);
          }
          const remainingActions = requireInt(payload, 'remainingActions', seq);
          if (remainingActions < 1) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): remainingActions must be a positive integer`,
            );
          }
          const remainingSteps = requireInt(payload, 'remainingSteps', seq);
          if (remainingSteps < 1) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): remainingSteps must be a positive integer`,
            );
          }
          const uncompensatedCount = top.actions.filter((action) => !action.compensated).length;
          if (remainingActions !== uncompensatedCount) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): remainingActions ${remainingActions} does not match ${uncompensatedCount} uncompensated actions`,
            );
          }
          if (remainingSteps > stack.length) {
            throw new RangeError(
              `ledger entry ${seq} (revert-failed): remainingSteps ${remainingSteps} exceeds pending stack depth ${stack.length}`,
            );
          }
          if (payload.cancelledInflight !== undefined) {
            const cancelledInflight = requireInt(payload, 'cancelledInflight', seq);
            if (!Number.isSafeInteger(cancelledInflight) || cancelledInflight < 1) {
              throw new RangeError(
                `ledger entry ${seq} (revert-failed): cancelledInflight must be a positive integer`,
              );
            }
          }
          // 失败动作保持未补偿、单元留栈——重试只补未补偿动作（与存活会话语义一致）
          break;
        }
        case 'lock': {
          // 存活会话 lock() 先写 stage-aborted（若有 staged）再写 lock；账本里
          // lock 时仍有 staged 说明记录被篡改或乱序，不能让 pendingStage 与
          // locked 同时成立（解锁后会复活本应被中止的提案）。
          if (staged !== null) {
            throw new RangeError(`ledger entry ${seq} (lock): staged ${staged.txId} was not aborted before locking`);
          }
          pendingLockAbort = false;
          locked = true;
          break;
        }
        case 'unlock': {
          locked = false;
          break;
        }
      }
    }
    if (pendingLockAbort) {
      throw new RangeError('ledger ends with stage-aborted reason "locked" not followed by lock');
    }
    // 撤销中途崩溃：原子撤销未走完，未补偿前缀 = 孤儿（人工处置）
    if (pendingAtomic !== null) {
      for (let i = 0; i < pendingAtomic.remaining; i++) {
        orphaned.push({ txId: pendingAtomic.txId, actionIndex: i, kind: pendingAtomic.kinds[i]! });
      }
    }

    const pendingStage: StagedUnit[] = staged === null ? [] : [toStagedUnit(staged)];

    // 组装会话：同类静态方法注入私有状态；staged 不复活（getStaged() 为 null）
    const session = new TxSession({ ledger });
    session.nextTxNumber = nextTx;
    session.locked = locked;
    const unresolved: RebuildUnresolvedUnit[] = [];
    let resolvedUnits = 0;
    for (const unit of stack) {
      const slotActions: CommitSlotAction[] = [];
      const unresolvedActions: RebuildUnresolvedAction[] = [];
      for (let i = 0; i < unit.actions.length; i++) {
        const replayedAction = unit.actions[i]!;
        if (replayedAction.compensated) {
          slotActions.push({
            action: missingAction(replayedAction.kind, 'action was already compensated'),
            evidence: replayedAction.evidence,
            compensated: true,
          });
          continue;
        }
        let live: TxAction | null = null;
        let failureReason: string | null = null;
        try {
          const candidate = resolver(replayedAction.kind, replayedAction.describe);
          if (typeof candidate !== 'object' || candidate === null) {
            failureReason = 'resolver returned a non-object';
          } else {
            const apply = readResolverActionField(candidate, 'apply', 'resolver apply is not readable');
            const rollback = readResolverActionField(candidate, 'rollback', 'resolver rollback is not readable');
            const kind = readResolverActionField(candidate, 'kind', 'resolver kind is not readable');
            if (!apply.present || typeof apply.value !== 'function' || !rollback.present || typeof rollback.value !== 'function') {
              failureReason = 'resolver result lacks apply/rollback functions';
            } else if (!kind.present || kind.value !== replayedAction.kind) {
              const label = kind.present && typeof kind.value === 'string' ? JSON.stringify(kind.value) : '<invalid>';
              failureReason = `resolver returned kind ${label} but ledger recorded ${JSON.stringify(replayedAction.kind)}`;
            } else {
              // Own the action metadata and callbacks, just as stage does.
              // Resolver-side mutation must not alter future revert records.
              live = Object.freeze({
                kind: replayedAction.kind,
                describe: replayedAction.describe,
                apply: (apply.value as TxAction['apply']).bind(candidate),
                rollback: (rollback.value as TxAction['rollback']).bind(candidate),
              });
            }
          }
        } catch (error) {
          failureReason = errorMessage(error);
        }
        if (live !== null) {
          slotActions.push({
            action: live,
            evidence: replayedAction.evidence,
            compensated: replayedAction.compensated,
          });
        } else {
          unresolvedActions.push({ actionIndex: i, kind: replayedAction.kind, reason: failureReason! });
          slotActions.push({
            action: missingAction(replayedAction.kind, failureReason!),
            evidence: replayedAction.evidence,
            compensated: replayedAction.compensated,
          });
        }
      }
      if (unresolvedActions.length > 0) {
        unresolved.push({ txId: unit.txId, unitType: unit.unitType, unresolved: unresolvedActions });
      } else {
        resolvedUnits += 1;
      }
      session.committed.push({ unit: toCommittedUnit(unit), actions: slotActions, inflight: [] });
    }

    const report: RebuildReport = {
      liveUnits: stack.length,
      resolvedUnits,
      unresolved,
      pendingStage,
      orphaned,
      locked,
      nextTxId: `t${nextTx}`,
      replayedEntries,
    };
    return { session, report };
  }

  /** 已提交事务单元，提交序（只读副本） */
  getCommitted(): readonly CommittedUnit[] {
    return this.committed.map((slot) => slot.unit);
  }

  getStaged(): StagedUnit | null {
    return this.staged?.unit ?? null;
  }

  /**
   * 注册进行中宿主操作（切片 5，session §10 对齐）：该单元回滚即取消。
   * - 只接受已提交单元的 id（staged/未知/已回滚 → RangeError fail-loud）；
   * - token 必须暴露 abort()（宿主可用 AbortController 适配）；
   * - commit/rollback 进行中注册 → RangeError（单写者把门延伸）；
   * - 未注册的存量操作不承诺取消。
   */
  registerInflight(txId: string, token: AbortToken): void {
    if (typeof txId !== 'string' || txId === '') {
      throw new RangeError('txId must be a non-empty string');
    }
    const abort = readAbortMethod(token);
    if (abort === null) {
      throw new RangeError('inflight token must expose an abort() function');
    }
    if (this.mutating) {
      throw new RangeError('cannot register inflight while a commit/rollback is in flight (single-writer contract)');
    }
    const slot = this.committed.find((entry) => entry.unit.id === txId);
    if (slot === undefined) {
      throw new RangeError(`no committed transaction with id ${txId}`);
    }
    slot.inflight.push({
      abort: () => {
        abort.call(token);
      },
    });
  }

  isLocked(): boolean {
    return this.locked;
  }

  lock(): void {
    this.assertNotMutating('lock');
    const staged = this.staged;
    this.locked = true;
    if (staged !== null) {
      this.staged = null;
      this.ledger.append('stage-aborted', { txId: staged.unit.id, reason: 'locked' });
    }
    this.ledger.append('lock', {});
  }

  unlock(): void {
    this.assertNotMutating('unlock');
    this.locked = false;
    this.ledger.append('unlock', {});
  }

  /** 分配下一个规范 txId；号段到达安全整数上界时 fail-loud，避免生成重建拒收的 id */
  private allocateTxId(): string {
    if (!Number.isSafeInteger(this.nextTxNumber) || this.nextTxNumber >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError('transaction id space exhausted');
    }
    const id = `t${this.nextTxNumber}`;
    this.nextTxNumber += 1;
    return id;
  }

  /** 单笔 stage（切片 2 语义不变） */
  stage(action: TxAction): StageTxResult {
    const snapshot = snapshotAction(action);
    this.assertNotMutating('stage');
    // 每次 stage 尝试消费一个 id（denied 尝试也入账——取证链上 txId 无歧义）
    const id = this.allocateTxId();
    const tx: StagedTx = deepFreeze({
      unit: 'single',
      id,
      kind: snapshot.kind,
      describe: cloneJson(snapshot.describe),
      requiresConfirmation: snapshot.requiresConfirmation === true,
    });

    if (this.locked) {
      this.ledger.append('stage-denied', {
        reason: 'locked',
        txId: id,
        unitType: 'single',
        actionKind: tx.kind,
      });
      return {
        status: 'denied-locked',
        tx: null,
        abortedPreviousId: null,
        error: null,
        failedActionIndex: null,
      };
    }
    if (snapshot.validate !== undefined) {
      try {
        snapshot.validate();
      } catch (error) {
        const message = errorMessage(error);
        this.ledger.append('stage-denied', {
          reason: 'validation',
          txId: id,
          unitType: 'single',
          actionKind: tx.kind,
          error: message,
        });
        return {
          status: 'denied-validation',
          tx: null,
          abortedPreviousId: null,
          error: message,
          failedActionIndex: null,
        };
      }
    }
    return this.commitStage({ unit: tx, actions: [snapshot] });
  }

  /**
   * 批 stage（KAN-039）：all-or-nothing 原子单元。
   * 逐动作校验（validate），任一失败整批拒绝（failedActionIndex 定位）；
   * 任一动作要求确认则整批要求确认。空批 RangeError fail-loud。
   */
  stageBatch(actions: readonly TxAction[]): StageTxResult {
    const actionList = snapshotActionList(actions).map((action) => snapshotAction(action));
    this.assertNotMutating('stageBatch');
    const id = this.allocateTxId();
    const tx: StagedBatch = deepFreeze({
      unit: 'batch',
      id,
      actions: actionList.map((action) => ({ kind: action.kind, describe: cloneJson(action.describe) })),
      requiresConfirmation: actionList.some((action) => action.requiresConfirmation === true),
    });

    if (this.locked) {
      this.ledger.append('stage-denied', {
        reason: 'locked',
        txId: id,
        unitType: 'batch',
        actionCount: actionList.length,
      });
      return {
        status: 'denied-locked',
        tx: null,
        abortedPreviousId: null,
        error: null,
        failedActionIndex: null,
      };
    }
    for (let i = 0; i < actionList.length; i++) {
      const action = actionList[i]!;
      if (action.validate === undefined) continue;
      try {
        action.validate();
      } catch (error) {
        const message = errorMessage(error);
        this.ledger.append('stage-denied', {
          reason: 'validation',
          txId: id,
          unitType: 'batch',
          failedActionIndex: i,
          actionKind: action.kind,
          error: message,
        });
        return {
          status: 'denied-validation',
          tx: null,
          abortedPreviousId: null,
          error: message,
          failedActionIndex: i,
        };
      }
    }
    return this.commitStage({ unit: tx, actions: [...actionList] });
  }

  /** 校验通过的 stage 落位：顶替旧 staged + 账本 stage 条目 */
  private commitStage(slot: StagedSlot): StageTxResult {
    const abortedPreviousId = this.staged?.unit.id ?? null;
    const stagePayload: JsonValue = slot.unit.unit === 'batch'
      ? {
          txId: slot.unit.id,
          unitType: 'batch',
          actions: slot.unit.actions.map((entry) => ({ actionKind: entry.kind, describe: entry.describe })),
          requiresConfirmation: slot.unit.requiresConfirmation,
        }
      : {
          txId: slot.unit.id,
          unitType: 'single',
          actionKind: slot.unit.kind,
          describe: slot.unit.describe,
          requiresConfirmation: slot.unit.requiresConfirmation,
        };
    // Preflight both records before aborting the current stage. A valid JSON
    // describe can still exceed canonical depth once wrapped in a ledger entry.
    try {
      this.ledger.assertCanAppend('stage', stagePayload);
    } catch (error) {
      this.ledger.append('stage-denied', {
        reason: 'ledger-depth',
        txId: slot.unit.id,
        unitType: slot.unit.unit,
      });
      throw error;
    }
    if (this.staged !== null) {
      const abortPayload = {
        txId: abortedPreviousId,
        reason: 'superseded-by-newer',
      };
      this.ledger.assertCanAppend('stage-aborted', abortPayload);
      this.ledger.append('stage-aborted', abortPayload);
    }
    this.ledger.append('stage', stagePayload);
    this.staged = slot;
    return {
      status: 'staged',
      tx: slot.unit,
      abortedPreviousId,
      error: null,
      failedActionIndex: null,
    };
  }

  /** 撤销未提交的 staged（apply 从未执行，无需补偿） */
  abort(): AbortTxResult {
    this.assertNotMutating('abort');
    const staged = this.staged;
    if (staged === null) {
      return { status: 'no-staged', abortedId: null };
    }
    this.staged = null;
    this.ledger.append('stage-aborted', { txId: staged.unit.id, reason: 'user-abort' });
    return { status: 'aborted', abortedId: staged.unit.id };
  }

  async commit(confirmed = false): Promise<CommitTxResult> {
    this.beginMutation('commit');
    try {
      return await this.commitInner(confirmed);
    } finally {
      this.mutating = false;
    }
  }

  private async commitInner(confirmed: boolean): Promise<CommitTxResult> {
    const slot = this.staged;
    if (slot === null) {
      return { status: 'no-staged', tx: null, error: null, compensated: 0, orphaned: 0 };
    }
    if (slot.unit.requiresConfirmation && confirmed !== true) {
      this.ledger.append('commit-denied', {
        txId: slot.unit.id,
        reason: 'confirmation-required',
      });
      return {
        status: 'confirmation-required',
        tx: null,
        error: null,
        compensated: 0,
        orphaned: 0,
      };
    }

    // 依序 apply，收集能完整写入成功/失败账本条目的证据
    const applied: CommitSlotAction[] = [];
    let failure: { index: number; message: string } | null = null;
    let unrecordableAction: { index: number; action: CommitSlotAction } | undefined;
    for (let i = 0; i < slot.actions.length; i++) {
      const action = slot.actions[i]!;
      let rawEvidence: JsonValue | undefined;
      let evidence: JsonValue | undefined;
      let applyReturned = false;
      try {
        rawEvidence = await action.apply();
        applyReturned = true;
        try {
          evidence = deepFreeze(cloneJson(rawEvidence as JsonValue));
        } catch {
          throw new RangeError(
            'apply() must return a JSON evidence value embeddable in the ledger (within depth limits)',
          );
        }
        const prospective = [...applied, { action, evidence, compensated: false }];
        const commitPayload: JsonValue = slot.unit.unit === 'batch'
          ? { txId: slot.unit.id, unitType: 'batch', actions: prospective.map((entry) => ({ actionKind: entry.action.kind, evidence: entry.evidence })) }
          : { txId: slot.unit.id, unitType: 'single', actionKind: action.kind, evidence };
        const failedPayload: JsonValue = {
          txId: slot.unit.id,
          unitType: slot.unit.unit === 'batch' ? 'batch' : 'single',
          failedAtIndex: i,
          error: 'preflight',
          appliedEvidence: prospective.map((entry) => entry.evidence),
        };
        this.ledger.assertCanAppend('commit', commitPayload);
        this.ledger.assertCanAppend('commit-failed', failedPayload);
      } catch (error) {
        const detail = errorMessage(error);
        failure = {
          index: i,
          message: detail === 'value must be a JSON value' || detail === 'payload must be a JSON value' || detail.includes('ledger canonical JSON depth')
            ? 'apply() must return a JSON evidence value embeddable in the ledger (within depth limits)'
            : detail,
        };
        if (applyReturned) {
          unrecordableAction = {
            index: i,
            action: { action, evidence: (evidence ?? rawEvidence) as JsonValue, compensated: false },
          };
        }
        break;
      }
      applied.push({ action, evidence: evidence!, compensated: false });
    }

    if (failure !== null) {
      return this.atomicUndo(slot, applied, failure, unrecordableAction);
    }

    const unit = this.buildCommittedUnit(slot, applied);
    if (unit.unit === 'batch') {
      this.ledger.append('commit', {
        txId: unit.id,
        unitType: 'batch',
        actions: applied.map((entry) => ({
          actionKind: entry.action.kind,
          evidence: entry.evidence,
        })),
      });
    } else {
      this.ledger.append('commit', {
        txId: unit.id,
        unitType: 'single',
        actionKind: unit.kind,
        evidence: unit.evidence,
      });
    }
    this.staged = null;
    this.committed.push({ unit, actions: applied, inflight: [] });
    return { status: 'committed', tx: unit, error: null, compensated: 0, orphaned: 0 };
  }

  /** 批失败原子撤销：已应用前缀逆序补偿；账本时间序 = 失败 → 各撤销 */
  private async atomicUndo(
    slot: StagedSlot,
    applied: readonly CommitSlotAction[],
    failure: { index: number; message: string },
    unrecordableAction?: { index: number; action: CommitSlotAction },
  ): Promise<CommitTxResult> {
    const unitType = slot.unit.unit === 'batch' ? 'batch' : 'single';
    // appliedEvidence 落账：补偿失败产生孤儿时，宿主凭账本仍能拿到
    // 孤儿动作的回滚句柄（orphaned > 0 必须查账本取证——账本必须够查）
    this.ledger.append('commit-failed', {
      txId: slot.unit.id,
      unitType,
      failedAtIndex: failure.index,
      error: failure.message,
      appliedEvidence: applied.map((entry) => entry.evidence),
      ...(unrecordableAction !== undefined
        ? {
            unrecordableAction: {
              actionIndex: unrecordableAction.index,
              actionKind: unrecordableAction.action.action.kind,
            },
          }
        : {}),
    });
    this.staged = null;
    let compensated = 0;
    let orphaned = 0;
    if (unrecordableAction !== undefined) {
      try {
        await unrecordableAction.action.action.rollback(unrecordableAction.action.evidence);
        compensated += 1;
        this.ledger.append('revert', {
          txId: slot.unit.id,
          unitType,
          actionKind: unrecordableAction.action.action.kind,
          actionIndex: unrecordableAction.index,
          reason: 'commit-atomic',
          step: 1,
        });
      } catch (error) {
        orphaned = applied.length + 1;
        this.ledger.append('revert-failed', {
          txId: slot.unit.id,
          unitType,
          actionKind: unrecordableAction.action.action.kind,
          actionIndex: unrecordableAction.index,
          error: errorMessage(error),
          reason: 'commit-atomic',
        });
        return { status: 'apply-failed', tx: null, error: failure.message, compensated, orphaned };
      }
    }
    for (let j = applied.length - 1; j >= 0; j--) {
      const entry = applied[j]!;
      try {
        await entry.action.rollback(entry.evidence);
        compensated += 1;
        this.ledger.append('revert', {
          txId: slot.unit.id,
          unitType,
          actionKind: entry.action.kind,
          actionIndex: j,
          reason: 'commit-atomic',
          step: applied.length - j + (unrecordableAction === undefined ? 0 : 1),
        });
      } catch (error) {
        orphaned = applied.length + (unrecordableAction === undefined ? 0 : 1) - compensated;
        this.ledger.append('revert-failed', {
          txId: slot.unit.id,
          unitType,
          actionKind: entry.action.kind,
          actionIndex: j,
          error: errorMessage(error),
          reason: 'commit-atomic',
        });
        break;
      }
    }
    return {
      status: 'apply-failed',
      tx: null,
      error: failure.message,
      compensated,
      orphaned,
    };
  }

  private buildCommittedUnit(slot: StagedSlot, applied: readonly CommitSlotAction[]): CommittedUnit {
    if (slot.unit.unit === 'batch') {
      const batch: CommittedBatch = deepFreeze({
        ...slot.unit,
        evidence: applied.map((entry) => entry.evidence),
      });
      return batch;
    }
    const single: CommittedTx = deepFreeze({
      ...slot.unit,
      evidence: applied[0]!.evidence,
    });
    return single;
  }

  /**
   * 回滚已提交事务单元（LIFO 撤销序，steps 计单元数）。批内按动作逆序、
   * 跳过已补偿动作；单元全补偿才出栈。撤销失败停链：失败单元留栈可重试
   * （重试只补未补偿动作），账本记录精确停点。
   */
  async rollback(steps = 1): Promise<RollbackTxResult> {
    if (!Number.isSafeInteger(steps) || steps < 1) {
      throw new RangeError(`steps must be a positive safe integer, got ${steps}`);
    }
    this.beginMutation('rollback');
    try {
      return await this.rollbackInner(steps);
    } finally {
      this.mutating = false;
    }
  }

  private async rollbackInner(steps: number): Promise<RollbackTxResult> {
    if (this.committed.length === 0) {
      return {
        status: 'nothing-to-rollback',
        undone: [],
        failed: null,
        failedActionIndex: null,
        error: null,
        cancelledInflight: 0,
      };
    }
    const target = Math.min(steps, this.committed.length);
    const undone: CommittedUnit[] = [];
    let cancelledInflight = 0;
    for (let unitStep = 0; unitStep < target; unitStep++) {
      const slot = this.committed[this.committed.length - 1]!;
      const unitType = slot.unit.unit === 'batch' ? 'batch' : 'single';
      // 回滚执行序（session §10 对齐）：取消该单元 inflight → 执行补偿。
      // 先取消后补偿：token 只 abort 一次（列表即清），撤销失败重试不重复取消。
      const unitCancelled = this.cancelInflight(slot);
      cancelledInflight += unitCancelled;
      let stepInUnit = 0;
      for (let j = slot.actions.length - 1; j >= 0; j--) {
        const entry = slot.actions[j]!;
        if (entry.compensated) continue;
        stepInUnit += 1;
        try {
          await entry.action.rollback(entry.evidence);
          entry.compensated = true;
          this.ledger.append('revert', {
            txId: slot.unit.id,
            unitType,
            actionKind: entry.action.kind,
            actionIndex: j,
            step: stepInUnit,
            ...(unitCancelled > 0 ? { cancelledInflight: unitCancelled } : {}),
          });
        } catch (error) {
          const message = errorMessage(error);
          const remainingActions = slot.actions.filter((e) => !e.compensated).length;
          this.ledger.append('revert-failed', {
            txId: slot.unit.id,
            unitType,
            actionKind: entry.action.kind,
            actionIndex: j,
            error: message,
            remainingActions,
            remainingSteps: target - undone.length,
            ...(unitCancelled > 0 ? { cancelledInflight: unitCancelled } : {}),
          });
          return {
            status: 'rollback-failed',
            undone,
            failed: slot.unit,
            failedActionIndex: j,
            error: message,
            cancelledInflight,
          };
        }
      }
      this.committed.pop();
      undone.push(slot.unit);
    }
    return {
      status: 'rolled-back',
      undone,
      failed: null,
      failedActionIndex: null,
      error: null,
      cancelledInflight,
    };
  }

  /** 取消一个已提交单元的全部 inflight 令牌（abort 全部 + 清空 + 返回计数） */
  private cancelInflight(slot: CommittedSlot): number {
    const tokens = slot.inflight.splice(0, slot.inflight.length);
    // Best-effort: a throwing host abort() must not block compensation or
    // leave the remaining in-flight requests registered forever.
    for (const token of tokens) {
      try {
        token.abort();
      } catch {
        // Keep cancelling the rest; rollback proceeds regardless.
      }
    }
    return tokens.length;
  }

  /** commit/rollback 互斥把门（单写者；进行中再入 = 宿主 bug，fail-loud） */
  private beginMutation(op: string): void {
    if (this.mutating) {
      throw new RangeError(`concurrent ${op} detected (single-writer contract)`);
    }
    this.mutating = true;
  }

  /**
   * 单写者把门的同步面（KAN-041 延伸）：commit/rollback 挂起期间（异步 apply/
   * 补偿 I/O 中）stage/stageBatch/abort/lock/unlock 若插进状态机，会与在途
   * 操作交错写账本（如 stage 顶替在途 commit 的 staged 后，commit 回来把新
   * staged 静默清空且缺 stage-aborted 条目）→ 账本结构不可重建。进行中一律
   * fail-loud（宿主 bug 不静默排队）。
   */
  private assertNotMutating(op: string): void {
    if (this.mutating) {
      throw new RangeError(`cannot ${op} while a commit/rollback is in flight (single-writer contract)`);
    }
  }
}

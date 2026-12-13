import { isJsonValue } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import type {
  AbortToken,
  AbortTxResult,
  CommittedBatch,
  CommittedTx,
  CommittedUnit,
  CommitTxResult,
  RollbackTxResult,
  StageTxResult,
  StagedBatch,
  StagedTx,
  StagedUnit,
  TxAction,
} from './types';
import { TxLedger } from './ledger';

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
  return error instanceof Error ? error.message : String(error);
}

function assertActionShape(action: TxAction): void {
  if (typeof action.kind !== 'string' || action.kind === '') {
    throw new RangeError('action.kind must be a non-empty string');
  }
  if (!isJsonValue(action.describe)) {
    throw new RangeError('action.describe must be a JSON value');
  }
}

/** 批内全部动作都补偿完成才算单元出栈 */

export class TxSession {
  private readonly ledger: TxLedger;
  private nextTxNumber = 1;
  private staged: StagedSlot | null = null;
  private readonly committed: CommittedSlot[] = [];
  private locked = false;
  private mutating = false;

  constructor(options: TxSessionOptions = {}) {
    this.ledger = options.ledger ?? new TxLedger();
  }

  getLedger(): TxLedger {
    return this.ledger;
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
    if (typeof token.abort !== 'function') {
      throw new RangeError('inflight token must expose an abort() function');
    }
    if (this.mutating) {
      throw new RangeError('cannot register inflight while a commit/rollback is in flight (single-writer contract)');
    }
    const slot = this.committed.find((entry) => entry.unit.id === txId);
    if (slot === undefined) {
      throw new RangeError(`no committed transaction with id ${txId}`);
    }
    slot.inflight.push(token);
  }

  isLocked(): boolean {
    return this.locked;
  }

  lock(): void {
    const staged = this.staged;
    this.locked = true;
    if (staged !== null) {
      this.staged = null;
      this.ledger.append('stage-aborted', { txId: staged.unit.id, reason: 'locked' });
    }
    this.ledger.append('lock', {});
  }

  unlock(): void {
    this.locked = false;
    this.ledger.append('unlock', {});
  }

  /** 单笔 stage（切片 2 语义不变） */
  stage(action: TxAction): StageTxResult {
    assertActionShape(action);
    // 每次 stage 尝试消费一个 id（denied 尝试也入账——取证链上 txId 无歧义）
    const id = `t${this.nextTxNumber}`;
    this.nextTxNumber += 1;
    const tx: StagedTx = {
      unit: 'single',
      id,
      kind: action.kind,
      describe: action.describe,
      requiresConfirmation: action.requiresConfirmation === true,
    };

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
    if (action.validate !== undefined) {
      try {
        action.validate();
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
    return this.commitStage({ unit: tx, actions: [action] });
  }

  /**
   * 批 stage（KAN-039）：all-or-nothing 原子单元。
   * 逐动作校验（validate），任一失败整批拒绝（failedActionIndex 定位）；
   * 任一动作要求确认则整批要求确认。空批 RangeError fail-loud。
   */
  stageBatch(actions: readonly TxAction[]): StageTxResult {
    if (!Array.isArray(actions) || actions.length === 0) {
      throw new RangeError('stageBatch requires at least one action');
    }
    for (const action of actions) {
      assertActionShape(action);
    }
    const id = `t${this.nextTxNumber}`;
    this.nextTxNumber += 1;
    const tx: StagedBatch = {
      unit: 'batch',
      id,
      actions: actions.map((action) => ({ kind: action.kind, describe: action.describe })),
      requiresConfirmation: actions.some((action) => action.requiresConfirmation === true),
    };

    if (this.locked) {
      this.ledger.append('stage-denied', {
        reason: 'locked',
        txId: id,
        unitType: 'batch',
        actionCount: actions.length,
      });
      return {
        status: 'denied-locked',
        tx: null,
        abortedPreviousId: null,
        error: null,
        failedActionIndex: null,
      };
    }
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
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
    return this.commitStage({ unit: tx, actions: [...actions] });
  }

  /** 校验通过的 stage 落位：顶替旧 staged + 账本 stage 条目 */
  private commitStage(slot: StagedSlot): StageTxResult {
    const abortedPreviousId = this.staged?.unit.id ?? null;
    if (this.staged !== null) {
      this.ledger.append('stage-aborted', {
        txId: abortedPreviousId,
        reason: 'superseded-by-newer',
      });
    }
    this.staged = slot;
    if (slot.unit.unit === 'batch') {
      this.ledger.append('stage', {
        txId: slot.unit.id,
        unitType: 'batch',
        actions: slot.unit.actions.map((entry) => ({
          actionKind: entry.kind,
          describe: entry.describe,
        })),
        requiresConfirmation: slot.unit.requiresConfirmation,
      });
    } else {
      this.ledger.append('stage', {
        txId: slot.unit.id,
        unitType: 'single',
        actionKind: slot.unit.kind,
        describe: slot.unit.describe,
        requiresConfirmation: slot.unit.requiresConfirmation,
      });
    }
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
    if (slot.unit.requiresConfirmation && !confirmed) {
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

    // 依序 apply，收集证据
    const applied: CommitSlotAction[] = [];
    let failure: { index: number; message: string } | null = null;
    for (let i = 0; i < slot.actions.length; i++) {
      const action = slot.actions[i]!;
      let evidence: JsonValue;
      try {
        evidence = await action.apply();
        if (!isJsonValue(evidence)) {
          throw new RangeError('apply() must return a JSON evidence value (ledger contract)');
        }
      } catch (error) {
        failure = { index: i, message: errorMessage(error) };
        break;
      }
      applied.push({ action, evidence, compensated: false });
    }

    if (failure !== null) {
      this.staged = null;
      return this.atomicUndo(slot, applied, failure);
    }

    const unit = this.buildCommittedUnit(slot, applied);
    this.staged = null;
    this.committed.push({ unit, actions: applied, inflight: [] });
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
    return { status: 'committed', tx: unit, error: null, compensated: 0, orphaned: 0 };
  }

  /** 批失败原子撤销：已应用前缀逆序补偿；账本时间序 = 失败 → 各撤销 */
  private async atomicUndo(
    slot: StagedSlot,
    applied: readonly CommitSlotAction[],
    failure: { index: number; message: string },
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
    });
    let compensated = 0;
    let orphaned = 0;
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
          step: applied.length - j,
        });
      } catch (error) {
        orphaned = applied.length - compensated;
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
      const batch: CommittedBatch = {
        ...slot.unit,
        evidence: applied.map((entry) => entry.evidence),
      };
      return batch;
    }
    const single: CommittedTx = {
      ...slot.unit,
      evidence: applied[0]!.evidence,
    };
    return single;
  }

  /**
   * 回滚已提交事务单元（LIFO 撤销序，steps 计单元数）。批内按动作逆序、
   * 跳过已补偿动作；单元全补偿才出栈。撤销失败停链：失败单元留栈可重试
   * （重试只补未补偿动作），账本记录精确停点。
   */
  async rollback(steps = 1): Promise<RollbackTxResult> {
    if (!Number.isInteger(steps) || steps < 1) {
      throw new RangeError(`steps must be a positive integer, got ${steps}`);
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
          const remainingActions = slot.actions.filter((e) => !e.compensated).length;
          this.ledger.append('revert-failed', {
            txId: slot.unit.id,
            unitType,
            actionKind: entry.action.kind,
            actionIndex: j,
            error: errorMessage(error),
            remainingActions,
            remainingSteps: target - undone.length,
            ...(unitCancelled > 0 ? { cancelledInflight: unitCancelled } : {}),
          });
          return {
            status: 'rollback-failed',
            undone,
            failed: slot.unit,
            failedActionIndex: j,
            error: errorMessage(error),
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
    const count = slot.inflight.length;
    for (const token of slot.inflight) token.abort();
    slot.inflight.length = 0;
    return count;
  }

  /** commit/rollback 互斥把门（单写者；进行中再入 = 宿主 bug，fail-loud） */
  private beginMutation(op: string): void {
    if (this.mutating) {
      throw new RangeError(`concurrent ${op} detected (single-writer contract)`);
    }
    this.mutating = true;
  }
}

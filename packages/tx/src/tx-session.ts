import { isJsonValue } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import type {
  AbortTxResult,
  CommitTxResult,
  CommittedTx,
  RollbackTxResult,
  StageTxResult,
  StagedTx,
  TxAction,
} from './types';
import { TxLedger } from './ledger';

/**
 * @genui/tx 切片 2：TxSession 事务状态机（KAN-038）。
 *
 * 语义（session 提案状态机的动作泛化，KAN-025 同源纪律）：
 * - **状态决策同步、动作执行异步**——stage/abort/lock 同步纯决策，commit
 *   （apply）与 rollback（补偿）是 I/O 边界 await 执行；确定性纪律覆盖
 *   控制流与账落序，不覆盖 I/O 时序；
 * - **单写者**：同会话至多一笔 staged——新 stage 顶替旧 staged
 *   （superseded-by-newer，KAN-025 同语义）；commit/rollback 互斥进行中
 *   再入 → RangeError fail-loud（宿主 bug 不静默排队）；
 * - **确认把门 fail-closed**：requiresConfirmation 时 commit 必须显式
 *   `confirmed: true`（§9.2 保守默认优先）；
 * - **证据契约 fail-loud**：apply 返回非 JSON 证据 = commit-failed（已
 *   执行但证据不落账 = 取证链断裂，宁可 fail-loud 让宿主修 action）；
 * - **撤销失败停链**：补偿抛错 → revert-failed，失败那笔留在已提交栈上
 *   （重试语义），账本记录精确停点——事故复盘看链即知「撤到哪、卡在哪」；
 * - **全操作落哈希链账本**（切片 1）：stage/aborted/denied/commit/
 *   commit-failed/commit-denied/revert/revert-failed/lock/unlock 每条
 *   带上下文进链——agent 行为取证链（第四批③）。
 */

interface StagedSlot {
  readonly tx: StagedTx;
  readonly action: TxAction;
}

interface CommittedSlot {
  readonly tx: CommittedTx;
  readonly action: TxAction;
}

export interface TxSessionOptions {
  /** 注入共享账本（跨会话取证/续链）；默认新账本 */
  readonly ledger?: TxLedger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

  /** 已提交事务，提交序（只读副本） */
  getCommitted(): readonly CommittedTx[] {
    return this.committed.map((slot) => slot.tx);
  }

  getStaged(): StagedTx | null {
    return this.staged?.tx ?? null;
  }

  isLocked(): boolean {
    return this.locked;
  }

  /** 上锁（对齐 session lockZone 语义）：阻断新 stage，并 abort 当前 staged */
  lock(): void {
    const staged = this.staged;
    this.locked = true;
    if (staged !== null) {
      this.staged = null;
      this.ledger.append('stage-aborted', { txId: staged.tx.id, reason: 'locked' });
    }
    this.ledger.append('lock', {});
  }

  unlock(): void {
    this.locked = false;
    this.ledger.append('unlock', {});
  }

  stage(action: TxAction): StageTxResult {
    if (typeof action.kind !== 'string' || action.kind === '') {
      throw new RangeError('action.kind must be a non-empty string');
    }
    if (!isJsonValue(action.describe)) {
      throw new RangeError('action.describe must be a JSON value');
    }
    // 每次 stage 尝试消费一个 id（denied 尝试也入账——取证链上 txId 无歧义）
    const id = `t${this.nextTxNumber}`;
    this.nextTxNumber += 1;
    const tx: StagedTx = {
      id,
      kind: action.kind,
      describe: action.describe,
      requiresConfirmation: action.requiresConfirmation === true,
    };

    if (this.locked) {
      this.ledger.append('stage-denied', { reason: 'locked', txId: id, actionKind: tx.kind });
      return { status: 'denied-locked', tx: null, abortedPreviousId: null, error: null };
    }
    if (action.validate !== undefined) {
      try {
        action.validate();
      } catch (error) {
        const message = errorMessage(error);
        this.ledger.append('stage-denied', {
          reason: 'validation',
          txId: id,
          actionKind: tx.kind,
          error: message,
        });
        return { status: 'denied-validation', tx: null, abortedPreviousId: null, error: message };
      }
    }

    const abortedPreviousId = this.staged?.tx.id ?? null;
    if (this.staged !== null) {
      this.ledger.append('stage-aborted', {
        txId: abortedPreviousId,
        reason: 'superseded-by-newer',
      });
    }
    this.staged = { tx, action };
    this.ledger.append('stage', {
      txId: id,
      actionKind: tx.kind,
      describe: tx.describe,
      requiresConfirmation: tx.requiresConfirmation,
    });
    return { status: 'staged', tx, abortedPreviousId, error: null };
  }

  /** 撤销未提交的 staged（apply 从未执行，无需补偿） */
  abort(): AbortTxResult {
    const staged = this.staged;
    if (staged === null) {
      return { status: 'no-staged', abortedId: null };
    }
    this.staged = null;
    this.ledger.append('stage-aborted', { txId: staged.tx.id, reason: 'user-abort' });
    return { status: 'aborted', abortedId: staged.tx.id };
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
      return { status: 'no-staged', tx: null, error: null };
    }
    if (slot.tx.requiresConfirmation && !confirmed) {
      this.ledger.append('commit-denied', {
        txId: slot.tx.id,
        reason: 'confirmation-required',
      });
      return { status: 'confirmation-required', tx: null, error: null };
    }
    let evidence: JsonValue;
    try {
      evidence = await slot.action.apply();
    } catch (error) {
      const message = errorMessage(error);
      this.ledger.append('commit-failed', {
        txId: slot.tx.id,
        actionKind: slot.tx.kind,
        error: message,
      });
      this.staged = null;
      return { status: 'apply-failed', tx: null, error: message };
    }
    if (!isJsonValue(evidence)) {
      const message = 'apply() must return a JSON evidence value (ledger contract)';
      this.ledger.append('commit-failed', {
        txId: slot.tx.id,
        actionKind: slot.tx.kind,
        error: message,
      });
      this.staged = null;
      return { status: 'apply-failed', tx: null, error: message };
    }
    const tx: CommittedTx = { ...slot.tx, evidence };
    this.staged = null;
    this.committed.push({ tx, action: slot.action });
    this.ledger.append('commit', {
      txId: tx.id,
      actionKind: tx.kind,
      evidence: tx.evidence,
    });
    return { status: 'committed', tx, error: null };
  }

  /**
   * 回滚已提交事务（LIFO 撤销序）。steps 钳制到可回滚数；撤销失败停链：
   * 失败那笔留在已提交栈上（可重试），账本记录精确停点。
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
      return { status: 'nothing-to-rollback', undone: [], failed: null, error: null };
    }
    const target = Math.min(steps, this.committed.length);
    const undone: CommittedTx[] = [];
    for (let step = 0; step < target; step++) {
      const slot = this.committed[this.committed.length - 1]!;
      try {
        await slot.action.rollback(slot.tx.evidence);
      } catch (error) {
        const message = errorMessage(error);
        this.ledger.append('revert-failed', {
          txId: slot.tx.id,
          actionKind: slot.tx.kind,
          error: message,
          remainingSteps: target - step,
        });
        return { status: 'rollback-failed', undone, failed: slot.tx, error: message };
      }
      this.committed.pop();
      undone.push(slot.tx);
      this.ledger.append('revert', { txId: slot.tx.id, actionKind: slot.tx.kind, step: step + 1 });
    }
    return { status: 'rolled-back', undone, failed: null, error: null };
  }

  /** commit/rollback 互斥把门（单写者；进行中再入 = 宿主 bug，fail-loud） */
  private beginMutation(op: string): void {
    if (this.mutating) {
      throw new RangeError(`concurrent ${op} detected (single-writer contract)`);
    }
    this.mutating = true;
  }
}

import type { JsonValue } from '@genui/ir';

/**
 * @genui/tx 切片 2：通用 agent 动作事务类型（KAN-038）。
 *
 * 动作 = 宿主提供的四件套：描述（落账）、可选同步校验（stage 前把门）、
 * 执行（返回回滚证据）、补偿（凭证据撤销）。文件写/shell/API/UI 皆可——
 * 账本与事务状态机不解释动作内容。
 */

/** 一笔可事务化的 agent 动作（宿主实现） */
export interface TxAction {
  /** 非空字符串，动作词汇表（如 'file-write' / 'shell' / 'api-call'） */
  readonly kind: string;
  /** 意图描述，落账进哈希链（JSON；账本不解释） */
  readonly describe: JsonValue;
  /** 提交须显式确认（默认 false） */
  readonly requiresConfirmation?: boolean;
  /** 同步廉价校验：抛错 = 拒绝 stage（fail-loud，不静默降级） */
  validate?(): void;
  /** 执行动作，返回回滚证据（**必须为 JSON 值**——落账契约；违约 = commit-failed fail-loud） */
  apply(): Promise<JsonValue>;
  /** 凭证据撤销（补偿或快照恢复）；抛错 = revert-failed，链在此停 */
  rollback(evidence: JsonValue): Promise<void>;
}

/** 已 stage 的事务（公开面不含宿主 action 对象） */
export interface StagedTx {
  /** 会话内单调确定性 id（`t${n}`） */
  readonly id: string;
  readonly kind: string;
  readonly describe: JsonValue;
  readonly requiresConfirmation: boolean;
}

/** 已 commit 的事务（apply 已执行，证据在手） */
export interface CommittedTx extends StagedTx {
  readonly evidence: JsonValue;
}

export type StageTxStatus = 'staged' | 'denied-locked' | 'denied-validation';

export interface StageTxResult {
  readonly status: StageTxStatus;
  readonly tx: StagedTx | null;
  /** 被「新提案顶替」语义 abort 的前 staged id */
  readonly abortedPreviousId: string | null;
  /** denied-validation 时的错误消息 */
  readonly error: string | null;
}

export type CommitTxStatus =
  | 'committed'
  | 'no-staged'
  | 'confirmation-required'
  | 'apply-failed';

export interface CommitTxResult {
  readonly status: CommitTxStatus;
  readonly tx: CommittedTx | null;
  /** apply-failed 时的错误消息（已落账） */
  readonly error: string | null;
}

export type RollbackTxStatus = 'rolled-back' | 'nothing-to-rollback' | 'rollback-failed';

export interface RollbackTxResult {
  readonly status: RollbackTxStatus;
  /** 成功撤销的事务，撤销序（最新在前） */
  readonly undone: readonly CommittedTx[];
  /** 撤销失败的那笔（仍留在已提交栈上，宿主决定重试或人工恢复） */
  readonly failed: CommittedTx | null;
  readonly error: string | null;
}

export type AbortTxStatus = 'aborted' | 'no-staged';

export interface AbortTxResult {
  readonly status: AbortTxStatus;
  readonly abortedId: string | null;
}

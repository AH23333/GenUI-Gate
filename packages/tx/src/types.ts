import type { JsonValue } from '@genui/ir';

/**
 * @genui/tx 切片 2/3/5：通用 agent 动作事务类型（KAN-038/039/041）。
 *
 * 动作 = 宿主提供的四件套：描述（落账）、可选同步校验（stage 前把门）、
 * 执行（返回回滚证据）、补偿（凭证据撤销）。文件写/shell/API/UI 皆可——
 * 账本与事务状态机不解释动作内容。
 *
 * 切片 3：事务单元（unit）分单笔与批——批是 all-or-nothing 原子单元：
 * commit 时任一动作失败 → 已应用前缀逆序自动补偿；批撤销按动作逆序，
 * 失败留栈可重试且跳过已补偿动作（不要求宿主补偿幂等）。
 *
 * 切片 5：进行中宿主操作取消（session §10 对齐）——宿主可为已提交单元
 * 注册 AbortToken；该单元回滚时先取消全部已注册 token 再执行补偿
 * （回滚执行序对齐 session §10：取消 inflight → 恢复）。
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

/** 已 stage 的单笔事务 */
export interface StagedTx {
  readonly unit: 'single';
  /** 会话内单调确定性 id（`t${n}`） */
  readonly id: string;
  readonly kind: string;
  readonly describe: JsonValue;
  readonly requiresConfirmation: boolean;
}

/** 批内动作的公开描述 */
export interface StagedBatchAction {
  readonly kind: string;
  readonly describe: JsonValue;
}

/** 已 stage 的批事务（all-or-nothing 原子单元） */
export interface StagedBatch {
  readonly unit: 'batch';
  readonly id: string;
  /** 按应用序（索引即 apply/补偿寻址下标） */
  readonly actions: readonly StagedBatchAction[];
  /** 任一动作要求确认即为 true */
  readonly requiresConfirmation: boolean;
}

export type StagedUnit = StagedTx | StagedBatch;

/** 已 commit 的单笔事务（apply 已执行，证据在手） */
export interface CommittedTx extends StagedTx {
  readonly evidence: JsonValue;
}

/** 已 commit 的批事务（全部动作已应用） */
export interface CommittedBatch extends StagedBatch {
  /** 按应用序，逐动作证据 */
  readonly evidence: readonly JsonValue[];
}

export type CommittedUnit = CommittedTx | CommittedBatch;

export type StageTxStatus = 'staged' | 'denied-locked' | 'denied-validation';

export interface StageTxResult {
  readonly status: StageTxStatus;
  readonly tx: StagedUnit | null;
  /** 被「新提案顶替」语义 abort 的前 staged id */
  readonly abortedPreviousId: string | null;
  /** denied-validation 时的错误消息 */
  readonly error: string | null;
  /** 批校验失败的动作下标（单笔/非校验拒绝为 null） */
  readonly failedActionIndex: number | null;
}

export type CommitTxStatus =
  | 'committed'
  | 'no-staged'
  | 'confirmation-required'
  | 'apply-failed';

export interface CommitTxResult {
  readonly status: CommitTxStatus;
  readonly tx: CommittedUnit | null;
  /** apply-failed 时的错误消息（已落账） */
  readonly error: string | null;
  /** 批原子撤销：commit 失败后已自动补偿的前缀动作数（单笔恒 0） */
  readonly compensated: number;
  /** 批原子撤销也失败时：已应用但未补偿的孤儿动作数（0 = 干净失败；>0 必须查账本） */
  readonly orphaned: number;
}

export type RollbackTxStatus = 'rolled-back' | 'nothing-to-rollback' | 'rollback-failed';

export interface RollbackTxResult {
  readonly status: RollbackTxStatus;
  /** 成功完整撤销的事务单元，撤销序（最新在前） */
  readonly undone: readonly CommittedUnit[];
  /** 撤销失败的那个单元（仍留在已提交栈上，宿主决定重试或人工恢复） */
  readonly failed: CommittedUnit | null;
  /** 批撤销失败的动作下标（单笔为 0；未失败为 null） */
  readonly failedActionIndex: number | null;
  readonly error: string | null;
  /** 本次回滚取消的 inflight 令牌数（session §10 对齐：回滚执行序第 1 步） */
  readonly cancelledInflight: number;
}

/**
 * 进行中宿主操作的取消令牌（session §10 对齐）：注册到已提交事务单元，
 * 该单元回滚时被 abort。宿主可用 AbortController 结构适配。
 * 未注册的存量操作不承诺取消。
 */
export interface AbortToken {
  abort(): void;
}

export type AbortTxStatus = 'aborted' | 'no-staged';

export interface AbortTxResult {
  readonly status: AbortTxStatus;
  readonly abortedId: string | null;
}

/**
 * 会话重建的动作解析器（切片 6b）：账本只记 kind + describe，活的实现由
 * 宿主按 (kind, describe) 重建（通常查自己的动作注册表）。抛错 = 该动作
 * unresolved：所在单元仍入栈（副作用真实存在）但回滚会在该单元停链，
 * 报告预先告知宿主人工处置。
 */
export type ActionResolver = (kind: string, describe: JsonValue) => TxAction;

/** 重建时解析失败的单个动作（resolver 抛错或返回 kind 不符） */
export interface RebuildUnresolvedAction {
  readonly actionIndex: number;
  readonly kind: string;
  readonly reason: string;
}

/** 含 unresolved 动作的存活单元（回滚在该单元停链，其余单元不受影响） */
export interface RebuildUnresolvedUnit {
  readonly txId: string;
  readonly unitType: 'single' | 'batch';
  readonly unresolved: readonly RebuildUnresolvedAction[];
}

/** 批 commit 原子补偿失败留下的孤儿动作：副作用存在、无已提交单元可回滚（人工处置） */
export interface RebuildOrphan {
  readonly txId: string;
  readonly actionIndex: number;
  readonly kind: string;
}

/** 会话重建报告（切片 6b）：重建即回答「重启后账本说了什么、哪些能自动善后、哪些必须人工」 */
export interface RebuildReport {
  /** 重建入栈的存活单元数（含 unresolved——副作用真实存在） */
  readonly liveUnits: number;
  /** 完全解析（可自动回滚）的单元数 */
  readonly resolvedUnits: number;
  /** 含 unresolved 动作的单元（回滚停链点，人工处置） */
  readonly unresolved: readonly RebuildUnresolvedUnit[];
  /** 崩溃时仍处 staged 的单元（不复活——账本无法区分「未 apply」与「apply 中崩溃」，复活 = 双重执行风险；宿主核实后自行处置） */
  readonly pendingStage: readonly StagedUnit[];
  /** 批 commit 原子补偿失败的孤儿动作（无单元可回滚） */
  readonly orphaned: readonly RebuildOrphan[];
  /** 重建末态锁定（lock 未闭合 unlock） */
  readonly locked: boolean;
  /** 重建后下一次 stage 将消费的事务 id（跨重启不重号） */
  readonly nextTxId: string;
  /** 重放消耗的账本条目数（含跳过的宿主自记条目） */
  readonly replayedEntries: number;
}

import type { VerdictAction } from '@genui/gate';
import { specHash } from '@genui/ir';
import type { IRNode } from '@genui/ir';
import { diffTrees } from '@genui/session';
import type { CommittedProposal, ProposalDiff } from '@genui/session';

/**
 * 时间旅行调试器核心（拓宽方向第二批 ①，KAN-036）。
 *
 * 消费 `ProposalSession.getHistory()` 的环形快照（commit 边界，KAN-025），
 * 提供三件事：
 * 1. **防投毒时间线**——逐条重算 specHash(irPrime) 与快照自带 irPrimeHash
 *    对账（调试时校验；revert 时校验在 session 层，KAN-025 ③——纵深双防线）；
 * 2. **任意两点 diff**——fresh 重 diff（KAN-025 ⑥「diff 过期由宿主重 diff」
 *    的宿主侧实现：revert 后 staged.diff 基线过期，本模块始终现算）；
 * 3. **逐步回放**——from→to 的每一步 diff 序列（正向 = 应用方向，
 *    反向 = 回滚将撤销的内容）。
 *
 * 全纯函数、确定性（无时钟无随机）、输出 JSON 可序列化（MCP 工具就绪）。
 */

export interface TimelineDiffCounts {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly unchanged: number;
}

export interface TimelineEntry {
  /** 在传入 history 数组中的下标（0 起，最旧为 0） */
  readonly index: number;
  readonly proposalId: string;
  readonly zone: string;
  readonly seq: number;
  readonly committedSeq: number;
  readonly verdict: VerdictAction;
  readonly irPrimeHash: string;
  /** specHash(irPrime) 与快照 irPrimeHash 对账结果 */
  readonly integrity: 'verified' | 'tampered';
  /** 相对前一条快照的 diff 计数；首条 = 整树 vs 空（全部 added） */
  readonly diffCounts: TimelineDiffCounts;
  /** trace 中 action ≠ pass 的条目数（真正动了手的检查） */
  readonly flaggedTrace: number;
  /** trace 中携带 shadowAction 的条目数（v2 §7.3 影子命中） */
  readonly shadowTrace: number;
  readonly focusHint: string | null;
}

export interface Timeline {
  readonly entries: readonly TimelineEntry[];
  /** 任一条 tampered 即 true */
  readonly tampered: boolean;
}

function counts(diff: ProposalDiff): TimelineDiffCounts {
  return {
    added: diff.added.length,
    removed: diff.removed.length,
    changed: diff.changed.length,
    unchanged: diff.unchangedCount,
  };
}

const ZERO_COUNTS: TimelineDiffCounts = Object.freeze({ added: 0, removed: 0, changed: 0, unchanged: 0 });

/**
 * 快照完整性对账：specHash 要求 irPrime 是 JSON 值；被投毒的 irPrime 可能含
 * NaN/函数/循环引用，canonicalize 抛错同样归为 tampered（不能把整条时间线打崩）。
 */
function integrityOf(snap: unknown): 'verified' | 'tampered' {
  try {
    if (snap === null || typeof snap !== 'object') return 'tampered';
    const irPrime = readOwnField(snap, 'irPrime');
    const irPrimeHash = readOwnField(snap, 'irPrimeHash');
    if (
      !irPrime.ok ||
      !irPrime.present ||
      !irPrimeHash.ok ||
      !irPrimeHash.present ||
      typeof irPrimeHash.value !== 'string'
    ) {
      return 'tampered';
    }
    return specHash(irPrime.value as IRNode) === irPrimeHash.value ? 'verified' : 'tampered';
  } catch {
    return 'tampered';
  }
}

/**
 * 现算 diff 计数；投毒快照可能根本不是可渲染 IRNode（null、slots 非数组、
 * props 含非 JSON 值），此时 diff 不可算 → 零计数占位，条目仍入线展示 tampered。
 */
function safeCounts(previous: IRNode | null, next: IRNode | null): TimelineDiffCounts {
  if (next === null) return ZERO_COUNTS;
  try {
    return counts(diffTrees(previous, next));
  } catch {
    return ZERO_COUNTS;
  }
}

function snapshotRecord(value: unknown): Partial<CommittedProposal> {
  return value !== null && typeof value === 'object' ? (value as Partial<CommittedProposal>) : {};
}

function safeSeq(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Poisoned snapshots may define throwing getters; display fields only read own data descriptors. */
function readRecordField(record: object, key: string): unknown {
  const read = readOwnField(record, key);
  return read.ok && read.present ? read.value : undefined;
}

function irPrimeOf(snap: unknown): IRNode | null {
  if (snap === null || typeof snap !== 'object') return null;
  const read = readOwnField(snap, 'irPrime');
  if (!read.ok || !read.present) return null;
  const value = read.value;
  return value !== null && typeof value === 'object' ? (value as IRNode) : null;
}

interface OwnFieldRead {
  readonly ok: boolean;
  readonly present: boolean;
  readonly value: unknown;
}

function readOwnField(record: object, key: string): OwnFieldRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { ok: true, present: false, value: undefined };
    if (!('value' in descriptor)) return { ok: false, present: true, value: undefined };
    return { ok: true, present: true, value: descriptor.value };
  } catch {
    return { ok: false, present: true, value: undefined };
  }
}

function countTrace(rawTrace: unknown): { flagged: number; shadow: number } {
  let flagged = 0;
  let shadow = 0;
  let length = 0;
  try {
    if (!Array.isArray(rawTrace)) return { flagged, shadow };
    const lengthDescriptor = Object.getOwnPropertyDescriptor(rawTrace, 'length');
    if (
      lengthDescriptor === undefined ||
      !('value' in lengthDescriptor) ||
      typeof lengthDescriptor.value !== 'number' ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0
    ) {
      return { flagged, shadow };
    }
    length = lengthDescriptor.value;
  } catch {
    return { flagged, shadow };
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(rawTrace as object);
  } catch {
    return { flagged, shadow };
  }
  const indexKeys: string[] = [];
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexKeys.push(key);
        continue;
      }
    }
    return { flagged, shadow };
  }
  for (const indexKey of indexKeys) {
    let entry: unknown;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(rawTrace as object, indexKey);
      // Accessor trace slots are ignored without running getters.
      if (descriptor === undefined || !('value' in descriptor)) continue;
      entry = descriptor.value;
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    const action = readOwnField(entry, 'action');
    const shadowAction = readOwnField(entry, 'shadowAction');
    // Hostile entries (accessors / revoked proxies) and entries without an own data
    // action are ignored like malformed ones.
    if (!action.ok || !action.present || !shadowAction.ok) continue;
    if (action.value !== 'pass') flagged += 1;
    if (shadowAction.present && shadowAction.value !== undefined) shadow += 1;
  }
  return { flagged, shadow };
}

function snapshotHistory(history: unknown): unknown[] | null {
  let isArray: boolean;
  try {
    isArray = Array.isArray(history);
  } catch {
    return null;
  }
  if (!isArray) return null;
  let length = 0;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(history as object, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      return null;
    }
    length = descriptor.value;
  } catch {
    return null;
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(history as object);
  } catch {
    return null;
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
    return null;
  }
  // A committed history is a dense array of snapshots. Reject sparse arrays /
  // proxies reporting a huge length with few entries before materializing one
  // placeholder per hole (or scanning `length` slots in countTrace).
  if (indexCount !== length) return null;
  const items: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let item: unknown;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(history as object, String(i));
      if (descriptor !== undefined && 'value' in descriptor) item = descriptor.value;
    } catch {
      item = undefined;
    }
    items.push(item);
  }
  return items;
}

function assertIndex(length: number, index: number, name: string): void {
  if (!Number.isInteger(index) || index < 0 || index >= length) {
    throw new RangeError(`${name} ${index} out of range (history length ${length})`);
  }
}

function snapshotIrPrime(snapshots: readonly unknown[], index: number, name: string): IRNode {
  assertIndex(snapshots.length, index, name);
  const snap = snapshots[index];
  if (snap === null || typeof snap !== 'object') {
    throw new RangeError(`history[${index}] is not a readable snapshot`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(snap, 'irPrime');
  } catch {
    throw new RangeError(`history[${index}].irPrime is not readable`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`history[${index}].irPrime is not an own data property`);
  }
  const value: unknown = descriptor.value;
  if (value === null || typeof value !== 'object') {
    throw new RangeError(`history[${index}].irPrime is not an object`);
  }
  return value as IRNode;
}

/**
 * 防投毒时间线。history = `session.getHistory(zone)`（commit 序，最旧→最新）。
 * 空历史 → 空时间线（tampered false）。
 */
export function buildTimeline(history: readonly CommittedProposal[]): Timeline {
  const entries: TimelineEntry[] = [];
  let tampered = false;
  const snapshots = snapshotHistory(history);
  if (snapshots === null) return { entries: [], tampered: true };
  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i] as CommittedProposal;
    const record = snapshotRecord(snap);
    const integrity = integrityOf(snap);
    if (integrity === 'tampered') tampered = true;
    const previous = i > 0 ? irPrimeOf(snapshots[i - 1]) : null;
    // tampered 快照照常入线（调试器要展示「哪条被动手脚」，不是吞掉）
    const diff = safeCounts(previous, irPrimeOf(snap));
    const rawTrace = readRecordField(record, 'trace');
    const { flagged: flaggedTrace, shadow: shadowTrace } = countTrace(rawTrace);
    const rawVerdict = readRecordField(record, 'verdict');
    const verdict: VerdictAction =
      rawVerdict === 'pass' ||
      rawVerdict === 'transform' ||
      rawVerdict === 'requireApproval' ||
      rawVerdict === 'block'
        ? rawVerdict
        : 'block';
    const rawId = readRecordField(record, 'id');
    const rawZone = readRecordField(record, 'zone');
    const rawSeq = readRecordField(record, 'seq');
    const rawCommittedSeq = readRecordField(record, 'committedSeq');
    const rawIrPrimeHash = readRecordField(record, 'irPrimeHash');
    const rawFocusHint = readRecordField(record, 'focusHint');
    entries.push({
      index: i,
      proposalId: typeof rawId === 'string' ? rawId : '',
      zone: typeof rawZone === 'string' ? rawZone : '',
      seq: safeSeq(rawSeq),
      committedSeq: safeSeq(rawCommittedSeq),
      verdict,
      irPrimeHash: typeof rawIrPrimeHash === 'string' ? rawIrPrimeHash : '',
      integrity,
      diffCounts: diff,
      flaggedTrace,
      shadowTrace,
      focusHint: typeof rawFocusHint === 'string' ? rawFocusHint : null,
    });
  }
  return { entries, tampered };
}

/** 第 index 条相对前一条的 fresh diff（首条 = 整树 vs 空） */
export function diffAt(history: readonly CommittedProposal[], index: number): ProposalDiff {
  const snapshots = snapshotHistory(history);
  if (snapshots === null) throw new RangeError('history is not a readable array');
  assertIndex(snapshots.length, index, 'index');
  const current = snapshotIrPrime(snapshots, index, 'index');
  if (index === 0) return diffTrees(null, current);
  const previous = snapshotIrPrime(snapshots, index - 1, 'index');
  return diffTrees(previous, current);
}

/**
 * 任意两点 diff（方向性）：diffBetween(a, b) = 从 a 走到 b 会发生什么。
 * from > to 合法 = 反向（回滚将撤销的内容）；from === to → 全 unchanged。
 */
export function diffBetween(
  history: readonly CommittedProposal[],
  fromIndex: number,
  toIndex: number,
): ProposalDiff {
  const snapshots = snapshotHistory(history);
  if (snapshots === null) throw new RangeError('history is not a readable array');
  assertIndex(snapshots.length, fromIndex, 'fromIndex');
  assertIndex(snapshots.length, toIndex, 'toIndex');
  return diffTrees(
    snapshotIrPrime(snapshots, fromIndex, 'fromIndex'),
    snapshotIrPrime(snapshots, toIndex, 'toIndex'),
  );
}

/**
 * 逐步回放：从 fromIndex 走到 toIndex 的每步 diff。
 * 正向（from < to）：steps[i] = 第 fromIndex+i → fromIndex+i+1 条的 diff；
 * 反向（from > to）：steps[i] = 撤销第 fromIndex-i 条（diff 指向被撤销前的状态）；
 * from === to → 空数组。
 */
export function stepDiffs(
  history: readonly CommittedProposal[],
  fromIndex: number,
  toIndex: number,
): readonly ProposalDiff[] {
  const snapshots = snapshotHistory(history);
  if (snapshots === null) throw new RangeError('history is not a readable array');
  assertIndex(snapshots.length, fromIndex, 'fromIndex');
  assertIndex(snapshots.length, toIndex, 'toIndex');
  const steps: ProposalDiff[] = [];
  if (fromIndex <= toIndex) {
    for (let i = fromIndex; i < toIndex; i++) {
      steps.push(
        diffTrees(
          snapshotIrPrime(snapshots, i, 'fromIndex'),
          snapshotIrPrime(snapshots, i + 1, 'toIndex'),
        ),
      );
    }
  } else {
    for (let i = fromIndex; i > toIndex; i--) {
      steps.push(
        diffTrees(
          snapshotIrPrime(snapshots, i, 'fromIndex'),
          snapshotIrPrime(snapshots, i - 1, 'toIndex'),
        ),
      );
    }
  }
  return steps;
}

import type { VerdictAction } from '@genui/gate';
import { canonicalize, sha256Hex } from '@genui/ir';
import type { IRNode, JsonValue } from '@genui/ir';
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

function safeSeq(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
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

interface SnapshotFields {
  readonly irPrime: OwnFieldRead;
  readonly irPrimeHash: OwnFieldRead;
  readonly trace: OwnFieldRead;
  readonly verdict: OwnFieldRead;
  readonly id: OwnFieldRead;
  readonly zone: OwnFieldRead;
  readonly seq: OwnFieldRead;
  readonly committedSeq: OwnFieldRead;
  readonly focusHint: OwnFieldRead;
}

interface PreparedSnapshot {
  readonly fields: SnapshotFields;
  readonly integrity: 'verified' | 'tampered';
  readonly irPrime: IRNode | null;
}

const MISSING_FIELD: OwnFieldRead = { ok: true, present: false, value: undefined };

function snapshotFields(snap: unknown): SnapshotFields {
  if (snap === null || typeof snap !== 'object') {
    return {
      irPrime: MISSING_FIELD,
      irPrimeHash: MISSING_FIELD,
      trace: MISSING_FIELD,
      verdict: MISSING_FIELD,
      id: MISSING_FIELD,
      zone: MISSING_FIELD,
      seq: MISSING_FIELD,
      committedSeq: MISSING_FIELD,
      focusHint: MISSING_FIELD,
    };
  }
  return {
    irPrime: readOwnField(snap, 'irPrime'),
    irPrimeHash: readOwnField(snap, 'irPrimeHash'),
    trace: readOwnField(snap, 'trace'),
    verdict: readOwnField(snap, 'verdict'),
    id: readOwnField(snap, 'id'),
    zone: readOwnField(snap, 'zone'),
    seq: readOwnField(snap, 'seq'),
    committedSeq: readOwnField(snap, 'committedSeq'),
    focusHint: readOwnField(snap, 'focusHint'),
  };
}

function fieldValue(read: OwnFieldRead): unknown {
  return read.ok && read.present ? read.value : undefined;
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const MAX_TIMELINE_JSON_DEPTH = 256;

function readTimelineDataField(target: object, key: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError('history irPrime field descriptor is not readable');
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError('history irPrime field must be an own data property');
  }
  return descriptor.value;
}

/**
 * Descriptor-safe JSON snapshot of history irPrime. Unlike canonicalize()
 * alone, hidden non-enumerable own data properties are included so a snapshot
 * carrying hidden state cannot still be reported as verified; accessors,
 * symbols, sparse arrays, cycles and non-plain objects fail closed without
 * invoking getters.
 */
function snapshotTimelineJson(value: unknown, depth: number, active: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('history irPrime numbers must be finite');
    return value;
  }
  if (typeof value !== 'object') throw new RangeError('history irPrime must contain only JSON values');
  if (depth >= MAX_TIMELINE_JSON_DEPTH || active.has(value)) {
    throw new RangeError('history irPrime exceeds depth limit or contains a cycle');
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('history irPrime is not readable');
  }
  active.add(value);
  try {
    if (isArray) {
      const lengthValue = readTimelineDataField(value, 'length');
      if (typeof lengthValue !== 'number' || !Number.isSafeInteger(lengthValue) || lengthValue < 0) {
        throw new RangeError('history irPrime array length is invalid');
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        throw new RangeError('history irPrime array keys are not readable');
      }
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key === 'string') {
          const index = Number(key);
          if (Number.isSafeInteger(index) && index >= 0 && index < lengthValue && String(index) === key) {
            indexCount += 1;
            continue;
          }
        }
        throw new RangeError('history irPrime array carries extra properties');
      }
      if (indexCount !== lengthValue) throw new RangeError('history irPrime array must not be sparse');
      const items: JsonValue[] = [];
      for (let index = 0; index < lengthValue; index += 1) {
        items.push(
          snapshotTimelineJson(readTimelineDataField(value, String(index)), depth + 1, active),
        );
      }
      return items;
    }
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      throw new RangeError('history irPrime prototype is not readable');
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('history irPrime must contain only plain JSON objects');
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      throw new RangeError('history irPrime object keys are not readable');
    }
    const copy: Record<string, JsonValue> = {};
    for (const key of keys) {
      if (typeof key !== 'string') throw new RangeError('history irPrime objects must not carry symbol keys');
      const child = snapshotTimelineJson(readTimelineDataField(value, key), depth + 1, active);
      Object.defineProperty(copy, key, {
        value: child,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    active.delete(value);
  }
}

/** A canonical, JSON-parsed value is only a usable timeline tree when it has IRNode shape. */
function isIrNodeTree(value: unknown): value is IRNode {
  if (!isPlainJsonRecord(value)) return false;
  const id = value['id'];
  const type = value['type'];
  if (typeof id !== 'string' || typeof type !== 'string') return false;
  if (id.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(id)) return false;
  if (type.trim() === '') return false;
  if (!isPlainJsonRecord(value['props']) || !isPlainJsonRecord(value['slots'])) return false;
  for (const slotName of Object.keys(value['slots'])) {
    const children = value['slots'][slotName];
    if (!Array.isArray(children)) return false;
    for (const child of children) {
      if (!isIrNodeTree(child)) return false;
    }
  }
  return true;
}

/**
 * Read each snapshot field once and canonicalize irPrime once into a detached
 * plain tree. The same canonical view is used for the integrity hash, the
 * reported tree diff and the next entry's previous tree, so a stateful Proxy
 * cannot present a verified tree to integrity checking and a different tree or
 * forged hash to display/diff. A hash-consistent primitive, array, or
 * non-IRNode object is still malformed history and must not report verified.
 */
function prepareSnapshot(snap: unknown): PreparedSnapshot {
  const fields = snapshotFields(snap);
  let integrity: 'verified' | 'tampered' = 'tampered';
  let irPrime: IRNode | null = null;
  if (fields.irPrime.ok && fields.irPrime.present) {
    try {
      const canonical = canonicalize(snapshotTimelineJson(fields.irPrime.value, 0, new Set<object>()));
      const computedHash = sha256Hex(canonical);
      const parsed = JSON.parse(canonical) as unknown;
      if (isIrNodeTree(parsed)) {
        irPrime = parsed;
        const expected = fields.irPrimeHash;
        if (
          expected.ok &&
          expected.present &&
          typeof expected.value === 'string' &&
          expected.value === computedHash
        ) {
          integrity = 'verified';
        }
      }
    } catch {
      irPrime = null;
    }
  }
  return { fields, integrity, irPrime };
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
  const prepared = snapshots.map((snap) => prepareSnapshot(snap));
  for (let i = 0; i < prepared.length; i++) {
    const current = prepared[i]!;
    const integrity = current.integrity;
    if (integrity === 'tampered') tampered = true;
    const previous = i > 0 ? prepared[i - 1]!.irPrime : null;
    // tampered 快照照常入线（调试器要展示「哪条被动手脚」，不是吞掉）
    const diff = safeCounts(previous, current.irPrime);
    const fields = current.fields;
    const { flagged: flaggedTrace, shadow: shadowTrace } = countTrace(fieldValue(fields.trace));
    const rawVerdict = fieldValue(fields.verdict);
    const verdict: VerdictAction =
      rawVerdict === 'pass' ||
      rawVerdict === 'transform' ||
      rawVerdict === 'requireApproval' ||
      rawVerdict === 'block'
        ? rawVerdict
        : 'block';
    const rawId = fieldValue(fields.id);
    const rawZone = fieldValue(fields.zone);
    const rawSeq = fieldValue(fields.seq);
    const rawCommittedSeq = fieldValue(fields.committedSeq);
    const rawIrPrimeHash = fieldValue(fields.irPrimeHash);
    const rawFocusHint = fieldValue(fields.focusHint);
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

function snapshotDiffTree(raw: IRNode, index: number): IRNode {
  let parsed: unknown;
  try {
    const canonical = canonicalize(snapshotTimelineJson(raw, 0, new Set<object>()));
    parsed = JSON.parse(canonical) as unknown;
  } catch {
    throw new RangeError(`history[${index}].irPrime is not a valid JSON IR tree`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RangeError(`history[${index}].irPrime is not a valid JSON IR tree`);
  }
  return parsed as IRNode;
}

/**
 * Read each snapshot's irPrime descriptor at most once per diff call and
 * canonicalize it into a detached plain tree, so a stateful Proxy cannot
 * present different views to the two sides of diffBetween(i, i) or adjacent
 * steps, and every helper sees one stable tree per snapshot.
 */
function createTreeReader(snapshots: readonly unknown[]): (index: number, name: string) => IRNode {
  const cache = new Map<number, IRNode>();
  return (index, name) => {
    const cached = cache.get(index);
    if (cached !== undefined) return cached;
    const tree = snapshotDiffTree(snapshotIrPrime(snapshots, index, name), index);
    cache.set(index, tree);
    return tree;
  };
}

/** 第 index 条相对前一条的 fresh diff（首条 = 整树 vs 空） */
export function diffAt(history: readonly CommittedProposal[], index: number): ProposalDiff {
  const snapshots = snapshotHistory(history);
  if (snapshots === null) throw new RangeError('history is not a readable array');
  assertIndex(snapshots.length, index, 'index');
  const treeAt = createTreeReader(snapshots);
  const current = treeAt(index, 'index');
  if (index === 0) return diffTrees(null, current);
  const previous = treeAt(index - 1, 'index');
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
  const treeAt = createTreeReader(snapshots);
  return diffTrees(treeAt(fromIndex, 'fromIndex'), treeAt(toIndex, 'toIndex'));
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
  const treeAt = createTreeReader(snapshots);
  const steps: ProposalDiff[] = [];
  if (fromIndex <= toIndex) {
    for (let i = fromIndex; i < toIndex; i++) {
      steps.push(diffTrees(treeAt(i, 'fromIndex'), treeAt(i + 1, 'toIndex')));
    }
  } else {
    for (let i = fromIndex; i > toIndex; i--) {
      steps.push(diffTrees(treeAt(i, 'fromIndex'), treeAt(i - 1, 'toIndex')));
    }
  }
  return steps;
}

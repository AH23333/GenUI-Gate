import { canonicalHash, isJsonValue } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import { cloneJsonValue } from './json-snapshot';

/**
 * @genui/tx 切片 1：agent 动作哈希链账本（第四批③「哈希链审计账本」+ ⑤「事务
 * 引擎」的共同地基——事务先有防篡改日志，每笔事务操作落账，链式哈希使
 * 「谁在何时提议/批准/回滚了什么」密码学可验证，agent 事故复盘不依赖
 * agent 自述）。
 *
 * 链式构造：每条 entry 的 hash = canonicalHash({ seq, kind, payload,
 * prevHash })；prevHash = 前条 hash（创世条 ''）。canonical JSON（严格
 * JCS 子集）+ sha256：同输入同链，全平台一致（KAN-005 纪律）。
 *
 * 纯同步、零外部依赖、无时钟无随机——时间戳等宿主语义进 payload，由
 * 宿主负责；账本只承诺顺序（seq 单调）与防篡改（改任何历史字段 →
 * verify 首个失配下标）。
 */

export interface TxLedgerEntry {
  /** 1 起单调（= 全链下标 + 1） */
  readonly seq: number;
  /** 非空字符串，宿主动作词汇表（如 'stage' / 'commit' / 'revert'） */
  readonly kind: string;
  /** 任意 JSON 证据/数据（宿主语义，账本不解释） */
  readonly payload: JsonValue;
  /** 前条 hash；创世条 '' */
  readonly prevHash: string;
  /** canonicalHash({ seq, kind, payload, prevHash }) */
  readonly hash: string;
}

export interface ChainVerification {
  readonly ok: boolean;
  /** 首个失配下标（verify 失败时非 null） */
  readonly firstBrokenIndex: number | null;
}

/** 取证报告（切片 6）：链完整——计数 + tip（跨会话见证锚点） */
export interface LedgerInspectionOk {
  readonly status: 'ok';
  readonly entryCount: number;
  /** 末条 hash（空链 ''）——发布/存证后可作 expectedTipHash 比对锚点 */
  readonly tipHash: string;
  /** kind → 计数（宿主动作词汇表分布） */
  readonly kindCounts: Record<string, number>;
}

/** 取证报告（切片 6）：输入不是良构条目数组（entryIndex = 坏条目下标；非数组输入 null） */
export interface LedgerInspectionShapeError {
  readonly status: 'shape-error';
  readonly message: string;
  readonly entryIndex: number | null;
}

/** 取证报告（切片 6）：形状通过但哈希链失配——首个失配下标（语义同 verifyChain） */
export interface LedgerInspectionChainBroken {
  readonly status: 'chain-broken';
  readonly firstBrokenIndex: number;
  readonly entryCount: number;
}

/** 取证结果判别联合：永不抛——输入不可信时形状/链问题即结果（fail-closed 不 fail-dead） */
export type LedgerInspection = LedgerInspectionOk | LedgerInspectionShapeError | LedgerInspectionChainBroken;

function assertKind(kind: string): void {
  if (typeof kind !== 'string' || kind === '') {
    throw new RangeError('kind must be a non-empty string');
  }
}

/** Snapshot a validated JSON value into ledger-owned storage (callers may keep mutating input). */
function cloneJson<T extends JsonValue>(value: T): T {
  return cloneJsonValue(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** 条目形状谓词（非抛式——恢复路径 fail-loud 抛 RangeError，取证路径把形状问题当结果返回） */
function readOwnDataProperty(record: Record<string, unknown>, key: string): { present: boolean; value: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !('value' in descriptor)) return { present: false, value: undefined };
  return { present: true, value: descriptor.value };
}

function isWellFormedEntry(entry: unknown): boolean {
  try {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
    const proto = Object.getPrototypeOf(entry);
    if (proto !== Object.prototype && proto !== null) return false;
    const record = entry as Record<string, unknown>;
    const seq = readOwnDataProperty(record, 'seq');
    const kind = readOwnDataProperty(record, 'kind');
    const prevHash = readOwnDataProperty(record, 'prevHash');
    const hash = readOwnDataProperty(record, 'hash');
    const payload = readOwnDataProperty(record, 'payload');
    if (!seq.present || !kind.present || !prevHash.present || !hash.present || !payload.present) {
      return false;
    }
    return (
      typeof seq.value === 'number' &&
      Number.isSafeInteger(seq.value) &&
      seq.value >= 1 &&
      typeof kind.value === 'string' &&
      kind.value !== '' &&
      typeof prevHash.value === 'string' &&
      typeof hash.value === 'string' &&
      isJsonValue(payload.value)
    );
  } catch {
    return false;
  }
}

/** Read a restorable chain entry once into plain data. Caller-controlled proxy
 * descriptors must not be re-read between shape validation and adoption. */
function snapshotRestorableEntry(entry: unknown): TxLedgerEntry | null {
  try {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const proto = Object.getPrototypeOf(entry);
    if (proto !== Object.prototype && proto !== null) return null;
    const record = entry as Record<string, unknown>;
    const seq = readOwnDataProperty(record, 'seq');
    const kind = readOwnDataProperty(record, 'kind');
    const prevHash = readOwnDataProperty(record, 'prevHash');
    const hash = readOwnDataProperty(record, 'hash');
    const payload = readOwnDataProperty(record, 'payload');
    if (!seq.present || !kind.present || !prevHash.present || !hash.present || !payload.present) return null;
    if (
      typeof seq.value !== 'number' || !Number.isSafeInteger(seq.value) || seq.value < 1 ||
      typeof kind.value !== 'string' || kind.value === '' ||
      typeof prevHash.value !== 'string' || typeof hash.value !== 'string' ||
      !isJsonValue(payload.value)
    ) return null;
    return {
      seq: seq.value,
      kind: kind.value,
      prevHash: prevHash.value,
      hash: hash.value,
      payload: payload.value as JsonValue,
    };
  } catch {
    return null;
  }
}

/** Copy only the five canonical own data fields (extra props/accessors are ignored, never read). */
function adoptEntry(entry: TxLedgerEntry): TxLedgerEntry {
  const record = entry as unknown as Record<string, unknown>;
  return {
    seq: readOwnDataProperty(record, 'seq').value as number,
    kind: readOwnDataProperty(record, 'kind').value as string,
    payload: readOwnDataProperty(record, 'payload').value as JsonValue,
    prevHash: readOwnDataProperty(record, 'prevHash').value as string,
    hash: readOwnDataProperty(record, 'hash').value as string,
  };
}

function entryHash(entry: Omit<TxLedgerEntry, 'hash'>): string {
  return canonicalHash({
    seq: entry.seq,
    kind: entry.kind,
    payload: entry.payload,
    prevHash: entry.prevHash,
  });
}

/**
 * 校验任意（可反序列化的）链。全链自创世条起：entry[0].prevHash === ''、
 * seq = 下标 + 1、每条 hash 重算匹配、prevHash 链接前条。空链 ok。
 */
function hasOnlyArrayIndexes(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  let count = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        count += 1;
        continue;
      }
    }
    return false;
  }
  return count === length;
}

export function verifyChain(entries: readonly TxLedgerEntry[]): ChainVerification {
  let length: number;
  try {
    if (!Array.isArray(entries)) return { ok: false, firstBrokenIndex: 0 };
    const lengthDescriptor = Object.getOwnPropertyDescriptor(entries as object, 'length');
    if (
      lengthDescriptor === undefined ||
      !('value' in lengthDescriptor) ||
      typeof lengthDescriptor.value !== 'number' ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0
    ) {
      return { ok: false, firstBrokenIndex: 0 };
    }
    length = lengthDescriptor.value;
  } catch {
    return { ok: false, firstBrokenIndex: 0 };
  }
  if (!hasOnlyArrayIndexes(entries as object, length)) {
    return { ok: false, firstBrokenIndex: 0 };
  }
  let prevHash = '';
  for (let i = 0; i < length; i++) {
    let raw: unknown;
    try {
      const entryDescriptor = Object.getOwnPropertyDescriptor(entries as object, String(i));
      if (entryDescriptor === undefined || !('value' in entryDescriptor)) {
        return { ok: false, firstBrokenIndex: i };
      }
      raw = entryDescriptor.value;
    } catch {
      return { ok: false, firstBrokenIndex: i };
    }
    if (raw === null || typeof raw !== 'object') return { ok: false, firstBrokenIndex: i };
    let rawIsArray = false;
    try {
      rawIsArray = Array.isArray(raw);
    } catch {
      return { ok: false, firstBrokenIndex: i };
    }
    if (rawIsArray) return { ok: false, firstBrokenIndex: i };
    let rawProto: object | null;
    try {
      rawProto = Object.getPrototypeOf(raw as object);
    } catch {
      return { ok: false, firstBrokenIndex: i };
    }
    if (rawProto !== Object.prototype && rawProto !== null) return { ok: false, firstBrokenIndex: i };
    let seq: unknown;
    let kind: unknown;
    let payload: unknown;
    let entryPrevHash: unknown;
    let hash: unknown;
    try {
      const record = raw as Record<string, unknown>;
      const seqRead = readOwnDataProperty(record, 'seq');
      const kindRead = readOwnDataProperty(record, 'kind');
      const payloadRead = readOwnDataProperty(record, 'payload');
      const prevHashRead = readOwnDataProperty(record, 'prevHash');
      const hashRead = readOwnDataProperty(record, 'hash');
      if (
        !seqRead.present ||
        !kindRead.present ||
        !payloadRead.present ||
        !prevHashRead.present ||
        !hashRead.present
      ) {
        return { ok: false, firstBrokenIndex: i };
      }
      seq = seqRead.value;
      kind = kindRead.value;
      payload = payloadRead.value;
      entryPrevHash = prevHashRead.value;
      hash = hashRead.value;
    } catch {
      return { ok: false, firstBrokenIndex: i };
    }
    if (seq !== i + 1 || entryPrevHash !== prevHash) {
      return { ok: false, firstBrokenIndex: i };
    }
    if (typeof kind !== 'string' || kind === '') {
      return { ok: false, firstBrokenIndex: i };
    }
    let expectedHash: string;
    try {
      expectedHash = entryHash({
        seq: i + 1,
        kind: kind as string,
        payload: payload as JsonValue,
        prevHash,
      });
    } catch {
      return { ok: false, firstBrokenIndex: i };
    }
    if (hash !== expectedHash) return { ok: false, firstBrokenIndex: i };
    prevHash = expectedHash;
  }
  return { ok: true, firstBrokenIndex: null };
}

/**
 * 取证检查（切片 6：MCP 链取证的地基，宿主也可直接用）：对不可信输入做
 * 形状校验 + 全链验证 + 计数摘要，**永不抛**——判别联合结果：
 * - 'ok'：链完整（entryCount / tipHash / kindCounts）；
 * - 'shape-error'：不是良构条目数组（entryIndex 定位，非数组输入 null）；
 * - 'chain-broken'：形状通过但哈希链失配（firstBrokenIndex 同 verifyChain 语义）。
 *
 * 与 fromEntries 的分工：fromEntries 是**恢复路径**（fail-loud，破损即抛，
 * 只收养可信链）；inspectLedger 是**取证路径**（fail-closed 不 fail-dead，
 * 把问题当结果报告——事故现场可能正是破损链，取证工具不能拒绝对话）。
 */
export function inspectLedger(input: unknown): LedgerInspection {
  try {
    if (!Array.isArray(input)) {
      return { status: 'shape-error', message: 'entries must be an array of chain entries', entryIndex: null };
    }
    const length = input.length;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      return { status: 'shape-error', message: 'entries must be an array of chain entries', entryIndex: null };
    }
    if (!hasOnlyArrayIndexes(input, length)) {
      return { status: 'shape-error', message: 'entries must be an array of chain entries', entryIndex: null };
    }
    const entries: TxLedgerEntry[] = [];
    for (let i = 0; i < length; i++) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(input, String(i));
      } catch {
        return { status: 'shape-error', message: `entry ${i} is not a well-formed chain entry`, entryIndex: i };
      }
      if (descriptor === undefined || !('value' in descriptor) || !isWellFormedEntry(descriptor.value)) {
        return { status: 'shape-error', message: `entry ${i} is not a well-formed chain entry`, entryIndex: i };
      }
      entries.push(adoptEntry(descriptor.value));
    }
    const verification = verifyChain(entries);
    if (!verification.ok) {
      return {
        status: 'chain-broken',
        firstBrokenIndex: verification.firstBrokenIndex ?? entries.length,
        entryCount: entries.length,
      };
    }
    // kind 来自不可信账本（只要求非空字符串，无 NAME_PATTERN 约束）——普通对象上
    // `counts['__proto__'] = n` 会走原型 setter 静默 no-op（计数丢失）、`'constructor'`
    // 读到 Object 构造器做 `Object + 1` 字符串拼接污染 Record<string, number> 契约
    // （探针实证 sum 2≠4）。null-prototype 聚合 + 展开拷贝（DefineOwnProperty 语义，
    // 不走 setter）保证任意 kind 的计数落到自有键（KAN-062 同类，KAN-066）。
    const counts = Object.create(null) as Record<string, number>;
    for (const entry of entries) {
      counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    }
    const kindCounts: Record<string, number> = { ...counts };
    const tipHash = entries.length === 0 ? '' : entries[entries.length - 1]!.hash;
    return { status: 'ok', entryCount: entries.length, tipHash, kindCounts };
  } catch {
    // Hostile accessors/proxies may throw during shape checks, hashing or counting.
    return {
      status: 'shape-error',
      message: 'entries could not be inspected as a well-formed chain entry array',
      entryIndex: null,
    };
  }
}

/** 追加式哈希链账本（单写者；entries 不可变，getEntries 返回副本） */
export class TxLedger {
  private readonly entries: TxLedgerEntry[] = [];

  get length(): number {
    return this.entries.length;
  }

  /** 最新条 hash；空账本 ''（可作为跨会话续链的 prevHash 起点） */
  tip(): string {
    return this.entries.length === 0 ? '' : this.entries[this.entries.length - 1]!.hash;
  }

  append(kind: string, payload: JsonValue): TxLedgerEntry {
    assertKind(kind);
    if (!isJsonValue(payload)) {
      throw new RangeError('payload must be a JSON value');
    }
    // Hash the snapshot has actually recorded: a caller retaining/mutating its
    // input (or an event observer mutating the object passed to append) must
    // not silently corrupt the chain or the ledger's stored payload.
    const snapshot = deepFreeze(cloneJson(payload));
    const pending = { seq: this.entries.length + 1, kind, payload: snapshot, prevHash: this.tip() };
    let hash: string;
    try {
      hash = entryHash(pending);
    } catch {
      throw new RangeError('payload exceeds the ledger canonical JSON depth limit');
    }
    const entry: TxLedgerEntry = { ...pending, hash };
    this.entries.push(entry);
    // 返回浅拷贝：调用方改 entry 字段不能触碰账本内部条目。
    return { ...entry };
  }

  getEntries(): readonly TxLedgerEntry[] {
    // 每次导出新数组 + 新条目对象；payload 本身已深冻结（append 与 fromEntries 均快照）。
    return this.entries.map((entry) => ({ ...entry }));
  }

  /** Validate that a payload can be recorded in this exact ledger position. */
  assertCanAppend(kind: string, payload: JsonValue): void {
    assertKind(kind);
    if (!isJsonValue(payload)) throw new RangeError('payload must be a JSON value');
    const snapshot = cloneJson(payload);
    try {
      entryHash({ seq: this.entries.length + 1, kind, payload: snapshot, prevHash: this.tip() });
    } catch {
      throw new RangeError('payload exceeds the ledger canonical JSON depth limit');
    }
  }

  verify(): ChainVerification {
    return verifyChain(this.entries);
  }

  /**
   * 从既有链恢复账本并续链（切片 4：持久化与续链，KAN-040）——形状
   * 校验 + verifyChain 全链校验通过后收养既有条目；payload 会深拷贝并冻结，
   * 与 append 的快照语义一致，调用方后续修改输入不会污染账本内部数据；
   * 此后 append 从 tip 续链（seq 接续、prevHash = 收养链末条 hash）。
   *
   * 进程重启/跨会话的**取证连续性**：新账本与旧链密码学连续，事故复
   * 盘跨重启可信——重启前的历史篡改照常在原下标检出。注意恢复语义是
   * 账本连续，**不是事务状态复活**（补偿需要活的动作实现，宿主重启
   * 后须自行处理重启前的已提交动作）。
   *
   * 破损链拒绝收养（fail-loud）：扩展一条不可信的链 = 为伪造历史背
   * 书——firstBrokenIndex 进错误消息。
   */
  static fromEntries(entries: readonly TxLedgerEntry[]): TxLedger {
    let length: number;
    try {
      if (!Array.isArray(entries)) {
        throw new RangeError('entries must be an array of chain entries');
      }
      const lengthRead = readOwnDataProperty(entries as unknown as Record<string, unknown>, 'length');
      if (
        !lengthRead.present ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        throw new RangeError('entries must be an array of chain entries');
      }
      length = lengthRead.value;
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new RangeError('entries must be an array of chain entries');
    }
    if (!hasOnlyArrayIndexes(entries as unknown as object, length)) {
      throw new RangeError('entries must be an array of chain entries');
    }
    const adopted: TxLedgerEntry[] = [];
    for (let i = 0; i < length; i++) {
      let entry: unknown;
      try {
        const read = readOwnDataProperty(entries as unknown as Record<string, unknown>, String(i));
        if (!read.present) throw new RangeError(`entry ${i} is not a well-formed chain entry`);
        entry = read.value;
      } catch (error) {
        if (error instanceof RangeError) throw error;
        throw new RangeError(`entry ${i} is not a well-formed chain entry`);
      }
      const adoptedEntry = snapshotRestorableEntry(entry);
      if (adoptedEntry === null) {
        throw new RangeError(`entry ${i} is not a well-formed chain entry`);
      }
      try {
        adopted.push({ ...adoptedEntry, payload: deepFreeze(cloneJson(adoptedEntry.payload)) });
      } catch {
        throw new RangeError(`entry ${i} payload could not be adopted as JSON data`);
      }
    }
    const verification = verifyChain(adopted);
    if (!verification.ok) {
      throw new RangeError(
        `cannot restore ledger: chain broken at index ${verification.firstBrokenIndex}`,
      );
    }
    const ledger = new TxLedger();
    for (const entry of adopted) {
      ledger.entries.push(entry);
    }
    return ledger;
  }
}

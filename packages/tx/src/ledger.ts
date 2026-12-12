import { canonicalHash, isJsonValue } from '@genui/ir';
import type { JsonValue } from '@genui/ir';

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

function assertKind(kind: string): void {
  if (typeof kind !== 'string' || kind === '') {
    throw new RangeError('kind must be a non-empty string');
  }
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
export function verifyChain(entries: readonly TxLedgerEntry[]): ChainVerification {
  let prevHash = '';
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const expected = {
      seq: i + 1,
      kind: entry.kind,
      payload: entry.payload,
      prevHash: prevHash,
    };
    if (entry.seq !== i + 1 || entry.prevHash !== prevHash || entry.hash !== entryHash(expected)) {
      return { ok: false, firstBrokenIndex: i };
    }
    prevHash = entry.hash;
  }
  return { ok: true, firstBrokenIndex: null };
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
    const pending = { seq: this.entries.length + 1, kind, payload, prevHash: this.tip() };
    const entry: TxLedgerEntry = { ...pending, hash: entryHash(pending) };
    this.entries.push(entry);
    return entry;
  }

  getEntries(): readonly TxLedgerEntry[] {
    return [...this.entries];
  }

  verify(): ChainVerification {
    return verifyChain(this.entries);
  }
}

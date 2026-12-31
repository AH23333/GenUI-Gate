import { describe, expect, it } from 'vitest';
import { TxLedger, inspectLedger } from '../src/ledger';
import type { LedgerInspection, TxLedgerEntry } from '../src/ledger';

/** 切片 6：取证检查（KAN-045）——不可信输入永不抛，判别联合结果 */

function buildLedger(): TxLedger {
  const ledger = new TxLedger();
  ledger.append('stage', { txId: 't1', kind: 'file-write' });
  ledger.append('commit', { txId: 't1', evidence: { path: '/tmp/x', bytes: 3 } });
  ledger.append('revert', { txId: 't1', evidence: { path: '/tmp/x', bytes: 3 } });
  return ledger;
}

describe('inspectLedger（切片 6：取证检查，永不抛）', () => {
  it('ok 黄金：计数 + tipHash + kindCounts 精确', () => {
    const ledger = buildLedger();
    const inspection = inspectLedger(ledger.getEntries());
    expect(inspection).toEqual({
      status: 'ok',
      entryCount: 3,
      tipHash: ledger.tip(),
      kindCounts: { stage: 1, commit: 1, revert: 1 },
    });
  });

  it('空链 ok：entryCount 0 / tipHash "" / kindCounts {}', () => {
    expect(inspectLedger([])).toEqual({ status: 'ok', entryCount: 0, tipHash: '', kindCounts: {} });
  });

  it('非数组输入：shape-error，entryIndex null', () => {
    for (const hostile of [undefined, null, 42, 'entries', {}, { seq: 1 }]) {
      expect(inspectLedger(hostile)).toEqual({
        status: 'shape-error',
        message: expect.stringContaining('array'),
        entryIndex: null,
      });
    }
  });

  it('坏条目：entryIndex 精确（第 3 条 payload 越界）', () => {
    const entries = buildLedger().getEntries() as unknown[];
    entries[2] = { ...(entries[2] as TxLedgerEntry), payload: undefined };
    expect(inspectLedger(entries)).toEqual({
      status: 'shape-error',
      message: expect.stringContaining('entry 2'),
      entryIndex: 2,
    });
  });

  it('坏条目形状变体：seq 非整数 / kind 非字符串 / hash 缺席 / 条目非对象——全部 shape-error 不抛', () => {
    const base = buildLedger().getEntries();
    const variants: unknown[][] = [
      [{ ...base[0]!, seq: 1.5 }],
      [{ ...base[0]!, seq: '1' }],
      [{ ...base[0]!, kind: '' }],
      [{ ...base[0]!, kind: 7 }],
      [{ ...base[0]!, hash: undefined }],
      [{ ...base[0]!, prevHash: 0 }],
      [42],
      [null],
      [['not', 'an', 'entry']],
      [{ ...base[0]!, payload: { fn: () => 1 } }],
    ];
    for (const variant of variants) {
      const inspection = inspectLedger(variant);
      expect(inspection.status).toBe('shape-error');
      if (inspection.status !== 'shape-error') throw new Error('unreachable');
      expect(inspection.entryIndex).toBe(0);
    }
  });

  it('treats seq outside positive safe integers as shape errors', () => {
    const base = buildLedger().getEntries()[0]!;
    for (const seq of [0, -1, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1]) {
      const inspection = inspectLedger([{ ...base, seq }]);
      expect(inspection, String(seq)).toMatchObject({ status: 'shape-error', entryIndex: 0 });
      expect(
        () => TxLedger.fromEntries([{ ...base, seq }] as unknown as TxLedgerEntry[]),
        String(seq),
      ).toThrow(RangeError);
    }
  });

  it('rejects prototype-inherited entries and never throws on accessors or proxy inputs', () => {
    const base = buildLedger().getEntries();
    const inherited = Object.create(base[0]!);
    expect(inspectLedger([inherited])).toMatchObject({ status: 'shape-error', entryIndex: 0 });
    expect(() => TxLedger.fromEntries([inherited] as unknown as TxLedgerEntry[])).toThrow(RangeError);

    const accessor: Record<string, unknown> = { ...base[0] };
    let reads = 0;
    Object.defineProperty(accessor, 'kind', {
      get() {
        reads += 1;
        return base[0]!.kind;
      },
      enumerable: true,
    });
    expect(inspectLedger([accessor])).toMatchObject({ status: 'shape-error', entryIndex: 0 });
    expect(reads).toBe(0);

    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, 'seq', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(() => inspectLedger([throwing])).not.toThrow();
    expect(inspectLedger([throwing])).toMatchObject({ status: 'shape-error', entryIndex: 0 });

    const proxyArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('proxy boom');
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(() => inspectLedger(proxyArray)).not.toThrow();
    expect(inspectLedger(proxyArray)).toMatchObject({ status: 'shape-error', entryIndex: null });

    let indexReads = 0;
    const accessorArray = [base[0]!] as unknown[];
    Object.defineProperty(accessorArray, '0', {
      enumerable: true,
      get() {
        indexReads += 1;
        return base[0];
      },
    });
    expect(inspectLedger(accessorArray)).toMatchObject({ status: 'shape-error', entryIndex: 0 });
    expect(indexReads).toBe(0);
  });

  it('snapshots each chain entry once instead of re-reading it between shape check and hashing', () => {
    const valid = buildLedger().getEntries()[0]!;
    let kindReads = 0;
    const stateful = new Proxy(valid, {
      getOwnPropertyDescriptor(target, key) {
        const desc = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === 'kind' && desc !== undefined && 'value' in desc) {
          kindReads += 1;
          if (kindReads >= 2) return { ...desc, value: 'changed' };
        }
        return desc;
      },
    });
    expect(inspectLedger([stateful])).toEqual({
      status: 'ok',
      entryCount: 1,
      tipHash: valid.hash,
      kindCounts: { stage: 1 },
    });
    expect(kindReads).toBe(1);
  });

  it('snapshots a stateful payload once instead of validating one view and hashing another', () => {
    const valid = buildLedger().getEntries()[0]!;
    const hidden: Record<string | symbol, unknown> = { ...(valid.payload as object) };
    hidden[Symbol('extra')] = 'hidden';
    let payloadOwnKeys = 0;
    const payloadProxy = new Proxy(valid.payload as object, {
      ownKeys(target) {
        payloadOwnKeys += 1;
        return payloadOwnKeys <= 2 ? Reflect.ownKeys(target) : Reflect.ownKeys(hidden);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(payloadOwnKeys <= 2 ? target : hidden, key);
      },
    });
    expect(inspectLedger([{ ...valid, payload: payloadProxy }])).toEqual({
      status: 'ok',
      entryCount: 1,
      tipHash: valid.hash,
      kindCounts: { stage: 1 },
    });
    // cloneJsonValue now enumerates object ownKeys in a single view.
    expect(payloadOwnKeys).toBe(1);
  });

  it('rejects huge sparse entries arrays without scanning or materializing indices', () => {
    const valid = buildLedger().getEntries()[0]!;
    const target = new Array(50_000);
    let descriptorCalls = 0;
    const fake = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value: valid, writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect(inspectLedger(fake)).toMatchObject({ status: 'shape-error', entryIndex: null });
    expect(descriptorCalls).toBe(0);
    const started = performance.now();
    expect(() => TxLedger.fromEntries(fake as unknown as TxLedgerEntry[])).toThrow(
      /entries must be an array of chain entries/,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(descriptorCalls).toBe(0);
  });

  it('rejects proxies whose get length disagrees with their own length descriptor', () => {
    const valid = buildLedger().getEntries()[0]!;
    let lengthGets = 0;
    const lying = new Proxy([valid], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          lengthGets += 1;
          return 0;
        }
        return Reflect.get(target, prop, receiver);
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(inspectLedger(lying as unknown as [typeof valid])).toEqual({
      status: 'shape-error',
      message: 'entries must be an array of chain entries',
      entryIndex: null,
    });
    expect(lengthGets).toBe(1);
  });

  it('chain-broken：篡改 payload 首失配下标 1', () => {
    const entries = [...buildLedger().getEntries()] as { payload: unknown }[];
    entries[1]!.payload = { tampered: true };
    expect(inspectLedger(entries)).toEqual({
      status: 'chain-broken',
      firstBrokenIndex: 1,
      entryCount: 3,
    });
  });

  it('chain-broken 变体：hash 篡改 / prevHash 断链 / seq 改动 / 截断后缀——下标定位各路', () => {
    const base = buildLedger().getEntries();
    const tamperHash = base.map((e, i) => (i === 0 ? { ...e, hash: 'f'.repeat(64) } : e));
    expect(inspectLedger(tamperHash)).toMatchObject({ status: 'chain-broken', firstBrokenIndex: 0 });
    const breakLink = base.map((e, i) => (i === 2 ? { ...e, prevHash: '0'.repeat(64) } : e));
    expect(inspectLedger(breakLink)).toMatchObject({ status: 'chain-broken', firstBrokenIndex: 2 });
    const renumber = base.map((e, i) => (i === 1 ? { ...e, seq: 9 } : e));
    expect(inspectLedger(renumber)).toMatchObject({ status: 'chain-broken', firstBrokenIndex: 1 });
    const truncated = [base[0]!, base[2]!];
    expect(inspectLedger(truncated)).toMatchObject({ status: 'chain-broken', firstBrokenIndex: 1 });
  });

  it('JSON round-trip 后照常 ok（持久化取证路径）', () => {
    const entries = JSON.parse(JSON.stringify(buildLedger().getEntries())) as unknown;
    const inspection = inspectLedger(entries);
    expect(inspection).toEqual({
      status: 'ok',
      entryCount: 3,
      tipHash: buildLedger().tip(),
      kindCounts: { stage: 1, commit: 1, revert: 1 },
    });
  });

  it('与 fromEntries 分工：破损链 fromEntries 抛（恢复 fail-loud）、inspect 报告（取证 fail-closed）', () => {
    const entries = [...buildLedger().getEntries()] as { payload: unknown }[];
    entries[0]!.payload = { tampered: true };
    expect(() => TxLedger.fromEntries(entries as TxLedgerEntry[])).toThrow(RangeError);
    expect(inspectLedger(entries)).toMatchObject({ status: 'chain-broken', firstBrokenIndex: 0 });
  });

  it('kindCounts 聚合：同 kind 多条累计', () => {
    const ledger = new TxLedger();
    ledger.append('note', { a: 1 });
    ledger.append('note', { b: 2 });
    ledger.append('commit', { c: 3 });
    expect(inspectLedger(ledger.getEntries())).toMatchObject({
      status: 'ok',
      entryCount: 3,
      kindCounts: { note: 2, commit: 1 },
    });
  });

  it('hostile kind 名不丢计数不污染数值契约（__proto__ / constructor）', () => {
    // 修复前：普通对象聚合——'__proto__' 赋值走原型 setter 静默 no-op（计数丢失）、
    // 'constructor' 读到 Object 构造器做 `Object + 1` 字符串拼接（Record<string, number> 契约破坏）
    const ledger = new TxLedger();
    ledger.append('__proto__', { a: 1 });
    ledger.append('constructor', { b: 2 });
    ledger.append('note', { c: 3 });
    const inspection = inspectLedger(ledger.getEntries());
    expect(inspection.status).toBe('ok');
    if (inspection.status !== 'ok') throw new Error('unreachable');
    expect(inspection.kindCounts).toEqual({ ['__proto__']: 1, constructor: 1, note: 1 });
    expect(JSON.parse(JSON.stringify(inspection.kindCounts))).toEqual({
      ['__proto__']: 1,
      constructor: 1,
      note: 1,
    });
    const values = Object.values(inspection.kindCounts);
    expect(values.every((count) => typeof count === 'number')).toBe(true);
    expect(values.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('确定性 ×50：同一输入恒得同一报告', () => {
    const input: unknown = JSON.parse(JSON.stringify(buildLedger().getEntries()));
    const first = inspectLedger(input);
    for (let i = 0; i < 50; i++) {
      expect(inspectLedger(input)).toEqual(first);
    }
  });
});

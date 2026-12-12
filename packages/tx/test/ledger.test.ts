import { canonicalHash } from '@genui/ir';
import type { JsonObject } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { TxLedger, verifyChain } from '../src/ledger';
import type { TxLedgerEntry } from '../src/ledger';

describe('TxLedger.append', () => {
  it('创世条：seq 1、prevHash 空串、hash = canonical 复合', () => {
    const ledger = new TxLedger();
    const entry = ledger.append('stage', { proposal: 'p1' });
    expect(entry.seq).toBe(1);
    expect(entry.prevHash).toBe('');
    expect(entry.kind).toBe('stage');
    expect(entry.payload).toEqual({ proposal: 'p1' });
    expect(entry.hash).toBe(canonicalHash({ seq: 1, kind: 'stage', payload: { proposal: 'p1' }, prevHash: '' }));
    expect(ledger.length).toBe(1);
    expect(ledger.tip()).toBe(entry.hash);
  });

  it('链式：第二条 prevHash = 首条 hash，seq 单调', () => {
    const ledger = new TxLedger();
    const first = ledger.append('stage', { a: 1 });
    const second = ledger.append('commit', { a: 1, confirmed: true });
    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(first.hash);
    expect(ledger.tip()).toBe(second.hash);
  });

  it('kind 校验 fail-loud；payload 必须 JSON', () => {
    const ledger = new TxLedger();
    expect(() => ledger.append('', {})).toThrow(RangeError);
    expect(() => ledger.append('ok', undefined as unknown as JsonObject)).toThrow(RangeError);
    expect(ledger.length).toBe(0);
  });
});

describe('verifyChain', () => {
  it('干净链 ok（含空链）；下标与 null 口径', () => {
    expect(verifyChain([])).toEqual({ ok: true, firstBrokenIndex: null });
    const ledger = new TxLedger();
    for (let i = 0; i < 50; i++) ledger.append('op', { i });
    const result = verifyChain(ledger.getEntries());
    expect(result).toEqual({ ok: true, firstBrokenIndex: null });
    expect(ledger.verify()).toEqual(result);
  });

  it('篡改中间条 payload → 首个失配下标精确指向该条', () => {
    const ledger = new TxLedger();
    for (let i = 0; i < 5; i++) ledger.append('op', { i });
    const corrupted = ledger
      .getEntries()
      .map((entry, index) => (index === 2 ? { ...entry, payload: { i: 999 } } : entry));
    expect(verifyChain(corrupted)).toEqual({ ok: false, firstBrokenIndex: 2 });
  });

  it('篡改 hash 本身 / 断链（prevHash 替换）/ seq 改动 → 各自检出', () => {
    const ledger = new TxLedger();
    for (let i = 0; i < 4; i++) ledger.append('op', { i });
    const entries = ledger.getEntries();
    const badHash = entries.map((e, i) => (i === 1 ? { ...e, hash: 'deadbeef' } : e));
    expect(verifyChain(badHash).firstBrokenIndex).toBe(1);
    const badLink: TxLedgerEntry[] = [...entries];
    badLink[2] = { ...badLink[2]!, prevHash: 'deadbeef' };
    expect(verifyChain(badLink).firstBrokenIndex).toBe(2);
    const badSeq = entries.map((e, i) => (i === 3 ? { ...e, seq: 99 } : e));
    expect(verifyChain(badSeq).firstBrokenIndex).toBe(3);
  });

  it('截断链（后缀）从创世口径判 broken——取证语义：无头链不可全信', () => {
    const ledger = new TxLedger();
    for (let i = 0; i < 4; i++) ledger.append('op', { i });
    const suffix = ledger.getEntries().slice(2);
    expect(verifyChain(suffix)).toEqual({ ok: false, firstBrokenIndex: 0 });
  });

  it('JSON round-trip：序列化/反序列化后链校验仍 ok（MCP/持久化就绪）', () => {
    const ledger = new TxLedger();
    ledger.append('stage', { p: 'x' });
    ledger.append('commit', { p: 'x', ok: true });
    ledger.append('revert', { to: 1 });
    const roundTripped = JSON.parse(JSON.stringify(ledger.getEntries())) as TxLedgerEntry[];
    expect(verifyChain(roundTripped).ok).toBe(true);
  });

  it('确定性 ×100：同追加序列两账本全链 deep-equal', () => {
    const run = (): string => {
      const ledger = new TxLedger();
      ledger.append('stage', { v: 1 });
      ledger.append('commit', { v: 1 });
      ledger.append('revert', { steps: 1 });
      return JSON.stringify(ledger.getEntries());
    };
    const golden = run();
    for (let i = 0; i < 100; i++) expect(run()).toBe(golden);
  });
});

describe('TxLedger 副本语义', () => {
  it('getEntries 返回副本：外部修改不污染账本', () => {
    const ledger = new TxLedger();
    ledger.append('op', { i: 0 });
    const copy = ledger.getEntries();
    (copy as TxLedgerEntry[]).pop();
    expect(ledger.length).toBe(1);
    expect(ledger.verify().ok).toBe(true);
  });
});

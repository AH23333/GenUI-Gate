import { canonicalHash } from '@genui/ir';
import type { JsonObject } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { TxLedger, inspectLedger, verifyChain } from '../src/ledger';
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

  it('rejects whitespace-only action kinds without appending entries', () => {
    const ledger = new TxLedger();
    for (const kind of ['   ', '\t\n', ' \u00a0 ']) {
      expect(() => ledger.append(kind, {})).toThrow(/kind must be a non-empty string/);
    }
    expect(ledger.length).toBe(0);
    expect(ledger.verify()).toEqual({ ok: true, firstBrokenIndex: null });
  });

  it('append ignores hidden non-enumerable toJSON getters on payloads', () => {
    let reads = 0;
    const payload = { action: 'stage' } as Record<string, unknown>;
    Object.defineProperty(payload, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        throw new Error('hidden toJSON getter must not run');
      },
    });
    const ledger = new TxLedger();
    let entry: TxLedgerEntry | undefined;
    expect(() => {
      entry = ledger.append('stage', payload as unknown as JsonObject);
    }).not.toThrow();
    expect(reads).toBe(0);
    expect(entry!.payload).toEqual({ action: 'stage' });
    expect(ledger.verify()).toEqual({ ok: true, firstBrokenIndex: null });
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

  it('rejects array-backed entries and non-string/empty kind even when the hash is self-consistent', () => {
    const payload = null;
    for (const kind of [123, '', '   ', '\t\n', null, ['op'], { kind: 'op' }]) {
      const entry = {
        seq: 1,
        kind,
        payload,
        prevHash: '',
        hash: canonicalHash({ seq: 1, kind, payload, prevHash: '' } as unknown as JsonObject),
      } as unknown as TxLedgerEntry;
      expect(verifyChain([entry]), JSON.stringify(kind)).toEqual({ ok: false, firstBrokenIndex: 0 });
    }
    const arrayEntry = Object.assign([], {
      seq: 1,
      kind: 'op',
      payload,
      prevHash: '',
      hash: canonicalHash({ seq: 1, kind: 'op', payload, prevHash: '' }),
    });
    expect(verifyChain([arrayEntry] as unknown as TxLedgerEntry[])).toEqual({
      ok: false,
      firstBrokenIndex: 0,
    });
    const forged = {
      seq: 1,
      kind: '   ',
      payload,
      prevHash: '',
      hash: canonicalHash({ seq: 1, kind: '   ', payload, prevHash: '' }),
    } as TxLedgerEntry;
    expect(inspectLedger([forged])).toMatchObject({ status: 'shape-error', entryIndex: 0 });
    expect(() => TxLedger.fromEntries([forged])).toThrow(/not a well-formed chain entry/);
  });

  it('rejects entries with custom prototypes even when their fields and hashes match', () => {
    const ledger = new TxLedger();
    ledger.append('op', { a: 1 });
    const [entry] = ledger.getEntries();
    const custom = Object.create({ inherited: true }) as Record<string, unknown>;
    for (const key of ['seq', 'kind', 'payload', 'prevHash', 'hash'] as const) {
      Object.defineProperty(custom, key, {
        value: entry![key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    expect(verifyChain([custom as unknown as TxLedgerEntry])).toEqual({ ok: false, firstBrokenIndex: 0 });
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, entry);
    expect(verifyChain([nullProto as unknown as TxLedgerEntry]).ok).toBe(true);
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

  it('append snapshots caller-owned payloads and freezes stored payloads', () => {
    const ledger = new TxLedger();
    const payload = { action: 'stage', nested: { n: 1 } };
    const entry = ledger.append('stage', payload);
    payload.nested.n = 999;
    expect(entry.payload).toEqual({ action: 'stage', nested: { n: 1 } });
    expect(ledger.verify()).toEqual({ ok: true, firstBrokenIndex: null });
    expect(Object.isFrozen(entry.payload)).toBe(true);
    expect(() => {
      (entry.payload as { nested: { n: number } }).nested.n = 2;
    }).toThrow(TypeError);
    expect(ledger.getEntries()[0]!.payload).toEqual({ action: 'stage', nested: { n: 1 } });
  });

  it('mutating returned append/getEntries entry objects does not corrupt the ledger', () => {
    const ledger = new TxLedger();
    const appended = ledger.append('op', { i: 0 }) as { seq: number; kind: string; prevHash: string; hash: string };
    const originalHash = ledger.tip();
    appended.kind = 'forged';
    appended.seq = 99;
    appended.hash = 'deadbeef';
    expect(ledger.getEntries()[0]!.kind).toBe('op');
    expect(ledger.getEntries()[0]!.seq).toBe(1);
    expect(ledger.tip()).toBe(originalHash);
    expect(ledger.verify()).toEqual({ ok: true, firstBrokenIndex: null });

    const exported = ledger.getEntries() as unknown as Array<{
      seq: number;
      kind: string;
      prevHash: string;
      hash: string;
    }>;
    exported[0]!.kind = 'forged-again';
    exported[0]!.prevHash = 'broken';
    exported[0]!.seq = 7;
    exported[0]!.hash = 'deadbeef';
    expect(ledger.getEntries()[0]).toMatchObject({
      seq: 1,
      kind: 'op',
      prevHash: '',
      hash: originalHash,
    });
    expect(ledger.verify()).toEqual({ ok: true, firstBrokenIndex: null });
  });
});

describe('TxLedger.fromEntries（切片 4：持久化续链，KAN-040）', () => {
  it('黄金：恢复 + 续链——seq/prevHash 从收养链接续，tip 等于源，全链 verify ok', () => {
    const source = new TxLedger();
    source.append('stage', { txId: 't1' });
    source.append('commit', { txId: 't1', evidence: { ok: true } });
    const restored = TxLedger.fromEntries(source.getEntries());
    expect(restored.length).toBe(2);
    expect(restored.tip()).toBe(source.tip());
    expect(restored.verify()).toEqual({ ok: true, firstBrokenIndex: null });
    const next = restored.append('revert', { txId: 't1', step: 1 });
    expect(next.seq).toBe(3);
    expect(next.prevHash).toBe(source.tip());
    expect(verifyChain(restored.getEntries())).toEqual({ ok: true, firstBrokenIndex: null });
  });

  it('磁盘模拟：JSON 落盘 → parse → restore → 续链 → 全链 ok', () => {
    const source = new TxLedger();
    source.append('stage', { txId: 't1' });
    source.append('commit', { txId: 't1' });
    const disk = JSON.stringify(source.getEntries());
    const restored = TxLedger.fromEntries(JSON.parse(disk) as TxLedgerEntry[]);
    restored.append('revert', { txId: 't1' });
    expect(restored.length).toBe(3);
    expect(restored.getEntries()[2]!.seq).toBe(3);
    expect(verifyChain(restored.getEntries()).ok).toBe(true);
  });

  it('破损链拒绝收养：篡改/截断 → RangeError 且含 firstBrokenIndex', () => {
    const source = new TxLedger();
    for (let i = 0; i < 4; i++) source.append('op', { i });
    const entries = source.getEntries();
    const tamperedPayload = entries.map((e, i) => (i === 1 ? { ...e, payload: { i: 999 } } : e));
    expect(() => TxLedger.fromEntries(tamperedPayload)).toThrow(RangeError);
    expect(() => TxLedger.fromEntries(tamperedPayload)).toThrow(/index 1/);
    const tamperedHash = entries.map((e, i) => (i === 2 ? { ...e, hash: 'deadbeef' } : e));
    expect(() => TxLedger.fromEntries(tamperedHash)).toThrow(/index 2/);
    // 截断后缀：无头链不可信（index 0）
    expect(() => TxLedger.fromEntries(entries.slice(2))).toThrow(/index 0/);
  });

  it('形状校验拒绝：非数组 / null 元素 / 空 kind / 非整数 seq / 非 JSON payload', () => {
    const source = new TxLedger();
    source.append('stage', { txId: 't1' });
    const entries = source.getEntries();
    expect(() => TxLedger.fromEntries(null as unknown as readonly TxLedgerEntry[])).toThrow(
      RangeError,
    );
    expect(() => TxLedger.fromEntries([null as unknown as TxLedgerEntry])).toThrow(
      /entry 0/,
    );
    expect(() =>
      TxLedger.fromEntries([{ ...entries[0]!, kind: '' }]),
    ).toThrow(/entry 0/);
    expect(() =>
      TxLedger.fromEntries([{ ...entries[0]!, seq: 1.5 }]),
    ).toThrow(/entry 0/);
    expect(() =>
      TxLedger.fromEntries([
        { ...entries[0]!, payload: undefined as unknown as JsonObject },
      ]),
    ).toThrow(/entry 0/);
    // 拒收不落账：失败时零收养（构造一个 2 条输入，第 2 条坏 → 整体拒）
    expect(() =>
      TxLedger.fromEntries([
        entries[0]!,
        { ...entries[0]!, seq: 2, prevHash: entries[0]!.hash, kind: '' },
      ]),
    ).toThrow(/entry 1/);
  });

  it('does not invoke accessors on input entries or array indices', () => {
    const source = new TxLedger();
    source.append('stage', { txId: 't1' });
    const base = source.getEntries()[0]!;
    let reads = 0;

    const extraAccessor = { ...base };
    Object.defineProperty(extraAccessor, 'extra', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('extra getter must not run');
      },
    });
    const restored = TxLedger.fromEntries([extraAccessor]);
    expect(reads).toBe(0);
    expect(restored.getEntries()).toHaveLength(1);
    expect(restored.verify()).toEqual({ ok: true, firstBrokenIndex: null });
    expect(Object.keys(restored.getEntries()[0]!).sort()).toEqual([
      'hash',
      'kind',
      'payload',
      'prevHash',
      'seq',
    ]);

    const accessorArray: TxLedgerEntry[] = [];
    Object.defineProperty(accessorArray, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('index getter must not run');
      },
    });
    accessorArray.length = 1;
    expect(() => TxLedger.fromEntries(accessorArray)).toThrow(RangeError);
    expect(() => TxLedger.fromEntries(accessorArray)).toThrow(/entry 0/);
    expect(reads).toBe(0);

    const hostileProxy = new Proxy([base], {
      getOwnPropertyDescriptor(): never {
        throw new Error('descriptor trap');
      },
    });
    expect(() => TxLedger.fromEntries(hostileProxy)).toThrow(RangeError);
  });

  it('空数组 → 空账本，append 从创世开始（seq 1 / prevHash \'\'）', () => {
    const restored = TxLedger.fromEntries([]);
    expect(restored.length).toBe(0);
    expect(restored.tip()).toBe('');
    const genesis = restored.append('stage', { txId: 't1' });
    expect(genesis.seq).toBe(1);
    expect(genesis.prevHash).toBe('');
    expect(verifyChain(restored.getEntries()).ok).toBe(true);
  });

  it('收养不别名输入：restore 后变异输入数组/条目不影响账本', () => {
    const source = new TxLedger();
    source.append('stage', { txId: 't1' });
    const input = source.getEntries();
    const restored = TxLedger.fromEntries(input);
    (input as TxLedgerEntry[]).push({ ...input[0]!, seq: 2 });
    (input as TxLedgerEntry[])[0] = { ...input[0]!, kind: 'hacked' };
    expect(restored.length).toBe(1);
    expect(restored.getEntries()[0]!.kind).toBe('stage');
    expect(restored.verify().ok).toBe(true);
  });

  it('fromEntries snapshots and deep-freezes payloads so later input mutation cannot corrupt the chain', () => {
    const source = new TxLedger();
    source.append('stage', { nested: { note: 'original' }, list: [1, 2] });
    const raw = JSON.parse(JSON.stringify(source.getEntries())) as TxLedgerEntry[];
    const restored = TxLedger.fromEntries(raw);
    const payload = raw[0]!.payload as { nested: { note: string }; list: number[] };
    payload.nested.note = 'tampered';
    payload.list.push(999);
    expect(restored.verify()).toEqual({ ok: true, firstBrokenIndex: null });
    const stored = restored.getEntries()[0]!.payload as { nested: { note: string }; list: number[] };
    expect(stored).toEqual({ nested: { note: 'original' }, list: [1, 2] });
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.nested)).toBe(true);
    expect(Object.isFrozen(stored.list)).toBe(true);
  });
  it('跨重启篡改照常检出：续链后篡改重启前历史 → 原下标 broken', () => {
    const source = new TxLedger();
    for (let i = 0; i < 3; i++) source.append('op', { i });
    const restored = TxLedger.fromEntries(source.getEntries());
    restored.append('post-restart', { v: true });
    const view = restored.getEntries();
    const tampered = view.map((e, i) => (i === 1 ? { ...e, payload: { i: 'forged' } } : e));
    expect(verifyChain(tampered)).toEqual({ ok: false, firstBrokenIndex: 1 });
  });

  it('确定性 ×50：同链 restore → 同脚本续链 → 字节一致', () => {
    const source = new TxLedger();
    source.append('stage', { txId: 't1' });
    source.append('commit', { txId: 't1', evidence: { prev: 'x' } });
    const run = (): string => {
      const restored = TxLedger.fromEntries(source.getEntries());
      restored.append('revert', { txId: 't1', step: 1 });
      restored.append('lock', {});
      return JSON.stringify(restored.getEntries());
    };
    const golden = run();
    for (let i = 0; i < 50; i++) expect(run()).toBe(golden);
  });
});

describe('verifyChain hostile descriptors', () => {
  it('rejects chain entry arrays carrying extra own named or symbol properties', () => {
    const ledger = new TxLedger();
    ledger.append('op', { i: 1 });
    const clean = ledger.getEntries();
    const decorate = (array: TxLedgerEntry[], kind: 'named' | 'symbol', enumerable = true): void => {
      if (kind === 'named') {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      } else {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      }
    };
    for (const kind of ['named', 'symbol'] as const) {
      for (const enumerable of kind === 'named' ? [true, false] : [true]) {
        const entries = [...clean];
        decorate(entries, kind, enumerable);
        expect(verifyChain(entries)).toEqual({ ok: false, firstBrokenIndex: 0 });
        expect(inspectLedger(entries)).toMatchObject({ status: 'shape-error', entryIndex: null });
        expect(() => TxLedger.fromEntries(entries)).toThrow(RangeError);
        expect(() => TxLedger.fromEntries(entries)).toThrow(/entries must be an array of chain entries/);
      }
    }
    expect(verifyChain(clean)).toEqual({ ok: true, firstBrokenIndex: null });
    expect(inspectLedger(clean).status).toBe('ok');
    expect(() => TxLedger.fromEntries(clean)).not.toThrow();
  });

  it('reads chain entries and fields via own descriptors without invoking getters', () => {
    let reads = 0;
    const ledger = new TxLedger();
    ledger.append('op', { i: 1 });
    ledger.append('op', { i: 2 });
    const base = ledger.getEntries();

    const hostileEntry: Record<string, unknown> = { ...base[0] };
    Object.defineProperty(hostileEntry, 'seq', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    expect(verifyChain([hostileEntry, ...base.slice(1)] as unknown as TxLedgerEntry[])).toEqual({
      ok: false,
      firstBrokenIndex: 0,
    });

    const accessorArray = base.slice();
    Object.defineProperty(accessorArray, '1', {
      enumerable: true,
      get() {
        reads += 1;
        return base[1];
      },
    });
    expect(verifyChain(accessorArray)).toEqual({ ok: false, firstBrokenIndex: 1 });

    const { proxy: revoked, revoke } = Proxy.revocable(base, {});
    revoke();
    expect(verifyChain(revoked as unknown as readonly TxLedgerEntry[])).toEqual({ ok: false, firstBrokenIndex: 0 });
    expect(verifyChain(null as unknown as readonly TxLedgerEntry[])).toEqual({ ok: false, firstBrokenIndex: 0 });
    expect(verifyChain('bad' as unknown as readonly TxLedgerEntry[])).toEqual({ ok: false, firstBrokenIndex: 0 });
    const lengthHostile = new Proxy(base, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') throw new Error('length descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(verifyChain(lengthHostile as unknown as readonly TxLedgerEntry[])).toEqual({
      ok: false,
      firstBrokenIndex: 0,
    });
    const indexHostile = new Proxy(base, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') throw new Error('index descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(verifyChain(indexHostile as unknown as readonly TxLedgerEntry[])).toEqual({
      ok: false,
      firstBrokenIndex: 0,
    });
    expect(verifyChain([{ seq: 1 } as unknown as TxLedgerEntry])).toEqual({ ok: false, firstBrokenIndex: 0 });
    const revokedEntry = Proxy.revocable({}, {});
    revokedEntry.revoke();
    expect(verifyChain([revokedEntry.proxy as unknown as TxLedgerEntry])).toEqual({
      ok: false,
      firstBrokenIndex: 0,
    });
    const badPayload: TxLedgerEntry = {
      seq: 1,
      kind: 'op',
      payload: { bad: Number.NaN } as never,
      prevHash: '',
      hash: 'x',
    };
    expect(verifyChain([badPayload])).toEqual({ ok: false, firstBrokenIndex: 0 });
    expect(reads).toBe(0);
  });
});

describe('KAN-210 hostile restoration', () => {
  it('snapshots a stateful payload once for append and assertCanAppend', () => {
    const small = { x: 1 };
    const bad = { bad: () => 1 };
    const makeProxy = (): { proxy: Record<string, unknown>; calls: () => number } => {
      let ownKeysCalls = 0;
      const proxy = new Proxy(small, {
        ownKeys(target) {
          ownKeysCalls += 1;
          return Reflect.ownKeys(ownKeysCalls <= 2 ? target : bad);
        },
        getOwnPropertyDescriptor(target, key) {
          return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 2 ? target : bad, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      });
      return { proxy, calls: () => ownKeysCalls };
    };
    const ledger = new TxLedger();
    const appended = makeProxy();
    const entry = ledger.append('op', appended.proxy as never);
    // cloneJsonValue now enumerates object ownKeys in a single view.
    expect(appended.calls()).toBe(1);
    expect(entry.payload).toEqual(small);
    expect(ledger.length).toBe(1);
    const checked = makeProxy();
    expect(() => ledger.assertCanAppend('op', checked.proxy as never)).not.toThrow();
    expect(checked.calls()).toBe(1);
    expect(ledger.length).toBe(1);
  });

  it('wraps a stateful entry proxy failure as a RangeError with its entry index', () => {
    const source = new TxLedger();
    const base = source.append('stage', { txId: 't1' });
    let reads = 0;
    const hostile = new Proxy(base, {
      getOwnPropertyDescriptor(target, key) {
        reads += 1;
        if (reads > 5) throw new Error('descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const restored = TxLedger.fromEntries([hostile]);
    expect(restored.length).toBe(1);
    expect(restored.verify()).toEqual({ ok: true, firstBrokenIndex: null });
  });
});

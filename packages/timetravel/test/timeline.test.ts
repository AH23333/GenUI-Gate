import type { GateResult, VerdictAction } from '@genui/gate';
import { specHash } from '@genui/ir';
import type { IRNode, JsonObject } from '@genui/ir';
import { ProposalSession } from '@genui/session';
import type { CommittedProposal } from '@genui/session';
import { describe, expect, it } from 'vitest';
import {
  buildTimeline,
  diffAt,
  diffBetween,
  stepDiffs,
} from '../src/timeline';

function node(
  id: string,
  type: string,
  props: JsonObject = {},
  slots: Record<string, IRNode[]> = {},
): IRNode {
  return { id, type, props, slots };
}

function mkGate(ir: IRNode, verdict: VerdictAction, trace: GateResult['trace'] = []): GateResult {
  return { ir, verdict, trace };
}

const ZONE = 'surface-a';

// 三棵递进树：T1 两节点 → T2 改一节点 → T3 换根组件 + footer 槽
const T1 = node('t1', 'Column', { v: 1 }, { default: [node('t1a', 'Text', { c: 'x' })] });
const T2 = node('t2', 'Column', { v: 1 }, { default: [node('t2a', 'Text', { c: 'y' })] });
const T3 = node('t3', 'Stack', { v: 3 }, { footer: [node('t3a', 'Text')] });

/** 提交 trees 序列，返回 history（真实 session 全链路，非手搓快照） */
function commitAll(trees: readonly IRNode[]): readonly CommittedProposal[] {
  const session = new ProposalSession();
  for (const tree of trees) {
    session.stage(ZONE, mkGate(tree, 'pass'));
    const result = session.commit(ZONE, { confirmed: true, focusHint: `hint-${tree.id}` });
    expect(result.status).toBe('committed');
  }
  return session.getHistory(ZONE);
}

describe('buildTimeline', () => {
  it('空历史 → 空时间线，tampered false', () => {
    expect(buildTimeline([])).toEqual({ entries: [], tampered: false });
  });

  it('zero diffCounts placeholder is frozen and cannot poison later timelines', () => {
    const poisoned = {
      id: 'p1',
      zone: ZONE,
      seq: 1,
      committedSeq: 2,
      verdict: 'pass',
      irPrime: null,
      irPrimeHash: 'deadbeef',
      trace: [],
      focusHint: null,
    } as unknown as CommittedProposal;
    const first = buildTimeline([poisoned]);
    const counts = first.entries[0]!.diffCounts;
    expect(Object.isFrozen(counts)).toBe(true);
    expect(() => {
      (counts as { added: number }).added = 99;
    }).toThrow(TypeError);
    const second = buildTimeline([poisoned]);
    expect(second.entries[0]!.diffCounts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 0 });
  });

  it('poisoned snapshots with throwing getters do not crash buildTimeline', () => {
    const throwing = new Proxy(
      {},
      {
        get(): never {
          throw new Error('poisoned getter');
        },
      },
    ) as unknown as CommittedProposal;
    const timeline = buildTimeline([throwing]);
    expect(timeline.tampered).toBe(true);
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.entries[0]).toMatchObject({
      proposalId: '',
      zone: '',
      seq: 0,
      committedSeq: 0,
      verdict: 'block',
      irPrimeHash: '',
      integrity: 'tampered',
      flaggedTrace: 0,
      shadowTrace: 0,
      focusHint: null,
    });

    const hostileTraceEntry = new Proxy(
      {},
      {
        get(): never {
          throw new Error('poisoned trace entry');
        },
      },
    );
    const traced = buildTimeline([
      {
        id: 'p2',
        zone: ZONE,
        seq: 1,
        committedSeq: 2,
        verdict: 'pass',
        irPrime: T1,
        irPrimeHash: specHash(T1),
        trace: [hostileTraceEntry],
        focusHint: null,
      } as unknown as CommittedProposal,
    ]);
    expect(traced.tampered).toBe(false);
    expect(traced.entries[0]!.flaggedTrace).toBe(0);
    expect(traced.entries[0]!.shadowTrace).toBe(0);

    let reads = 0;
    const accessorTrace: unknown[] = [{ action: 'block' }];
    Object.defineProperty(accessorTrace, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('trace index getter must not run');
      },
    });
    Object.defineProperty(accessorTrace, Symbol.iterator, {
      get() {
        reads += 1;
        throw new Error('trace iterator getter must not run');
      },
    });
    const withAccessorTrace = buildTimeline([
      {
        id: 'p3',
        zone: ZONE,
        seq: 1,
        committedSeq: 2,
        verdict: 'pass',
        irPrime: T1,
        irPrimeHash: specHash(T1),
        trace: accessorTrace,
        focusHint: null,
      } as unknown as CommittedProposal,
    ]);
    expect(withAccessorTrace).toMatchObject({ tampered: false });
    expect(withAccessorTrace.entries[0]).toMatchObject({ flaggedTrace: 0, shadowTrace: 0 });
    expect(reads).toBe(0);

    const hostileTraceProxy = new Proxy([{ action: 'block' }], {
      getOwnPropertyDescriptor(): never {
        throw new Error('trace descriptor trap');
      },
    });
    expect(() =>
      buildTimeline([
        {
          id: 'p4',
          zone: ZONE,
          seq: 1,
          committedSeq: 2,
          verdict: 'pass',
          irPrime: T1,
          irPrimeHash: specHash(T1),
          trace: hostileTraceProxy as unknown as GateResult['trace'],
          focusHint: null,
        } as unknown as CommittedProposal,
      ]),
    ).not.toThrow();

    let entryReads = 0;
    const accessorEntry: Record<string, unknown> = {};
    Object.defineProperty(accessorEntry, 'action', {
      enumerable: true,
      get() {
        entryReads += 1;
        return 'block';
      },
    });
    Object.defineProperty(accessorEntry, 'shadowAction', {
      enumerable: true,
      get() {
        entryReads += 1;
        return 'block';
      },
    });
    const tracedAccessor = buildTimeline([
      {
        id: 'p5',
        zone: ZONE,
        seq: 1,
        committedSeq: 2,
        verdict: 'pass',
        irPrime: T1,
        irPrimeHash: specHash(T1),
        trace: [accessorEntry] as unknown as GateResult['trace'],
        focusHint: null,
      } as unknown as CommittedProposal,
    ]);
    expect(tracedAccessor.entries[0]).toMatchObject({ flaggedTrace: 0, shadowTrace: 0 });
    expect(entryReads).toBe(0);
  });

  it('ignores trace arrays carrying extra own named or symbol properties', () => {
    const named = [{ action: 'block', shadowAction: 'block' }] as unknown as Record<PropertyKey, unknown>;
    Object.defineProperty(named, 'extra', { value: true, enumerable: false });
    const symbolic = [{ action: 'block', shadowAction: 'block' }] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    for (const trace of [named, symbolic]) {
      const timeline = buildTimeline([
        {
          id: 'p-extra',
          zone: ZONE,
          seq: 1,
          committedSeq: 2,
          verdict: 'pass',
          irPrime: T1,
          irPrimeHash: specHash(T1),
          trace: trace as unknown as GateResult['trace'],
          focusHint: null,
        } as unknown as CommittedProposal,
      ]);
      expect(timeline.tampered).toBe(false);
      expect(timeline.entries[0]).toMatchObject({ flaggedTrace: 0, shadowTrace: 0 });
    }
  });

  it('reads history arrays via descriptors without invoking index or length getters', () => {
    let indexReads = 0;
    const valid = commitAll([T1]);
    const accessor = [valid[0]!] as CommittedProposal[];
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get() {
        indexReads += 1;
        throw new Error('history index getter must not run');
      },
    });
    const accessorTimeline = buildTimeline(accessor);
    expect(indexReads).toBe(0);
    expect(accessorTimeline.tampered).toBe(true);
    expect(accessorTimeline.entries).toHaveLength(1);
    expect(accessorTimeline.entries[0]).toMatchObject({
      proposalId: '',
      verdict: 'block',
      integrity: 'tampered',
    });

    let lengthReads = 0;
    const proxy = new Proxy(valid as CommittedProposal[], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          lengthReads += 1;
          throw new Error('history length getter must not run');
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const proxyTimeline = buildTimeline(proxy);
    expect(lengthReads).toBe(0);
    expect(proxyTimeline.tampered).toBe(false);
    expect(proxyTimeline.entries).toHaveLength(1);
    expect(proxyTimeline.entries[0]!.proposalId).toBe('p1');
  });

  it('fails closed when history array carries extra own properties', () => {
    const named = commitAll([T1]);
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    expect(buildTimeline(named)).toEqual({ entries: [], tampered: true });
    expect(() => diffAt(named, 0)).toThrow(RangeError);
    expect(() => stepDiffs(named, 0, 0)).toThrow(RangeError);

    const symbolic = commitAll([T1]) as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    expect(buildTimeline(symbolic as unknown as CommittedProposal[])).toEqual({ entries: [], tampered: true });
    expect(() => diffBetween(symbolic as unknown as CommittedProposal[], 0, 0)).toThrow(RangeError);

    const clean = commitAll([T1]);
    expect(buildTimeline(clean).entries).toHaveLength(1);
    expect(diffAt(clean, 0).added.length).toBeGreaterThan(0);
  });

  it('rejects sparse history lengths instead of materializing placeholder entries', () => {
    const sparse = new Array(100_000) as unknown as CommittedProposal[];
    expect(buildTimeline(sparse)).toEqual({ entries: [], tampered: true });
    expect(() => diffAt(sparse, 0)).toThrow(RangeError);
  });

  it('counts sparse huge trace arrays via own index keys without scanning length', () => {
    const entries: unknown[] = new Array(1_000_000);
    entries[999_999] = { action: 'block' };
    let indexReads = 0;
    const trace = new Proxy(entries, {
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop)) indexReads += 1;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const timeline = buildTimeline([
      {
        id: 'p-sparse-trace',
        zone: ZONE,
        seq: 1,
        committedSeq: 2,
        verdict: 'pass',
        irPrime: T1,
        irPrimeHash: specHash(T1),
        trace: trace as unknown as GateResult['trace'],
        focusHint: null,
      } as unknown as CommittedProposal,
    ]);
    expect(timeline.tampered).toBe(false);
    expect(timeline.entries[0]!.flaggedTrace).toBe(1);
    expect(indexReads).toBe(1);
  });

  it('diff helpers read history arrays via descriptors without invoking index or length getters', () => {
    const history = commitAll([T1, T2]);
    let indexReads = 0;
    const accessor = [history[0]!] as CommittedProposal[];
    Object.defineProperty(accessor, '1', {
      enumerable: true,
      get() {
        indexReads += 1;
        return history[1]!;
      },
    });
    expect(() => diffAt(accessor, 1)).toThrow(RangeError);
    expect(() => diffBetween(accessor, 0, 1)).toThrow(RangeError);
    expect(() => stepDiffs(accessor, 0, 1)).toThrow(RangeError);
    expect(indexReads).toBe(0);

    let lengthReads = 0;
    const proxy = new Proxy(history as CommittedProposal[], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          lengthReads += 1;
          throw new Error('history length getter must not run');
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(diffAt(proxy, 0).added.length).toBeGreaterThan(0);
    expect(diffBetween(proxy, 0, 1).changed.length).toBeGreaterThan(0);
    expect(stepDiffs(proxy, 0, 1)).toHaveLength(1);
    expect(lengthReads).toBe(0);

    const revoked = Proxy.revocable(history, {});
    revoked.revoke();
    expect(() => diffAt(revoked.proxy, 0)).toThrow(RangeError);
  });

  it('三提交黄金：字段精确 + 首条整树 added', () => {
    const history = commitAll([T1, T2, T3]);
    const timeline = buildTimeline(history);
    expect(timeline.tampered).toBe(false);
    expect(timeline.entries.length).toBe(3);

    const first = timeline.entries[0]!;
    expect(first.index).toBe(0);
    expect(first.proposalId).toBe('p1');
    expect(first.zone).toBe(ZONE);
    expect(first.seq).toBe(1);
    // commit 也消费一个 seq（committedSeq），下一提案 seq=3——既有语义
    expect(first.committedSeq).toBe(2);
    expect(first.verdict).toBe('pass');
    expect(first.irPrimeHash).toBe(specHash(T1));
    expect(first.integrity).toBe('verified');
    // T1 两节点 vs 空：全 added
    expect(first.diffCounts).toEqual({ added: 2, removed: 0, changed: 0, unchanged: 0 });
    expect(first.focusHint).toBe('hint-t1');

    const second = timeline.entries[1]!;
    expect(second.proposalId).toBe('p3');
    expect(second.committedSeq).toBe(4);
    expect(second.irPrimeHash).toBe(specHash(T2));
    // T1→T2：根 unchanged，子节点同路径 changed
    expect(second.diffCounts).toEqual({ added: 0, removed: 0, changed: 1, unchanged: 1 });

    const third = timeline.entries[2]!;
    expect(third.irPrimeHash).toBe(specHash(T3));
    // T2→T3：根路径 changed（Column→Stack），旧 default 子 removed，新 footer 子 added
    expect(third.diffCounts).toEqual({ added: 1, removed: 1, changed: 1, unchanged: 0 });
  });

  it('防投毒：irPrime 与 irPrimeHash 失配 → 该条 tampered，其余照常入线', () => {
    const history = commitAll([T1, T2, T3]);
    const badTree = node('evil', 'Column', { v: 999 }, { extra: [node('e1', 'Text')] });
    const tamperedSnap: CommittedProposal = { ...history[1]!, irPrime: badTree };
    const timeline = buildTimeline([history[0]!, tamperedSnap, history[2]!]);
    expect(timeline.tampered).toBe(true);
    expect(timeline.entries[0]!.integrity).toBe('verified');
    expect(timeline.entries[1]!.integrity).toBe('tampered');
    // tampered 条目的 diff 仍现算（调试器展示「被改成什么样」）
    expect(timeline.entries[1]!.diffCounts.added).toBeGreaterThan(0);
    expect(timeline.entries[2]!.integrity).toBe('verified');
  });

  it('防投毒：irPrime 非 JSON 或非 IR 形状时仍入线标 tampered 而不抛', () => {
    const history = commitAll([T1, T2]);
    const nonJson = {
      ...history[0]!,
      irPrime: { id: 'x', type: 'Column', props: { bad: Number.NaN }, slots: {} } as IRNode,
    };
    const nonIr = { ...history[1]!, irPrime: null as unknown as IRNode };
    const timeline = buildTimeline([nonJson, nonIr]);
    expect(timeline.tampered).toBe(true);
    expect(timeline.entries.map((entry) => entry.integrity)).toEqual(['tampered', 'tampered']);
    const zeros = { added: 0, removed: 0, changed: 0, unchanged: 0 };
    expect(timeline.entries[0]!.diffCounts).toEqual(zeros);
    expect(timeline.entries[1]!.diffCounts).toEqual(zeros);
  });

  it('防投毒：hash 自洽的非 IRNode 形状（primitive/array/object）仍标 tampered', () => {
    const base = commitAll([T1])[0]!;
    const zeros = { added: 0, removed: 0, changed: 0, unchanged: 0 };
    const forgedTrees: unknown[] = [
      'not-an-ir-node',
      null,
      [],
      { id: 'only-id' },
      { id: 'x', type: 'Column', props: 'not-object', slots: {} },
      { id: 'x', type: 'Column', props: {}, slots: { default: 'not-array' } },
      { id: 'x', type: 'Column', props: {}, slots: { default: [{ id: 'child', type: 1, props: {}, slots: {} }] } },
      { id: '   ', type: 'Column', props: {}, slots: {} },
      { id: '\u00a0', type: 'Column', props: {}, slots: {} },
      { id: 'x', type: '   ', props: {}, slots: {} },
      { id: 'x', type: '\t\n', props: {}, slots: {} },
      { id: 'x', type: '\u2003', props: {}, slots: {} },
      { id: 'x', type: 'Column', props: {}, slots: { default: [{ id: '\u2003', type: 'Text', props: {}, slots: {} }] } },
    ];
    for (const forged of forgedTrees) {
      const snapshot = {
        ...base,
        irPrime: forged as IRNode,
        irPrimeHash: specHash(forged as unknown as IRNode),
      } as CommittedProposal;
      const timeline = buildTimeline([snapshot]);
      expect(timeline.tampered).toBe(true);
      expect(timeline.entries[0]!.integrity).toBe('tampered');
      expect(timeline.entries[0]!.diffCounts).toEqual(zeros);
    }
    const controlIdTree = { id: '\r', type: 'Column', props: {}, slots: {} };
    const controlIdSnapshot = { ...base, irPrime: controlIdTree, irPrimeHash: specHash(controlIdTree) } as CommittedProposal;
    const controlIdTimeline = buildTimeline([controlIdSnapshot]);
    expect(controlIdTimeline.tampered).toBe(false);
    expect(controlIdTimeline.entries[0]!.integrity).toBe('verified');
    expect(controlIdTimeline.entries[0]!.diffCounts).toEqual({
      added: 1,
      removed: 0,
      changed: 0,
      unchanged: 0,
    });
    expect(diffAt([controlIdSnapshot], 0).added).toEqual(['<root>']);
  });

  it('防投毒：null 快照、非数组 trace 与非对象 trace 条目也不抛', () => {
    const history = commitAll([T1, T2]);
    const badTrace = { ...history[1]!, trace: null as unknown as GateResult['trace'] };
    const badEntries = {
      ...history[1]!,
      trace: [null, 'x', { action: 'block', shadowAction: 'block' }] as unknown as GateResult['trace'],
    };
    const timeline = buildTimeline([
      null as unknown as CommittedProposal,
      badTrace,
      badEntries,
    ]);
    expect(timeline.entries).toHaveLength(3);
    expect(timeline.entries[0]!.integrity).toBe('tampered');
    expect(timeline.entries[0]!.diffCounts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 0 });
    expect(timeline.entries[1]!.flaggedTrace).toBe(0);
    expect(timeline.entries[2]!.flaggedTrace).toBe(1);
    expect(timeline.entries[2]!.shadowTrace).toBe(1);
    expect(() => JSON.stringify(timeline)).not.toThrow();
  });

  it('防投毒：环状 irPrime 不会让 buildTimeline 挂死，按 tampered + 零计数入线', () => {
    const history = commitAll([T1, T2]);
    const cyclic = node('a', 'Column');
    cyclic.slots = { default: [cyclic] };
    const poisoned: CommittedProposal = { ...history[1]!, irPrime: cyclic };
    const timeline = buildTimeline([history[0]!, poisoned]);
    expect(timeline.tampered).toBe(true);
    expect(timeline.entries.map((entry) => entry.integrity)).toEqual(['verified', 'tampered']);
    expect(timeline.entries[1]!.diffCounts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 0 });
  });

  it('flaggedTrace / shadowTrace 计数口径', () => {
    const session = new ProposalSession();
    const trace: GateResult['trace'] = [
      { ruleId: 'r-hit', severity: 'error', action: 'transform', nodePath: '<root>', message: 'hit' },
      { ruleId: 'r-shadow', severity: 'error', action: 'pass', nodePath: '<root>', message: 'shadow', shadowAction: 'block' },
      { ruleId: 'arbitration.user', severity: 'info', action: 'pass', nodePath: '<root>', message: 'arb' },
    ];
    session.stage(ZONE, mkGate(T1, 'transform', trace));
    session.commit(ZONE, { confirmed: true });
    const timeline = buildTimeline(session.getHistory(ZONE));
    expect(timeline.entries[0]!.flaggedTrace).toBe(1);
    expect(timeline.entries[0]!.shadowTrace).toBe(1);
  });

  it('输出 JSON 可序列化（MCP 工具就绪）+ 确定性 ×100', () => {
    const run = (): string => JSON.stringify(buildTimeline(commitAll([T1, T2, T3])));
    const golden = run();
    for (let i = 0; i < 100; i++) {
      expect(run()).toBe(golden);
    }
    expect(JSON.parse(golden).entries.length).toBe(3);
  });
});

describe('diffAt', () => {
  it('首条 = 整树 vs 空（全 added 路径）', () => {
    const history = commitAll([T1]);
    const diff = diffAt(history, 0);
    expect(diff.added).toEqual(['<root>', '<root>/slots.default[0]']);
    expect(diff.unchangedCount).toBe(0);
  });

  it('中间条 fresh 重 diff（revert 后基线过期的宿主侧重算，KAN-025 ⑥）', () => {
    const history = commitAll([T1, T2, T3]);
    const diff = diffAt(history, 1);
    expect(diff.changed).toEqual(['<root>/slots.default[0]']);
    expect(diff.unchangedCount).toBe(1);
  });

  it('越界 / 非整数下标 → RangeError fail-loud', () => {
    const history = commitAll([T1, T2]);
    expect(() => diffAt(history, -1)).toThrow(RangeError);
    expect(() => diffAt(history, 2)).toThrow(RangeError);
    expect(() => diffAt(history, 0.5)).toThrow(RangeError);
    expect(() => diffAt([], 0)).toThrow(RangeError);
  });
});

describe('diffBetween', () => {
  it('正向跨点：T1 → T3 与逐步 diff 的复合一致', () => {
    const history = commitAll([T1, T2, T3]);
    const direct = diffBetween(history, 0, 2);
    // T1 根 Column → T3 根 Stack：根 changed，default 子 removed，footer 子 added
    expect(direct.changed).toEqual(['<root>']);
    expect(direct.removed).toEqual(['<root>/slots.default[0]']);
    expect(direct.added).toEqual(['<root>/slots.footer[0]']);
  });

  it('方向性：反向 = 正向的 added/removed 对调', () => {
    const history = commitAll([T1, T2, T3]);
    const forward = diffBetween(history, 1, 2);
    const backward = diffBetween(history, 2, 1);
    expect(backward.added).toEqual(forward.removed);
    expect(backward.removed).toEqual(forward.added);
    expect(backward.changed).toEqual(forward.changed);
  });

  it('from === to → 全 unchanged', () => {
    const history = commitAll([T1, T2]);
    const diff = diffBetween(history, 1, 1);
    expect(diff).toEqual({ added: [], removed: [], changed: [], unchangedCount: 2 });
  });

  it('越界 → RangeError', () => {
    const history = commitAll([T1]);
    expect(() => diffBetween(history, 0, 1)).toThrow(RangeError);
    expect(() => diffBetween(history, 1, 0)).toThrow(RangeError);
  });
});

describe('stepDiffs', () => {
  it('正向逐步：N 步 = N 个 diff，相邻步与 diffAt 一致', () => {
    const history = commitAll([T1, T2, T3]);
    const steps = stepDiffs(history, 0, 2);
    expect(steps.length).toBe(2);
    expect(steps[0]).toEqual(diffAt(history, 1));
    expect(steps[1]).toEqual(diffAt(history, 2));
  });

  it('反向逐步：撤销方向，steps[i] 指向被撤销前状态', () => {
    const history = commitAll([T1, T2, T3]);
    const steps = stepDiffs(history, 2, 0);
    expect(steps.length).toBe(2);
    // 撤销 T3：从 T3 回到 T2
    expect(steps[0]).toEqual(diffBetween(history, 2, 1));
    expect(steps[1]).toEqual(diffBetween(history, 1, 0));
  });

  it('from === to → 空数组；单步边界', () => {
    const history = commitAll([T1, T2]);
    expect(stepDiffs(history, 1, 1)).toEqual([]);
    expect(stepDiffs(history, 0, 1).length).toBe(1);
    expect(stepDiffs(history, 1, 0).length).toBe(1);
  });

  it('越界 → RangeError', () => {
    const history = commitAll([T1]);
    expect(() => stepDiffs(history, -1, 0)).toThrow(RangeError);
    expect(() => stepDiffs(history, 0, -1)).toThrow(RangeError);
    expect(() => stepDiffs([], 0, 0)).toThrow(RangeError);
  });
});

describe('snapshot field descriptors', () => {
  it('reads snapshot display and integrity fields via own descriptors without invoking getters', () => {
    let reads = 0;
    const valid = commitAll([T1])[0]!;
    const hostile: Record<string, unknown> = { ...valid };
    for (const key of ['irPrime', 'irPrimeHash', 'id', 'zone', 'seq', 'committedSeq', 'verdict', 'trace', 'focusHint']) {
      Object.defineProperty(hostile, key, {
        enumerable: true,
        get() {
          reads += 1;
          throw new Error(`snapshot ${key} getter must not run`);
        },
      });
    }
    const timeline = buildTimeline([hostile as unknown as CommittedProposal]);
    expect(timeline.tampered).toBe(true);
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.entries[0]).toMatchObject({
      proposalId: '',
      zone: '',
      seq: 0,
      committedSeq: 0,
      verdict: 'block',
      irPrimeHash: '',
      integrity: 'tampered',
      flaggedTrace: 0,
      shadowTrace: 0,
      focusHint: null,
    });
    expect(reads).toBe(0);

    const { proxy: revokedSnap, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedTimeline = buildTimeline([revokedSnap as unknown as CommittedProposal]);
    expect(revokedTimeline.tampered).toBe(true);
    expect(revokedTimeline.entries[0]!.integrity).toBe('tampered');

    const descriptorHostile = new Proxy({}, {
      getOwnPropertyDescriptor(): never {
        throw new Error('descriptor trap');
      },
    });
    expect(() => diffAt('not-array' as unknown as readonly CommittedProposal[], 0)).toThrow(RangeError);
    const lengthHostile = new Proxy([valid], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') throw new Error('length descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    }) as unknown as readonly CommittedProposal[];
    expect(() => diffAt(lengthHostile, 0)).toThrow(RangeError);
    const indexHostile = new Proxy([valid], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') throw new Error('index descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    }) as unknown as readonly CommittedProposal[];
    expect(buildTimeline(indexHostile).tampered).toBe(true);
    expect(() => diffAt([descriptorHostile as unknown as CommittedProposal], 0)).toThrow(RangeError);
    expect(() => diffAt([{} as unknown as CommittedProposal], 0)).toThrow(RangeError);
    expect(() => diffAt([{ irPrime: null } as unknown as CommittedProposal], 0)).toThrow(RangeError);

    const traceIndexThrows = new Proxy([{ action: 'block' }], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') throw new Error('trace index descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const tracedThrow = buildTimeline([
      { ...valid, trace: traceIndexThrows as never } as unknown as CommittedProposal,
    ]);
    expect(tracedThrow.entries[0]!.flaggedTrace).toBe(0);
  });

  it('reads each snapshot field once and diffs the same canonical tree it verifies', () => {
    const verifiedTree = node('t1', 'Column', { v: 1 });
    const swappedTree = node('evil', 'Column', {}, { default: [node('evil-child', 'Text')] });
    const realHash = specHash(verifiedTree);
    const forgedHash = 'f'.repeat(64);
    let irPrimeReads = 0;
    let hashReads = 0;
    const snapshot = new Proxy({} as Record<string, unknown>, {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'irPrime') {
          irPrimeReads += 1;
          return {
            value: irPrimeReads === 1 ? verifiedTree : swappedTree,
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        if (key === 'irPrimeHash') {
          hashReads += 1;
          return {
            value: hashReads === 1 ? realHash : forgedHash,
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        if (key === 'id') return { value: 'p1', writable: true, enumerable: true, configurable: true };
        if (key === 'zone') return { value: ZONE, writable: true, enumerable: true, configurable: true };
        if (key === 'seq') return { value: 1, writable: true, enumerable: true, configurable: true };
        if (key === 'committedSeq') return { value: 2, writable: true, enumerable: true, configurable: true };
        if (key === 'verdict') return { value: 'pass', writable: true, enumerable: true, configurable: true };
        if (key === 'trace') return { value: [], writable: true, enumerable: true, configurable: true };
        if (key === 'focusHint') return { value: null, writable: true, enumerable: true, configurable: true };
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const timeline = buildTimeline([snapshot as unknown as CommittedProposal]);
    expect(irPrimeReads).toBe(1);
    expect(hashReads).toBe(1);
    expect(timeline.tampered).toBe(false);
    expect(timeline.entries[0]).toMatchObject({
      integrity: 'verified',
      irPrimeHash: realHash,
      diffCounts: { added: 1, removed: 0, changed: 0, unchanged: 0 },
    });
  });

  it('falls back to 0 for fractional, negative, or unsafe seq display fields', () => {
    const valid = commitAll([T1])[0]!;
    for (const bad of [1.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
      const timeline = buildTimeline([{ ...valid, seq: bad, committedSeq: bad }]);
      expect(timeline.entries[0]).toMatchObject({ seq: 0, committedSeq: 0 });
    }
  });
});

describe('diff helpers stateful snapshots', () => {
  it('reads each snapshot irPrime once across same-index endpoints and adjacent steps', () => {
    const treeA = node('a', 'Column', { v: 1 });
    const treeB = node('b', 'Stack', { v: 2 }, { default: [node('b-child', 'Text')] });
    let reads = 0;
    const snapshot = new Proxy({} as Record<string, unknown>, {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'irPrime') {
          reads += 1;
          return {
            value: reads === 1 ? treeA : treeB,
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const between = diffBetween([snapshot as unknown as CommittedProposal], 0, 0);
    expect(reads).toBe(1);
    expect(between).toEqual({ added: [], removed: [], changed: [], unchangedCount: 1 });

    reads = 0;
    const history = [
      { irPrime: treeA, irPrimeHash: 'x' },
      snapshot,
      { irPrime: treeA, irPrimeHash: 'x' },
    ] as unknown as readonly CommittedProposal[];
    const steps = stepDiffs(history, 0, 2);
    expect(reads).toBe(1);
    expect(steps).toEqual([
      { added: [], removed: [], changed: [], unchangedCount: 1 },
      { added: [], removed: [], changed: [], unchangedCount: 1 },
    ]);
  });

  it('detaches stateful nested irPrime trees once so same-index diff is identity (KAN-509)', () => {
    let typeReads = 0;
    const data = (value: unknown): PropertyDescriptor => ({
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const statefulTree = new Proxy({} as Record<string, unknown>, {
      ownKeys: () => ['id', 'type', 'props', 'slots'],
      getOwnPropertyDescriptor(_target, key) {
        if (key === 'id') return data('a');
        if (key === 'type') {
          typeReads += 1;
          return data(typeReads % 2 === 1 ? 'Column' : 'Stack');
        }
        if (key === 'props') return data({});
        if (key === 'slots') return data({});
        return undefined;
      },
    });
    const history = [{ irPrime: statefulTree }] as unknown as readonly CommittedProposal[];
    expect(diffBetween(history, 0, 0)).toEqual({ added: [], removed: [], changed: [], unchangedCount: 1 });
    expect(typeReads).toBe(1);
    expect(diffAt(history, 0).added).toEqual(['<root>']);
    expect(typeReads).toBe(2);
  });

  it('covers hidden non-enumerable irPrime fields instead of reporting them verified', () => {
    const valid = commitAll([T1])[0]!;
    const hiddenRoot = node('t1', 'Column', { v: 1 }, { default: [node('t1a', 'Text', { c: 'x' })] });
    Object.defineProperty(hiddenRoot, 'hidden', { value: 'secret', enumerable: false });
    const rootTimeline = buildTimeline([
      { ...valid, irPrime: hiddenRoot, irPrimeHash: specHash(T1) } as unknown as CommittedProposal,
    ]);
    expect(rootTimeline.tampered).toBe(true);
    expect(rootTimeline.entries[0]!.integrity).toBe('tampered');

    const hiddenProps = node('t1', 'Column', { v: 1 }, { default: [node('t1a', 'Text', { c: 'x' })] });
    Object.defineProperty(hiddenProps.props, 'secret', { value: 'hidden', enumerable: false });
    const propsTimeline = buildTimeline([
      { ...valid, irPrime: hiddenProps, irPrimeHash: specHash(T1) } as unknown as CommittedProposal,
    ]);
    expect(propsTimeline.tampered).toBe(true);
    expect(propsTimeline.entries[0]!.integrity).toBe('tampered');

    const visible = node('t1', 'Column', { v: 1 });
    const diffHidden = node('t1', 'Column', { v: 1 });
    Object.defineProperty(diffHidden.props, 'secret', { value: 'hidden', enumerable: false });
    const diffHistory = [
      { ...valid, irPrime: visible },
      { ...valid, irPrime: diffHidden },
    ] as unknown as readonly CommittedProposal[];
    const diff = diffAt(diffHistory, 1);
    expect(diff.changed).toContain('<root>');
  });

  it('rejects irPrime accessors in diff helpers without running getters', () => {
    let reads = 0;
    const accessorTree = node('t1', 'Column', { v: 1 });
    Object.defineProperty(accessorTree.props, 'v', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    const history = [{ irPrime: accessorTree }] as unknown as readonly CommittedProposal[];
    expect(() => diffAt(history, 0)).toThrow(RangeError);
    expect(() => diffBetween(history, 0, 0)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects non-IR tree shapes in diff helpers', () => {
    const malformed = [
      { type: 'Text', props: {}, slots: {} },
      { id: 'r', type: '   ', props: {}, slots: {} },
      { id: 'r', type: 'Column', props: {}, slots: { content: [{ id: 'c', props: {}, slots: {} }] } },
    ];
    for (const irPrime of malformed) {
      const history = [{ irPrime }] as unknown as readonly CommittedProposal[];
      expect(() => diffAt(history, 0)).toThrow(RangeError);
      expect(() => diffBetween(history, 0, 0)).toThrow(RangeError);
    }
    const history = [
      { irPrime: node('t1', 'Column', { v: 1 }) },
      { irPrime: malformed[0] },
    ] as unknown as readonly CommittedProposal[];
    expect(() => stepDiffs(history, 0, 1)).toThrow(RangeError);
  });
});

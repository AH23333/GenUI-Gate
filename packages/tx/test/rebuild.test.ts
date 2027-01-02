import type { JsonValue } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { TxLedger } from '../src/ledger';
import { TxSession } from '../src/tx-session';
import type { ActionResolver, RebuildReport, TxAction } from '../src/types';

/** 切片 6b：会话重建（KAN-046）——重放账本恢复已提交栈 / 锁态 / txId 计数 */

interface SourceSpec {
  readonly evidence?: JsonValue;
  readonly applyThrows?: Error;
  readonly rollbackThrows?: Error;
  readonly requiresConfirmation?: boolean;
}

/** 崩溃前会话的动作（副作用模拟：apply 产证据、rollback 可注入失败） */
function sourceAction(kind: string, spec: SourceSpec = {}): TxAction {
  return {
    kind,
    describe: { op: kind },
    requiresConfirmation: spec.requiresConfirmation,
    apply: async () => {
      if (spec.applyThrows !== undefined) throw spec.applyThrows;
      return spec.evidence ?? { from: kind };
    },
    rollback: async () => {
      if (spec.rollbackThrows !== undefined) throw spec.rollbackThrows;
    },
  };
}

interface LiveLog {
  readonly order: string[];
  readonly evidence: JsonValue[];
}

/** resolver 重建出的活实现：记录回滚序与证据 */
function liveAction(kind: string, log?: LiveLog): TxAction {
  return {
    kind,
    describe: { op: kind },
    apply: async () => ({ from: kind }),
    rollback: async (evidence: JsonValue) => {
      log?.order.push(`rollback:${kind}`);
      log?.evidence.push(evidence);
    },
  };
}

function resolverFrom(log?: LiveLog, failKinds: readonly string[] = []): ActionResolver {
  return (kind: string) => {
    if (failKinds.includes(kind)) throw new Error(`no live implementation for ${kind}`);
    return liveAction(kind, log);
  };
}

function emptyReport(): RebuildReport {
  return {
    liveUnits: 0,
    resolvedUnits: 0,
    unresolved: [],
    pendingStage: [],
    orphaned: [],
    locked: false,
    nextTxId: 't1',
    replayedEntries: 0,
  };
}

describe('TxSession.rebuild（切片 6b：会话重建）', () => {
  it('isolates resolver mutations while preserving the original callback receiver', async () => {
    const source = new TxSession();
    source.stage(sourceAction('a'));
    await source.commit();
    let calls = 0;
    const candidate = {
      ...liveAction('a'),
      async rollback(this: TxAction, evidence: JsonValue) {
        expect(this).toBe(candidate);
        expect(evidence).toEqual({ from: 'a' });
        calls += 1;
      },
    };
    const rebuilt = TxSession.rebuild(source.getLedger(), () => candidate);
    candidate.kind = 'mutated';
    candidate.rollback = async () => { throw new Error('replacement must not execute'); };
    expect((await rebuilt.session.rollback()).status).toBe('rolled-back');
    expect(calls).toBe(1);
    expect(TxSession.rebuild(source.getLedger(), resolverFrom()).report.liveUnits).toBe(0);
  });

  it('accepts resolver actions with inherited data methods from class instances', async () => {
    const source = new TxSession();
    source.stage(sourceAction('a'));
    await source.commit();
    class ClassAction implements TxAction {
      kind = 'a';
      describe = { from: 'a' };
      rollbackCalls = 0;
      async apply() { return { from: 'a' }; }
      async rollback(evidence: JsonValue) {
        expect(this).toBe(candidate);
        expect(evidence).toEqual({ from: 'a' });
        this.rollbackCalls += 1;
      }
    }
    const candidate = new ClassAction();
    const rebuilt = TxSession.rebuild(source.getLedger(), () => candidate);
    Object.defineProperty(candidate, 'rollback', {
      value: async () => { throw new Error('replacement must not execute'); },
      configurable: true,
    });
    expect(rebuilt.report.liveUnits).toBe(1);
    expect((await rebuilt.session.rollback()).status).toBe('rolled-back');
    expect(candidate.rollbackCalls).toBe(1);
  });

  it('rejects own and inherited resolver accessors without invoking them', async () => {
    const source = new TxSession();
    source.stage(sourceAction('a'));
    await source.commit();
    let getterCalls = 0;
    for (const key of ['apply', 'rollback', 'kind']) {
      for (const inherited of [false, true]) {
        const fields = liveAction('a');
        Object.defineProperty(fields, key, {
          get() { getterCalls += 1; throw new Error('getter must not run'); },
        });
        const candidate: TxAction = inherited ? Object.create(fields) : fields;
        const rebuilt = TxSession.rebuild(source.getLedger(), () => candidate);
        expect(rebuilt.report.unresolved[0]?.unresolved[0]?.reason).toBe('resolver action.' + key + ' must be a data property');
        expect((await rebuilt.session.rollback()).status).toBe('rollback-failed');
      }
    }
    expect(getterCalls).toBe(0);
  });

  it('bounds resolver prototype traversal and reports unreadable fields', async () => {
    const source = new TxSession();
    source.stage(sourceAction('a'));
    await source.commit();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const unreadableDescriptor = new Proxy({}, {
      getOwnPropertyDescriptor() { throw new Error('descriptor unavailable'); },
    });
    const unreadablePrototype = new Proxy({}, {
      getPrototypeOf() { throw new Error('prototype unavailable'); },
    });
    let visits = 0;
    const cyclic: object = new Proxy({}, {
      getPrototypeOf() { visits += 1; return cyclic; },
    });
    for (const candidate of [revoked.proxy, unreadableDescriptor, unreadablePrototype, cyclic]) {
      const rebuilt = TxSession.rebuild(source.getLedger(), () => candidate as TxAction);
      expect(rebuilt.report.unresolved[0]?.unresolved[0]?.reason).toBe(
        candidate === cyclic ? 'resolver action.apply prototype chain is too deep' : 'resolver apply is not readable',
      );
      expect((await rebuilt.session.rollback()).status).toBe('rollback-failed');
    }
    expect(visits).toBeLessThanOrEqual(64);
  });

  it('reports hostile thrown resolver values as unresolved without invoking coercion', async () => {
    const source = new TxSession();
    source.stage(sourceAction('a'));
    await source.commit();
    const rebuilt = TxSession.rebuild(source.getLedger(), () => {
      throw { toString() { throw new Error('coercion must not run'); } };
    });
    expect(rebuilt.report.unresolved[0]?.unresolved[0]?.reason).toBe('<object>');
    expect((await rebuilt.session.rollback()).status).toBe('rollback-failed');
  });

  it('空账本：零态报告 + t1 起点', () => {
    const ledger = new TxLedger();
    const { session, report } = TxSession.rebuild(ledger, resolverFrom());
    expect(report).toEqual(emptyReport());
    expect(session.getCommitted()).toEqual([]);
    expect(session.getStaged()).toBeNull();
    expect(session.isLocked()).toBe(false);
  });

  it('跨重启黄金：两单元重建 + LIFO 回滚用账本原始证据', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a', { evidence: { ea: 1 } }));
    await session.commit();
    session.stage(sourceAction('b', { evidence: { eb: 2 } }));
    await session.commit();

    const log: LiveLog = { order: [], evidence: [] };
    const { session: rebuilt, report } = TxSession.rebuild(session.getLedger(), resolverFrom(log));
    expect(report).toEqual({ ...emptyReport(), liveUnits: 2, resolvedUnits: 2, nextTxId: 't3', replayedEntries: 4 });
    expect(rebuilt.getCommitted()).toEqual([
      {
        unit: 'single',
        id: 't1',
        kind: 'a',
        describe: { op: 'a' },
        requiresConfirmation: false,
        evidence: { ea: 1 },
      },
      {
        unit: 'single',
        id: 't2',
        kind: 'b',
        describe: { op: 'b' },
        requiresConfirmation: false,
        evidence: { eb: 2 },
      },
    ]);

    const result = await rebuilt.rollback(2);
    expect(result.status).toBe('rolled-back');
    expect(result.undone.map((unit) => unit.id)).toEqual(['t2', 't1']);
    expect(log.order).toEqual(['rollback:b', 'rollback:a']);
    expect(log.evidence).toEqual([{ eb: 2 }, { ea: 1 }]);
    expect(rebuilt.getCommitted()).toEqual([]);
  });

  it('txId 接续：stage-denied 也消耗号，重建后不重号且续链可验证', async () => {
    const session = new TxSession();
    session.lock();
    session.stage(sourceAction('x')); // stage-denied t1（locked）
    session.unlock();
    session.stage(sourceAction('a'));
    await session.commit();

    const { session: rebuilt, report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.nextTxId).toBe('t3');
    const staged = rebuilt.stage(sourceAction('y'));
    expect(staged.tx?.id).toBe('t3');
    expect(rebuilt.getLedger().verify()).toEqual({ ok: true, firstBrokenIndex: null });
  });

  it('txId 号段到安全整数上界后拒绝分配新 id（避免发出重建拒收的畸形 id）', () => {
    const ledger = new TxLedger();
    ledger.append('lock', {});
    ledger.append('stage-denied', {
      txId: 't9007199254740990',
      reason: 'locked',
      unitType: 'single',
      actionKind: 'a',
    });
    const { session: rebuilt, report } = TxSession.rebuild(ledger, resolverFrom());
    expect(report.nextTxId).toBe('t9007199254740991');
    expect(() => rebuilt.stage(sourceAction('x'))).toThrow('transaction id space exhausted');
    expect(() => rebuilt.stageBatch([sourceAction('x')])).toThrow('transaction id space exhausted');
  });

  it('部分补偿崩溃续滚：重试跳过已补偿动作，只补剩余', async () => {
    const session = new TxSession();
    session.stageBatch([
      sourceAction('p'),
      sourceAction('q', { rollbackThrows: new Error('q stuck') }),
      sourceAction('r'),
    ]);
    await session.commit();
    const failed = await session.rollback(1); // r 补偿成功、q 失败停链
    expect(failed.status).toBe('rollback-failed');

    const log: LiveLog = { order: [], evidence: [] };
    const { session: rebuilt, report } = TxSession.rebuild(session.getLedger(), resolverFrom(log));
    expect(report.liveUnits).toBe(1);
    expect(report.unresolved).toEqual([]);

    const retried = await rebuilt.rollback(1);
    expect(retried.status).toBe('rolled-back');
    expect(log.order).toEqual(['rollback:q', 'rollback:p']); // r 已补偿 → 跳过
    expect(rebuilt.getCommitted()).toEqual([]);
  });

  it('unresolved 停链：resolver 抛错的单元入栈但回滚确定性失败', async () => {
    const session = new TxSession();
    session.stage(sourceAction('ghost'));
    await session.commit();
    session.stage(sourceAction('normal'));
    await session.commit();

    const { session: rebuilt, report } = TxSession.rebuild(
      session.getLedger(),
      resolverFrom(undefined, ['ghost']),
    );
    expect(report.liveUnits).toBe(2);
    expect(report.resolvedUnits).toBe(1);
    expect(report.unresolved).toEqual([
      {
        txId: 't1',
        unitType: 'single',
        unresolved: [{ actionIndex: 0, kind: 'ghost', reason: 'no live implementation for ghost' }],
      },
    ]);

    const result = await rebuilt.rollback(2);
    expect(result.status).toBe('rollback-failed');
    expect(result.failed?.id).toBe('t1');
    expect(rebuilt.getCommitted().map((unit) => unit.id)).toEqual(['t1']);
  });

  it('resolvable 在 unresolved 之上先回滚、之下不动', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a'));
    await session.commit();
    session.stage(sourceAction('ghost'));
    await session.commit();
    session.stage(sourceAction('c'));
    await session.commit();

    const { session: rebuilt } = TxSession.rebuild(session.getLedger(), resolverFrom(undefined, ['ghost']));
    const first = await rebuilt.rollback(3);
    expect(first.status).toBe('rollback-failed');
    expect(first.undone.map((unit) => unit.id)).toEqual(['t3']); // c 完整回滚
    expect(first.failed?.id).toBe('t2'); // ghost 停链
    expect(rebuilt.getCommitted().map((unit) => unit.id)).toEqual(['t1', 't2']); // a 不动

    const second = await rebuilt.rollback(1);
    expect(second.status).toBe('rollback-failed'); // 重试仍停在 ghost
    expect(rebuilt.getCommitted().map((unit) => unit.id)).toEqual(['t1', 't2']);
  });

  it('pendingStage 不复活：崩溃留 staged 只进报告，getStaged() 为 null', () => {
    const session = new TxSession();
    session.stage(sourceAction('a', { evidence: { ea: 1 } })); // 崩溃：未 commit

    const { session: rebuilt, report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.pendingStage).toEqual([
      {
        unit: 'single',
        id: 't1',
        kind: 'a',
        describe: { op: 'a' },
        requiresConfirmation: false,
      },
    ]);
    expect(report.liveUnits).toBe(0);
    expect(rebuilt.getStaged()).toBeNull();
    expect(report.nextTxId).toBe('t2');
  });

  it('commit-denied 留 staged：多次 denied 后仍报 pendingStage', async () => {
    const session = new TxSession();
    session.stage(sourceAction('guarded', { requiresConfirmation: true }));
    await session.commit(); // denied
    await session.commit(); // denied again
    const tail = session.getLedger().getEntries().map((entry) => entry.kind);
    expect(tail).toEqual(['stage', 'commit-denied', 'commit-denied']);

    const { report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.pendingStage).toHaveLength(1);
    expect(report.pendingStage[0]?.id).toBe('t1');
    expect(report.liveUnits).toBe(0);
  });

  it('批重建逆序回滚：c → b → a', async () => {
    const session = new TxSession();
    session.stageBatch([sourceAction('a'), sourceAction('b'), sourceAction('c')]);
    await session.commit();

    const log: LiveLog = { order: [], evidence: [] };
    const { session: rebuilt } = TxSession.rebuild(session.getLedger(), resolverFrom(log));
    const result = await rebuilt.rollback(1);
    expect(result.status).toBe('rolled-back');
    expect(result.undone[0]?.unit).toBe('batch');
    expect(log.order).toEqual(['rollback:c', 'rollback:b', 'rollback:a']);
    expect(rebuilt.getCommitted()).toEqual([]);
  });

  it('孤儿报告：批 commit 原子补偿失败（revert-failed commit-atomic）', async () => {
    const session = new TxSession();
    session.stageBatch([
      sourceAction('oa', { rollbackThrows: new Error('compensation dead') }),
      sourceAction('ob', { applyThrows: new Error('apply dead') }),
    ]);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.orphaned).toBe(1);

    const { report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.orphaned).toEqual([{ txId: 't1', actionIndex: 0, kind: 'oa' }]);
    expect(report.liveUnits).toBe(0);
    expect(report.pendingStage).toEqual([]);
  });

  it('撤销中途崩溃：账本止于未走完的原子撤销 → 剩余前缀报孤儿', () => {
    const ledger = new TxLedger();
    ledger.append('stage', {
      txId: 't1',
      unitType: 'batch',
      actions: [
        { actionKind: 'a0', describe: { i: 0 } },
        { actionKind: 'a1', describe: { i: 1 } },
        { actionKind: 'a2', describe: { i: 2 } },
      ],
      requiresConfirmation: false,
    });
    ledger.append('commit-failed', {
      txId: 't1',
      unitType: 'batch',
      failedAtIndex: 2,
      error: 'a2 apply dead',
      appliedEvidence: [{ ev: 0 }, { ev: 1 }],
    });
    ledger.append('revert', {
      txId: 't1',
      unitType: 'batch',
      actionKind: 'a1',
      actionIndex: 1,
      reason: 'commit-atomic',
      step: 1,
    });
    // 崩溃：a0 未补偿，账本到此为止

    const { report } = TxSession.rebuild(ledger, resolverFrom());
    expect(report.orphaned).toEqual([{ txId: 't1', actionIndex: 0, kind: 'a0' }]);
    expect(report.liveUnits).toBe(0);
    expect(report.replayedEntries).toBe(3);
  });

  it('commit-failed 干净不入栈：批全补偿与单笔零应用都不留痕', async () => {
    const batchSession = new TxSession();
    batchSession.stageBatch([sourceAction('ca'), sourceAction('cb', { applyThrows: new Error('dead') })]);
    await batchSession.commit(); // 原子撤销干净完成

    const { report: batchReport } = TxSession.rebuild(batchSession.getLedger(), resolverFrom());
    expect(batchReport.liveUnits).toBe(0);
    expect(batchReport.orphaned).toEqual([]);
    expect(batchReport.pendingStage).toEqual([]);

    const singleSession = new TxSession();
    singleSession.stage(sourceAction('cs', { applyThrows: new Error('dead') }));
    await singleSession.commit(); // appliedEvidence []

    const { report: singleReport } = TxSession.rebuild(singleSession.getLedger(), resolverFrom());
    expect(singleReport.liveUnits).toBe(0);
    expect(singleReport.orphaned).toEqual([]);
  });

  it('锁态重建：lock 末态保留，unlock 后重建为 false', () => {
    const lockedSession = new TxSession();
    lockedSession.lock();
    const locked = TxSession.rebuild(lockedSession.getLedger(), resolverFrom());
    expect(locked.report.locked).toBe(true);
    expect(locked.session.isLocked()).toBe(true);

    locked.session.unlock();
    const unlocked = TxSession.rebuild(locked.session.getLedger(), resolverFrom());
    expect(unlocked.report.locked).toBe(false);
  });

  it('结构 fail-loud：伪造 commit / 伪造 revert / 双 stage 皆 RangeError', () => {
    const forgedCommit = new TxLedger();
    forgedCommit.append('commit', { txId: 't9', unitType: 'single', actionKind: 'x', evidence: null });
    expect(() => TxSession.rebuild(forgedCommit, resolverFrom())).toThrow(RangeError);

    const forgedRevert = new TxLedger();
    forgedRevert.append('revert', {
      txId: 't1',
      unitType: 'single',
      actionKind: 'x',
      actionIndex: 0,
      step: 1,
    });
    expect(() => TxSession.rebuild(forgedRevert, resolverFrom())).toThrow(RangeError);

    const doubleStage = new TxLedger();
    doubleStage.append('stage', {
      txId: 't1',
      unitType: 'single',
      actionKind: 'x',
      describe: { op: 'x' },
      requiresConfirmation: false,
    });
    doubleStage.append('stage', {
      txId: 't2',
      unitType: 'single',
      actionKind: 'y',
      describe: { op: 'y' },
      requiresConfirmation: false,
    });
    expect(() => TxSession.rebuild(doubleStage, resolverFrom())).toThrow(/was never aborted or committed/);
  });

  it('未知 kind 跳过但计数：宿主自记条目不干扰重放', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a', { evidence: { ea: 1 } }));
    await session.commit();
    session.getLedger().append('host-note', { custom: true, at: 'mid-replay' });

    const { report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.replayedEntries).toBe(3); // stage + commit + host-note
    expect(report.liveUnits).toBe(1);
  });

  it('registerInflight 集成：重建后的单元可注册令牌，回滚触发 abort', async () => {
    const session = new TxSession();
    session.stage(sourceAction('hostile'));
    await session.commit();

    const { session: rebuilt } = TxSession.rebuild(session.getLedger(), resolverFrom());
    let aborted = 0;
    rebuilt.registerInflight('t1', { abort: () => { aborted += 1; } });
    const result = await rebuilt.rollback(1);
    expect(result.status).toBe('rolled-back');
    expect(result.cancelledInflight).toBe(1);
    expect(aborted).toBe(1);
  });

  it('resolver kind 不符：报 unresolved，回滚停在该单元', async () => {
    const session = new TxSession();
    session.stage(sourceAction('right'));
    await session.commit();

    const wrongKind: ActionResolver = (kind: string) => liveAction(kind === 'right' ? 'wrong' : kind);
    const { session: rebuilt, report } = TxSession.rebuild(session.getLedger(), wrongKind);
    expect(report.unresolved).toEqual([
      {
        txId: 't1',
        unitType: 'single',
        unresolved: [
          {
            actionIndex: 0,
            kind: 'right',
            reason: expect.stringContaining('resolver returned kind "wrong"'),
          },
        ],
      },
    ]);
    const result = await rebuilt.rollback(1);
    expect(result.status).toBe('rollback-failed');
  });

  it('superseded staged 不复活：顶替者提交，被顶替者消失', async () => {
    const session = new TxSession();
    session.stage(sourceAction('stale'));
    session.stage(sourceAction('fresh')); // stage-aborted(stale, superseded)
    await session.commit();

    const { session: rebuilt, report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.liveUnits).toBe(1);
    expect(report.pendingStage).toEqual([]);
    expect(rebuilt.getCommitted()[0]?.id).toBe('t2');
  });

  it('确定性 ×50：同一账本重复重建报告与会话完全一致', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a', { evidence: { ea: 1 } }));
    await session.commit();
    session.stage(sourceAction('ghost'));
    await session.commit();
    session.stageBatch([sourceAction('b1'), sourceAction('b2')]);
    await session.commit();
    await session.rollback(1); // 批单元完整回滚出栈
    session.getLedger().append('host-note', { at: 'end' });

    const ledger = session.getLedger();
    const first = TxSession.rebuild(ledger, resolverFrom(undefined, ['ghost']));
    for (let i = 0; i < 50; i++) {
      const again = TxSession.rebuild(ledger, resolverFrom(undefined, ['ghost']));
      expect(again.report).toEqual(first.report);
      expect(again.session.getCommitted()).toEqual(first.session.getCommitted());
      expect(again.session.isLocked()).toBe(first.session.isLocked());
    }
  });

  it('pendingStage 批形态：崩溃留批 staged，报告批描述', () => {
    const session = new TxSession();
    session.stageBatch([sourceAction('a'), sourceAction('b')]); // 崩溃：未 commit

    const { report } = TxSession.rebuild(session.getLedger(), resolverFrom());
    expect(report.pendingStage).toEqual([
      {
        unit: 'batch',
        id: 't1',
        actions: [
          { kind: 'a', describe: { op: 'a' } },
          { kind: 'b', describe: { op: 'b' } },
        ],
        requiresConfirmation: false,
      },
    ]);
  });

  it('resolver 非函数 → RangeError fail-loud', () => {
    expect(() => TxSession.rebuild(new TxLedger(), undefined as unknown as ActionResolver)).toThrow(
      'rebuild requires an ActionResolver function',
    );
  });

  it('resolver 返回非对象 → unresolved 报告', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a'));
    await session.commit();

    const nullResolver = (): TxAction => null as unknown as TxAction;
    const { report } = TxSession.rebuild(session.getLedger(), nullResolver);
    expect(report.unresolved).toEqual([
      {
        txId: 't1',
        unitType: 'single',
        unresolved: [{ actionIndex: 0, kind: 'a', reason: 'resolver returned a non-object' }],
      },
    ]);
  });

  it('resolver 返回缺 apply/rollback 的对象 → unresolved 报告', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a'));
    await session.commit();

    const noRollbackResolver = (): TxAction =>
      ({ kind: 'a', describe: {}, apply: async () => true }) as unknown as TxAction;
    const { report } = TxSession.rebuild(session.getLedger(), noRollbackResolver);
    expect(report.unresolved[0]?.unresolved[0]?.reason).toBe('resolver result lacks apply/rollback functions');
  });

  it('resolver 抛非 Error 值 → unresolved reason 取字符串化', async () => {
    const session = new TxSession();
    session.stage(sourceAction('a'));
    await session.commit();

    const stringThrower = (): TxAction => {
      throw 'string boom';
    };
    const { report } = TxSession.rebuild(session.getLedger(), stringThrower);
    expect(report.unresolved[0]?.unresolved[0]?.reason).toBe('string boom');
  });
});

describe('TxSession.rebuild fail-loud 矩阵（伪造账本 → RangeError，恢复路径宁可拒绝重建）', () => {
  const STAGE_SINGLE = {
    txId: 't1',
    unitType: 'single',
    actionKind: 'a',
    describe: { op: 'a' },
    requiresConfirmation: false,
  };
  const COMMIT_SINGLE = { txId: 't1', unitType: 'single', actionKind: 'a', evidence: { ok: true } };
  const STAGE_BATCH = {
    txId: 't1',
    unitType: 'batch',
    actions: [
      { actionKind: 'b0', describe: { op: 'b0' } },
      { actionKind: 'b1', describe: { op: 'b1' } },
    ],
    requiresConfirmation: false,
  };
  const STAGE_BATCH_3 = {
    txId: 't1',
    unitType: 'batch',
    actions: [
      { actionKind: 'b0', describe: { op: 'b0' } },
      { actionKind: 'b1', describe: { op: 'b1' } },
      { actionKind: 'b2', describe: { op: 'b2' } },
    ],
    requiresConfirmation: false,
  };
  const COMMIT_BATCH = {
    txId: 't1',
    unitType: 'batch',
    actions: [
      { actionKind: 'b0', evidence: { e: 0 } },
      { actionKind: 'b1', evidence: { e: 1 } },
    ],
  };
  const COMMIT_FAILED_BATCH = {
    txId: 't1',
    unitType: 'batch',
    failedAtIndex: 2,
    error: 'boom',
    appliedEvidence: [{ e: 0 }, { e: 1 }],
  };
  const REVERT_B1 = { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, step: 1 };

  interface ForgedCase {
    readonly name: string;
    readonly build: (ledger: TxLedger) => void;
    readonly message: string;
  }

  const cases: ForgedCase[] = [
    {
      name: 'stage payload 非对象',
      build: (ledger) => ledger.append('stage', 'not-an-object'),
      message: 'payload must be an object',
    },
    {
      name: 'stage 缺 txId',
      build: (ledger) =>
        ledger.append('stage', { unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: '(txId): expected a non-empty string',
    },
    {
      name: 'stage txId 畸形',
      build: (ledger) =>
        ledger.append('stage', { txId: 'tx', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: 'malformed txId',
    },
    {
      name: 'stage txId 非正规范式 t0',
      build: (ledger) =>
        ledger.append('stage', { txId: 't0', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: 'malformed txId',
    },
    {
      name: 'stage txId 非正规范式前导零',
      build: (ledger) =>
        ledger.append('stage', { txId: 't01', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: 'malformed txId',
    },
    {
      name: 'stage txId 超出安全整数',
      build: (ledger) =>
        ledger.append('stage', { txId: 't9007199254740993', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: 'malformed txId',
    },
    {
      name: 'stage txId 处于安全整数上界无法续号',
      build: (ledger) =>
        ledger.append('stage', { txId: 't9007199254740991', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: 'malformed txId',
    },
    {
      name: 'stage txId 重号',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('stage', STAGE_SINGLE);
      },
      message: 'txId "t1" was already used',
    },
    {
      name: 'stage-denied txId 重号',
      build: (ledger) => {
        ledger.append('lock', {});
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'single', actionKind: 'a' });
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'single', actionKind: 'a' });
      },
      message: 'txId "t1" was already used',
    },
    {
      name: 'stage-denied 缺 reason',
      build: (ledger) =>
        ledger.append('stage-denied', { txId: 't1', unitType: 'single', actionKind: 'a' }),
      message: 'reason must be one of "locked", "validation", "ledger-depth"',
    },
    {
      name: 'stage-denied reason 伪造',
      build: (ledger) =>
        ledger.append('stage-denied', { txId: 't1', reason: 'host-denied', unitType: 'single', actionKind: 'a' }),
      message: 'reason must be one of "locked", "validation", "ledger-depth"',
    },
    {
      name: 'stage-denied reason 非字符串',
      build: (ledger) =>
        ledger.append('stage-denied', { txId: 't1', reason: 5, unitType: 'single', actionKind: 'a' }),
      message: 'reason must be one of "locked", "validation", "ledger-depth"',
    },
    {
      name: 'stage-denied unitType 非法',
      build: (ledger) =>
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'mega', actionKind: 'a' }),
      message: "unitType must be 'single' or 'batch'",
    },
    {
      name: 'stage 缺 describe',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'single', actionKind: 'a', requiresConfirmation: false }),
      message: '(describe): expected a JSON value',
    },
    {
      name: 'stage requiresConfirmation 字符串非布尔',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: 'true' }),
      message: 'requiresConfirmation must be a boolean',
    },
    {
      name: 'stage requiresConfirmation 数字非布尔',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'single', actionKind: 'a', describe: {}, requiresConfirmation: 1 }),
      message: 'requiresConfirmation must be a boolean',
    },
    {
      name: 'stage 缺 requiresConfirmation',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'single', actionKind: 'a', describe: {} }),
      message: 'requiresConfirmation must be a boolean',
    },
    {
      name: 'stage unitType 非法',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'mega', actionKind: 'a', describe: {}, requiresConfirmation: false }),
      message: "unitType must be 'single' or 'batch'",
    },
    {
      name: 'stage 批 actions 空',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'batch', actions: [], requiresConfirmation: false }),
      message: 'non-empty array',
    },
    {
      name: 'stage 批 actions[0] 非对象',
      build: (ledger) =>
        ledger.append('stage', { txId: 't1', unitType: 'batch', actions: ['nope'], requiresConfirmation: false }),
      message: 'actions[0] must be an object',
    },
    {
      name: 'stage-aborted 无 staged',
      build: (ledger) => ledger.append('stage-aborted', { txId: 't1', reason: 'user-abort' }),
      message: 'no staged transaction matching',
    },
    {
      name: 'stage-aborted 缺 reason',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('stage-aborted', { txId: 't1' });
      },
      message: 'reason must be one of "locked", "superseded-by-newer", "user-abort"',
    },
    {
      name: 'stage-aborted reason 伪造',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('stage-aborted', { txId: 't1', reason: 'host-abort' });
      },
      message: 'reason must be one of "locked", "superseded-by-newer", "user-abort"',
    },
    {
      name: 'stage-aborted reason 非字符串',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('stage-aborted', { txId: 't1', reason: 3 });
      },
      message: 'reason must be one of "locked", "superseded-by-newer", "user-abort"',
    },
    {
      name: 'commit unitType 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', { txId: 't1', unitType: 'batch', actions: [] });
      },
      message: 'unitType mismatch',
    },
    {
      name: 'commit 批长度失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', { txId: 't1', unitType: 'batch', actions: [{ actionKind: 'b0', evidence: null }] });
      },
      message: 'must match the staged unit',
    },
    {
      name: 'commit 批 actions[0] 非对象',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', {
          txId: 't1',
          unitType: 'batch',
          actions: ['nope', { actionKind: 'b1', evidence: null }],
        });
      },
      message: 'actions[0] must be an object',
    },
    {
      name: 'commit 批 actionKind 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', {
          txId: 't1',
          unitType: 'batch',
          actions: [
            { actionKind: 'WRONG', evidence: null },
            { actionKind: 'b1', evidence: null },
          ],
        });
      },
      message: 'actionKind mismatch at index 0',
    },
    {
      name: 'commit 单 actionKind 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', { txId: 't1', unitType: 'single', actionKind: 'WRONG', evidence: null });
      },
      message: 'actionKind mismatch',
    },
    {
      name: 'commit-denied 无 staged',
      build: (ledger) => ledger.append('commit-denied', { txId: 't1', reason: 'confirmation-required' }),
      message: 'no staged transaction matching',
    },
    {
      name: '非确认 stage 伪造 commit-denied',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-denied', { txId: 't1', reason: 'confirmation-required' });
      },
      message: 'does not require confirmation',
    },
    {
      name: '非确认批 stage 伪造 commit-denied',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit-denied', { txId: 't1', reason: 'confirmation-required' });
      },
      message: 'does not require confirmation',
    },
    {
      name: 'commit-denied 缺 reason',
      build: (ledger) => {
        ledger.append('stage', { ...STAGE_SINGLE, requiresConfirmation: true });
        ledger.append('commit-denied', { txId: 't1' });
      },
      message: 'reason must be "confirmation-required"',
    },
    {
      name: 'commit-denied reason 伪造',
      build: (ledger) => {
        ledger.append('stage', { ...STAGE_SINGLE, requiresConfirmation: true });
        ledger.append('commit-denied', { txId: 't1', reason: 'host-approved' });
      },
      message: 'reason must be "confirmation-required"',
    },
    {
      name: 'commit-denied reason 非字符串',
      build: (ledger) => {
        ledger.append('stage', { ...STAGE_SINGLE, requiresConfirmation: true });
        ledger.append('commit-denied', { txId: 't1', reason: 1 });
      },
      message: 'reason must be "confirmation-required"',
    },
    {
      name: 'commit-failed 无 staged',
      build: (ledger) =>
        ledger.append('commit-failed', { txId: 't1', unitType: 'single', failedAtIndex: 0, error: 'x', appliedEvidence: [] }),
      message: 'no staged transaction matching',
    },
    {
      name: 'commit-failed appliedEvidence 非数组',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', { txId: 't1', unitType: 'single', failedAtIndex: 0, error: 'x', appliedEvidence: 'nope' });
      },
      message: 'appliedEvidence must be an array',
    },
    {
      name: 'commit-failed appliedEvidence 超界',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', {
          txId: 't1',
          unitType: 'single',
          failedAtIndex: 2,
          error: 'x',
          appliedEvidence: [{ e: 0 }, { e: 1 }],
        });
      },
      message: 'exceeds staged actions',
    },
    {
      name: 'commit-failed unitType 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', {
          txId: 't1',
          unitType: 'batch',
          failedAtIndex: 0,
          error: 'x',
          appliedEvidence: [],
        });
      },
      message: 'unitType mismatch for t1',
    },
    {
      name: 'commit-failed 缺 failedAtIndex',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', {
          txId: 't1',
          unitType: 'single',
          error: 'x',
          appliedEvidence: [],
        });
      },
      message: 'expected an integer',
    },
    {
      name: 'commit-failed failedAtIndex 与 appliedEvidence 不一致',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', {
          txId: 't1',
          unitType: 'single',
          failedAtIndex: 1,
          error: 'x',
          appliedEvidence: [],
        });
      },
      message: 'failedAtIndex must equal appliedEvidence length and precede a staged action',
    },
    {
      name: 'commit-failed 缺 error',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', {
          txId: 't1',
          unitType: 'single',
          failedAtIndex: 0,
          appliedEvidence: [],
        });
      },
      message: 'error must be a string',
    },
    {
      name: 'commit-failed error 非字符串',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit-failed', {
          txId: 't1',
          unitType: 'single',
          failedAtIndex: 0,
          error: 9,
          appliedEvidence: [],
        });
      },
      message: 'error must be a string',
    },
    {
      name: 'lock 前 staged 未中止',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('lock', {});
      },
      message: 'staged t1 was not aborted before locking',
    },
    {
      name: 'lock 后伪造 stage',
      build: (ledger) => {
        ledger.append('lock', {});
        ledger.append('stage', STAGE_SINGLE);
      },
      message: 'staged t1 while locked',
    },
    {
      name: '原子撤销被 lock 打断',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('lock', {});
      },
      message: 'interrupted commit-atomic undo',
    },
    {
      name: 'revert 无 pending 原子撤销',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, reason: 'commit-atomic', step: 1 });
      },
      message: 'no pending commit-atomic undo',
    },
    {
      name: 'revert 打断原子撤销',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert', REVERT_B1);
      },
      message: 'interrupted commit-atomic undo',
    },
    {
      name: 'revert actionIndex 非整数',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 'nope', step: 1 });
      },
      message: 'expected an integer',
    },
    {
      name: 'revert actionIndex 越界',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 9, step: 1 });
      },
      message: 'out of bounds',
    },
    {
      name: 'revert actionKind 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'WRONG', actionIndex: 0, step: 1 });
      },
      message: 'actionKind mismatch at index 0',
    },
    {
      name: 'revert 非逆序补偿',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert', { txId: 't1', unitType: 'batch', actionKind: 'b0', actionIndex: 0, step: 1 });
      },
      message: 'is out of order; next uncompensated action is 1',
    },
    {
      name: 'revert 重复补偿',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert', REVERT_B1);
        ledger.append('revert', REVERT_B1);
      },
      message: 'already compensated',
    },
    {
      name: 'revert-failed 无 pending 原子撤销',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, error: 'x', reason: 'commit-atomic' });
      },
      message: 'no pending commit-atomic undo',
    },
    {
      name: 'revert commit-atomic 原子位置失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert', {
          txId: 't1',
          unitType: 'batch',
          actionKind: 'b0',
          actionIndex: 0,
          reason: 'commit-atomic',
          step: 1,
        });
      },
      message: 'does not match the atomic undo position',
    },
    {
      name: 'revert commit-atomic actionKind 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert', {
          txId: 't1',
          unitType: 'batch',
          actionKind: 'b0',
          actionIndex: 1,
          reason: 'commit-atomic',
          step: 1,
        });
      },
      message: 'actionKind mismatch at index 1',
    },
    {
      name: 'revert-failed 原子位置失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 7, error: 'x', reason: 'commit-atomic' });
      },
      message: 'does not match the atomic undo position',
    },
    {
      name: 'revert-failed commit-atomic actionKind 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'batch',
          actionKind: 'WRONG',
          actionIndex: 1,
          error: 'x',
          reason: 'commit-atomic',
        });
      },
      message: 'actionKind mismatch at index 1',
    },
    {
      name: 'revert-failed 打断原子撤销',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, error: 'x' });
      },
      message: 'interrupted commit-atomic undo',
    },
    {
      name: 'revert-failed 栈空',
      build: (ledger) =>
        ledger.append('revert-failed', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, error: 'x' }),
      message: 'no committed unit',
    },
    {
      name: 'revert-failed actionIndex 越界',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 9, error: 'x' });
      },
      message: 'out of bounds',
    },
    {
      name: 'revert-failed actionKind 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', { txId: 't1', unitType: 'single', actionKind: 'WRONG', actionIndex: 0, error: 'x' });
      },
      message: 'actionKind mismatch at index 0',
    },
    {
      name: 'revert-failed 非逆序停点',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b0', actionIndex: 0, error: 'x' });
      },
      message: 'is out of order; next uncompensated action is 1',
    },
    {
      name: 'revert-failed 重复补偿',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert', REVERT_B1);
        ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, error: 'x' });
      },
      message: 'already compensated',
    },
    {
      name: 'revert 伪造 reason',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, reason: 'host-undo', step: 1 });
      },
      message: 'reason must be absent or "commit-atomic"',
    },
    {
      name: 'revert 非字符串 reason',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, reason: 7, step: 1 });
      },
      message: 'reason must be absent or "commit-atomic"',
    },
    {
      name: 'revert-failed 伪造 reason',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b', actionIndex: 1, error: 'x', reason: 'host-undo' });
      },
      message: 'reason must be absent or "commit-atomic"',
    },
    {
      name: 'revert-failed 非字符串 reason',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b', actionIndex: 1, error: 'x', reason: null });
      },
      message: 'reason must be absent or "commit-atomic"',
    },
    {
      name: '普通 revert unitType 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'batch', actionKind: 'a', actionIndex: 0, step: 1 });
      },
      message: 'unitType mismatch for t1',
    },
    {
      name: '普通 revert-failed unitType 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH);
        ledger.append('commit', COMMIT_BATCH);
        ledger.append('revert-failed', { txId: 't1', unitType: 'single', actionKind: 'b1', actionIndex: 1, error: 'x' });
      },
      message: 'unitType mismatch for t1',
    },
    {
      name: '原子 revert unitType 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'b1',
          actionIndex: 1,
          reason: 'commit-atomic',
          step: 1,
        });
      },
      message: 'unitType mismatch for t1',
    },
    {
      name: '原子 revert-failed unitType 失配',
      build: (ledger) => {
        ledger.append('stage', STAGE_BATCH_3);
        ledger.append('commit-failed', COMMIT_FAILED_BATCH);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'b1',
          actionIndex: 1,
          error: 'x',
          reason: 'commit-atomic',
        });
      },
      message: 'unitType mismatch for t1',
    },
    {
      name: 'revert 缺 step',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0 });
      },
      message: 'expected an integer',
    },
    {
      name: 'revert step 为 0',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, step: 0 });
      },
      message: 'step must be a positive integer',
    },
    {
      name: 'revert step 为负',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, step: -2 });
      },
      message: 'step must be a positive integer',
    },
    {
      name: 'revert step 非整数',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert', { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, step: '1' });
      },
      message: 'expected an integer',
    },
    {
      name: 'revert-failed 缺 error',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'a',
          actionIndex: 0,
          remainingActions: 1,
          remainingSteps: 1,
        });
      },
      message: 'error must be a string',
    },
    {
      name: 'revert-failed error 非字符串',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'a',
          actionIndex: 0,
          error: 9,
          remainingActions: 1,
          remainingSteps: 1,
        });
      },
      message: 'error must be a string',
    },
    {
      name: 'revert-failed 缺 remainingActions',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'a',
          actionIndex: 0,
          error: 'x',
          remainingSteps: 1,
        });
      },
      message: 'expected an integer',
    },
    {
      name: 'revert-failed remainingSteps 为 0',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'a',
          actionIndex: 0,
          error: 'x',
          remainingActions: 1,
          remainingSteps: 0,
        });
      },
      message: 'remainingSteps must be a positive integer',
    },
    {
      name: 'revert-failed cancelledInflight 为 0',
      build: (ledger) => {
        ledger.append('stage', STAGE_SINGLE);
        ledger.append('commit', COMMIT_SINGLE);
        ledger.append('revert-failed', {
          txId: 't1',
          unitType: 'single',
          actionKind: 'a',
          actionIndex: 0,
          error: 'x',
          remainingActions: 1,
          remainingSteps: 1,
          cancelledInflight: 0,
        });
      },
      message: 'cancelledInflight must be a positive integer',
    },
    {
      name: 'stage-denied single locked 缺 actionKind',
      build: (ledger) => {
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'single' });
      },
      message: 'expected a non-empty string',
    },
    {
      name: 'stage-denied single validation 缺 error',
      build: (ledger) => {
        ledger.append('stage-denied', { txId: 't1', reason: 'validation', unitType: 'single', actionKind: 'a' });
      },
      message: 'error must be a string',
    },
    {
      name: 'stage-denied batch locked 缺 actionCount',
      build: (ledger) => {
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'batch' });
      },
      message: 'expected an integer',
    },
    {
      name: 'stage-denied batch locked actionCount 为 0',
      build: (ledger) => {
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'batch', actionCount: 0 });
      },
      message: 'actionCount must be a positive integer',
    },
    {
      name: 'stage-denied batch validation 缺 failedActionIndex',
      build: (ledger) => {
        ledger.append('stage-denied', {
          txId: 't1',
          reason: 'validation',
          unitType: 'batch',
          actionKind: 'a',
          error: 'x',
        });
      },
      message: 'expected an integer',
    },
    {
      name: 'stage-denied batch validation failedActionIndex 为负',
      build: (ledger) => {
        ledger.append('stage-denied', {
          txId: 't1',
          reason: 'validation',
          unitType: 'batch',
          failedActionIndex: -1,
          actionKind: 'a',
          error: 'x',
        });
      },
      message: 'failedActionIndex must be a non-negative integer',
    },
    {
      name: 'stage-denied batch validation 缺 error',
      build: (ledger) => {
        ledger.append('stage-denied', {
          txId: 't1',
          reason: 'validation',
          unitType: 'batch',
          failedActionIndex: 0,
          actionKind: 'a',
        });
      },
      message: 'error must be a string',
    },
    {
      name: 'stage-denied locked 但会话未锁',
      build: (ledger) => {
        ledger.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'single', actionKind: 'a' });
      },
      message: 'reason "locked" requires the session to be locked',
    },
    {
      name: 'stage-denied validation 但会话已锁',
      build: (ledger) => {
        ledger.append('lock', {});
        ledger.append('stage-denied', {
          txId: 't1',
          reason: 'validation',
          unitType: 'single',
          actionKind: 'a',
          error: 'bad',
        });
      },
      message: 'reason "validation" cannot occur while the session is locked',
    },
    {
      name: 'stage-denied ledger-depth 但会话已锁',
      build: (ledger) => {
        ledger.append('lock', {});
        ledger.append('stage-denied', { txId: 't1', reason: 'ledger-depth', unitType: 'batch' });
      },
      message: 'reason "ledger-depth" cannot occur while the session is locked',
    },
  ];

  for (const forged of cases) {
    it(`伪造账本拒建：${forged.name}`, () => {
      const ledger = new TxLedger();
      forged.build(ledger);
      expect(() => TxSession.rebuild(ledger, resolverFrom())).toThrow(RangeError);
      expect(() => TxSession.rebuild(ledger, resolverFrom())).toThrow(forged.message);
    });
  }
});

describe('KAN-210 follow-up boundaries', () => {
  it('does not count an already-compensated action as unresolved during rebuild', async () => {
    const source = new TxSession();
    source.stageBatch([sourceAction('a', { rollbackThrows: new Error('a stuck') }), sourceAction('b')]);
    await source.commit();
    const failed = await source.rollback(1);
    expect(failed.status).toBe('rollback-failed');

    const rebuilt = TxSession.rebuild(source.getLedger(), (kind) => {
      if (kind === 'b') throw new Error('b is already compensated');
      return liveAction(kind);
    });
    expect(rebuilt.report.unresolved).toEqual([]);
    expect(rebuilt.report.resolvedUnits).toBe(1);
  });
});

describe('KAN-489 stage-aborted locked transition validation', () => {
  const res: ActionResolver = (kind) => ({ kind, describe: {}, apply: async () => ({}), rollback: async () => {} });
  const stage = { txId: 't1', unitType: 'single' as const, actionKind: 'a', describe: {}, requiresConfirmation: false };
  it('rejects locked abort without a following lock', () => {
    const ledger = new TxLedger();
    ledger.append('stage', stage);
    ledger.append('stage-aborted', { txId: 't1', reason: 'locked' });
    expect(() => TxSession.rebuild(ledger, res)).toThrow(/stage-aborted reason "locked"/);
  });
  it('rejects locked abort followed by another session entry', () => {
    const ledger = new TxLedger();
    ledger.append('stage', stage);
    ledger.append('stage-aborted', { txId: 't1', reason: 'locked' });
    ledger.append('stage', { ...stage, txId: 't2' });
    expect(() => TxSession.rebuild(ledger, res)).toThrow(/must be followed by lock/);
  });
  it('accepts the canonical stage-aborted locked + lock sequence', () => {
    const ledger = new TxLedger();
    ledger.append('stage', stage);
    ledger.append('stage-aborted', { txId: 't1', reason: 'locked' });
    ledger.append('lock', {});
    const { report } = TxSession.rebuild(ledger, res);
    expect(report.locked).toBe(true);
    expect(report.pendingStage).toEqual([]);
  });
});

describe('KAN-492 revert-failed remaining counts consistency', () => {
  const res: ActionResolver = (kind) => ({ kind, describe: {}, apply: async () => ({}), rollback: async () => {} });
  const stage = {
    txId: 't1', unitType: 'batch' as const,
    actions: [{ actionKind: 'b0', describe: {} }, { actionKind: 'b1', describe: {} }],
    requiresConfirmation: false,
  };
  const commit = {
    txId: 't1', unitType: 'batch' as const,
    actions: [{ actionKind: 'b0', evidence: { e: 0 } }, { actionKind: 'b1', evidence: { e: 1 } }],
  };
  function withFailure(extra: Record<string, unknown>) {
    const ledger = new TxLedger();
    ledger.append('stage', stage);
    ledger.append('commit', commit);
    ledger.append('revert-failed', { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, error: 'boom', ...extra });
    return ledger;
  }
  it('rejects a remainingActions count that disagrees with uncompensated actions', () => {
    expect(() => TxSession.rebuild(withFailure({ remainingActions: 99, remainingSteps: 1 }), res))
      .toThrow(/remainingActions/);
  });
  it('rejects remainingSteps beyond the pending stack depth', () => {
    expect(() => TxSession.rebuild(withFailure({ remainingActions: 2, remainingSteps: 2 }), res))
      .toThrow(/remainingSteps/);
  });
  it('accepts live-consistent counts', () => {
    const { report } = TxSession.rebuild(withFailure({ remainingActions: 2, remainingSteps: 1 }), res);
    expect(report.liveUnits).toBe(1);
  });
});

describe('KAN-498 commit-atomic revert step consistency', () => {
  const res: ActionResolver = (kind) => ({ kind, describe: {}, apply: async () => ({}), rollback: async () => {} });
  const stage = {
    txId: 't1', unitType: 'batch' as const,
    actions: [{ actionKind: 'b0', describe: {} }, { actionKind: 'b1', describe: {} }, { actionKind: 'b2', describe: {} }],
    requiresConfirmation: false,
  };
  function ledgerWith(steps: [number, number]) {
    const l = new TxLedger();
    l.append('stage', stage);
    l.append('commit-failed', { txId: 't1', unitType: 'batch', failedAtIndex: 2, error: 'boom', appliedEvidence: [{ e: 0 }, { e: 1 }] });
    l.append('revert', { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, reason: 'commit-atomic', step: steps[0] });
    l.append('revert', { txId: 't1', unitType: 'batch', actionKind: 'b0', actionIndex: 0, reason: 'commit-atomic', step: steps[1] });
    return l;
  }
  it('rejects forged commit-atomic steps', () => {
    expect(() => TxSession.rebuild(ledgerWith([99, 2]), res)).toThrow(/commit-atomic step/);
  });
  it('accepts the live 1..N step sequence', () => {
    const { report } = TxSession.rebuild(ledgerWith([1, 2]), res);
    expect(report.orphaned).toEqual([]);
  });
});

describe('KAN-499 normal revert step sequence consistency', () => {
  const res: ActionResolver = (kind) => ({ kind, describe: {}, apply: async () => ({}), rollback: async () => {} });
  const stage3 = {
    txId: 't1', unitType: 'batch' as const,
    actions: [{ actionKind: 'b0', describe: {} }, { actionKind: 'b1', describe: {} }, { actionKind: 'b2', describe: {} }],
    requiresConfirmation: false,
  };
  const commit3 = {
    txId: 't1', unitType: 'batch' as const,
    actions: [
      { actionKind: 'b0', evidence: { e: 0 } },
      { actionKind: 'b1', evidence: { e: 1 } },
      { actionKind: 'b2', evidence: { e: 2 } },
    ],
  };
  const revert = (index: number, step: number) => ({
    txId: 't1', unitType: 'batch' as const, actionKind: `b${index}`, actionIndex: index, step,
  });
  function ledgerWithReverts(steps: number[]) {
    const l = new TxLedger();
    l.append('stage', stage3);
    l.append('commit', commit3);
    // b2, b1, b0 is the only valid reverse compensation order.
    steps.forEach((step, order) => l.append('revert', revert(2 - order, step)));
    return l;
  }
  it('rejects a first revert step that does not start at 1', () => {
    expect(() => TxSession.rebuild(ledgerWithReverts([99]), res)).toThrow(/step 99 must be 1/);
  });
  it('rejects a gap in consecutive revert steps', () => {
    expect(() => TxSession.rebuild(ledgerWithReverts([1, 3]), res)).toThrow(/step 3 must be 1 or 2/);
  });
  it('rejects a retry step above 1 after revert-failed', () => {
    const l = new TxLedger();
    l.append('stage', stage3);
    l.append('commit', commit3);
    l.append('revert', revert(2, 1));
    l.append('revert-failed', {
      txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, error: 'boom',
      remainingActions: 2, remainingSteps: 1,
    });
    l.append('revert', revert(1, 2));
    expect(() => TxSession.rebuild(l, res)).toThrow(/step 2 must be 1/);
  });
  it('accepts live consecutive steps and crash-restart resets to 1', () => {
    expect(TxSession.rebuild(ledgerWithReverts([1, 2, 3]), res).report.liveUnits).toBe(0);
    expect(TxSession.rebuild(ledgerWithReverts([1, 1, 2]), res).report.liveUnits).toBe(0);
  });
});

describe('KAN-500 revert cancelledInflight validation', () => {
  const res: ActionResolver = (kind) => ({ kind, describe: {}, apply: async () => ({}), rollback: async () => {} });
  const stage = {
    txId: 't1', unitType: 'batch' as const,
    actions: [{ actionKind: 'b0', describe: {} }, { actionKind: 'b1', describe: {} }],
    requiresConfirmation: false,
  };
  const commit = {
    txId: 't1', unitType: 'batch' as const,
    actions: [{ actionKind: 'b0', evidence: { e: 0 } }, { actionKind: 'b1', evidence: { e: 1 } }],
  };
  function ledgerWithRevert(extra: Record<string, JsonValue>) {
    const l = new TxLedger();
    l.append('stage', stage);
    l.append('commit', commit);
    l.append('revert', { txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, step: 1, ...extra });
    return l;
  }
  function ledgerWithFailure(cancelledInflight: JsonValue) {
    const l = new TxLedger();
    l.append('stage', stage);
    l.append('commit', commit);
    l.append('revert-failed', {
      txId: 't1', unitType: 'batch', actionKind: 'b1', actionIndex: 1, error: 'boom',
      remainingActions: 2, remainingSteps: 1, cancelledInflight,
    });
    return l;
  }
  it('rejects malformed cancelledInflight on normal revert', () => {
    for (const value of [0, -3, '2', 1.5]) {
      expect(() => TxSession.rebuild(ledgerWithRevert({ cancelledInflight: value }), res))
        .toThrow(/cancelledInflight/);
    }
  });
  it('rejects unsafe integer cancelledInflight on both revert branches', () => {
    expect(() => TxSession.rebuild(ledgerWithRevert({ cancelledInflight: 1e20 }), res))
      .toThrow(/cancelledInflight/);
    expect(() => TxSession.rebuild(ledgerWithFailure(1e20), res))
      .toThrow(/cancelledInflight/);
  });
  it('accepts positive safe cancelledInflight counts omitted or present', () => {
    expect(TxSession.rebuild(ledgerWithRevert({}), res).report.liveUnits).toBe(1);
    expect(TxSession.rebuild(ledgerWithRevert({ cancelledInflight: 2 }), res).report.liveUnits).toBe(1);
    expect(TxSession.rebuild(ledgerWithFailure(2), res).report.liveUnits).toBe(1);
  });
});

describe('KAN-502 rebuild integer fields reject unsafe integers', () => {
  const res: ActionResolver = (kind) => ({ kind, describe: {}, apply: async () => ({}), rollback: async () => {} });
  it('rejects unsafe stage-denied batch locked actionCount', () => {
    const l = new TxLedger();
    l.append('lock', {});
    l.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'batch', actionCount: 1e20 });
    expect(() => TxSession.rebuild(l, res)).toThrow(/actionCount.*expected an integer/);
  });
  it('rejects unsafe stage-denied batch validation failedActionIndex', () => {
    const l = new TxLedger();
    l.append('stage-denied', {
      txId: 't1', reason: 'validation', unitType: 'batch', failedActionIndex: 1e20, actionKind: 'b0', error: 'bad',
    });
    expect(() => TxSession.rebuild(l, res)).toThrow(/failedActionIndex.*expected an integer/);
  });
  it('still accepts safe integer counts', () => {
    const l = new TxLedger();
    l.append('lock', {});
    l.append('stage-denied', { txId: 't1', reason: 'locked', unitType: 'batch', actionCount: 3 });
    expect(TxSession.rebuild(l, res).report.locked).toBe(true);
  });
});

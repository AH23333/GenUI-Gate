import type { JsonValue } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { TxLedger, verifyChain } from '../src/ledger';
import { TxSession } from '../src/tx-session';
import type { TxAction } from '../src/types';

interface ActionSpies {
  validateCalls: number;
  applyCalls: number;
  rollbackEvidence: readonly JsonValue[];
}

interface ActionSpec {
  readonly kind?: string;
  readonly evidence?: JsonValue;
  readonly requiresConfirmation?: boolean;
  readonly hasValidate?: boolean;
  readonly validateThrows?: Error;
  readonly applyThrows?: Error;
  readonly rollbackThrows?: Error;
  readonly slowApply?: Promise<void>;
}

function makeAction(spec: ActionSpec = {}): { action: TxAction; spies: ActionSpies } {
  const rollbackEvidence: JsonValue[] = [];
  const spies: ActionSpies = { validateCalls: 0, applyCalls: 0, rollbackEvidence };
  const action: TxAction = {
    kind: spec.kind ?? 'test-action',
    describe: { op: spec.kind ?? 'test-action' },
    requiresConfirmation: spec.requiresConfirmation,
    ...(spec.hasValidate === true || spec.validateThrows !== undefined
      ? {
          validate: () => {
            spies.validateCalls += 1;
            if (spec.validateThrows !== undefined) throw spec.validateThrows;
          },
        }
      : {}),
    apply: async () => {
      spies.applyCalls += 1;
      if (spec.slowApply !== undefined) await spec.slowApply;
      if (spec.applyThrows !== undefined) throw spec.applyThrows;
      return spec.evidence ?? { default: true };
    },
    rollback: async (evidence: JsonValue) => {
      rollbackEvidence.push(evidence);
      if (spec.rollbackThrows !== undefined) throw spec.rollbackThrows;
    },
  };
  return { action, spies };
}

function lastEntry(session: TxSession): { kind: string; payload: JsonValue } {
  const entries = session.getLedger().getEntries();
  const last = entries[entries.length - 1]!;
  return { kind: last.kind, payload: last.payload };
}

describe('TxSession.stage', () => {
  it('黄金：t1 + 账本 stage 条目', () => {
    const session = new TxSession();
    const { action } = makeAction({ kind: 'file-write' });
    const result = session.stage(action);
    expect(result.status).toBe('staged');
    expect(result.tx).toEqual({
      id: 't1',
      kind: 'file-write',
      describe: { op: 'file-write' },
      requiresConfirmation: false,
    });
    expect(result.abortedPreviousId).toBeNull();
    expect(session.getStaged()).toEqual(result.tx);
    expect(lastEntry(session)).toEqual({
      kind: 'stage',
      payload: {
        txId: 't1',
        actionKind: 'file-write',
        describe: { op: 'file-write' },
        requiresConfirmation: false,
      },
    });
  });

  it('validate 抛错 → denied-validation，错误落账，id 已消费（t1 拒、t2 成）', () => {
    const session = new TxSession();
    const bad = makeAction({ validateThrows: new Error('nope') });
    const result = session.stage(bad.action);
    expect(result.status).toBe('denied-validation');
    expect(result.error).toBe('nope');
    expect(bad.spies.validateCalls).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(lastEntry(session)).toEqual({
      kind: 'stage-denied',
      payload: { reason: 'validation', txId: 't1', actionKind: 'test-action', error: 'nope' },
    });
    const good = makeAction();
    const second = session.stage(good.action);
    expect(second.status).toBe('staged');
    expect(second.tx!.id).toBe('t2');
  });

  it('新提案顶替：stage-aborted superseded-by-newer（倒二条）+ 新 stage 落账（末条）', () => {
    const session = new TxSession();
    session.stage(makeAction().action);
    const second = session.stage(makeAction({ kind: 'shell' }).action);
    expect(second.status).toBe('staged');
    expect(second.abortedPreviousId).toBe('t1');
    expect(session.getStaged()!.id).toBe('t2');
    const entries = session.getLedger().getEntries();
    expect(entries[entries.length - 2]!.kind).toBe('stage-aborted');
    expect(entries[entries.length - 2]!.payload).toEqual({
      txId: 't1',
      reason: 'superseded-by-newer',
    });
    expect(lastEntry(session)).toEqual({
      kind: 'stage',
      payload: {
        txId: 't2',
        actionKind: 'shell',
        describe: { op: 'shell' },
        requiresConfirmation: false,
      },
    });
  });

  it('locked → denied-locked；kind/describe 非法 → RangeError 且不落账', () => {
    const session = new TxSession();
    session.lock();
    const denied = session.stage(makeAction().action);
    expect(denied.status).toBe('denied-locked');
    expect(lastEntry(session)).toEqual({
      kind: 'stage-denied',
      payload: { reason: 'locked', txId: 't1', actionKind: 'test-action' },
    });
    const before = session.getLedger().length;
    expect(() => session.stage({ ...makeAction().action, kind: '' })).toThrow(RangeError);
    expect(() =>
      session.stage({ ...makeAction().action, describe: undefined as unknown as JsonValue }),
    ).toThrow(RangeError);
    expect(session.getLedger().length).toBe(before);
  });
});

describe('TxSession.commit', () => {
  it('黄金：证据落账 + 已提交栈', async () => {
    const session = new TxSession();
    const { action, spies } = makeAction({ evidence: { prevContent: 'old' } });
    session.stage(action);
    const result = await session.commit();
    expect(result.status).toBe('committed');
    expect(result.tx!.evidence).toEqual({ prevContent: 'old' });
    expect(spies.applyCalls).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted().length).toBe(1);
    expect(lastEntry(session)).toEqual({
      kind: 'commit',
      payload: {
        txId: 't1',
        actionKind: 'test-action',
        evidence: { prevContent: 'old' },
      },
    });
  });

  it('确认把门：confirmation-required 落账、staged 保留，confirmed=true 后过', async () => {
    const session = new TxSession();
    const { action } = makeAction({ requiresConfirmation: true });
    session.stage(action);
    const denied = await session.commit();
    expect(denied.status).toBe('confirmation-required');
    expect(session.getStaged()).not.toBeNull();
    expect(lastEntry(session)).toEqual({
      kind: 'commit-denied',
      payload: { txId: 't1', reason: 'confirmation-required' },
    });
    const result = await session.commit(true);
    expect(result.status).toBe('committed');
  });

  it('apply 抛错 → apply-failed，错误落账，staged 清空不进已提交栈', async () => {
    const session = new TxSession();
    const { action } = makeAction({ applyThrows: new Error('disk full') });
    session.stage(action);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.error).toBe('disk full');
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted().length).toBe(0);
    expect(lastEntry(session)).toEqual({
      kind: 'commit-failed',
      payload: { txId: 't1', actionKind: 'test-action', error: 'disk full' },
    });
  });

  it('证据契约：apply 返回非 JSON → apply-failed fail-loud', async () => {
    const session = new TxSession();
    const action: TxAction = {
      kind: 'bad-evidence',
      describe: {},
      apply: async () => undefined as unknown as JsonValue,
      rollback: async () => {},
    };
    session.stage(action);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.error).toContain('JSON evidence');
    expect(lastEntry(session).kind).toBe('commit-failed');
  });

  it('no-staged 空转不落账', async () => {
    const session = new TxSession();
    const before = session.getLedger().length;
    expect((await session.commit()).status).toBe('no-staged');
    expect(session.getLedger().length).toBe(before);
  });

  it('并发把门：commit 进行中再 commit → RangeError fail-loud', async () => {
    const session = new TxSession();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { action } = makeAction({ slowApply: gate });
    session.stage(action);
    const inFlight = session.commit();
    // async 函数内同步抛错 = rejected Promise（不是同步 throw）
    await expect(session.commit()).rejects.toThrow(RangeError);
    await expect(session.rollback()).rejects.toThrow(RangeError);
    release();
    expect((await inFlight).status).toBe('committed');
  });
});

describe('TxSession.rollback', () => {
  it('LIFO 撤销 + 证据透传精确', async () => {
    const session = new TxSession();
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' } });
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' } });
    session.stage(a.action);
    await session.commit();
    session.stage(b.action);
    await session.commit();
    const result = await session.rollback();
    expect(result.status).toBe('rolled-back');
    expect(result.undone.length).toBe(1);
    expect(result.undone[0]!.id).toBe('t2');
    expect(b.spies.rollbackEvidence).toEqual([{ ev: 'B' }]);
    expect(a.spies.rollbackEvidence).toEqual([]);
    expect(session.getCommitted().map((tx) => tx.id)).toEqual(['t1']);
    expect(lastEntry(session)).toEqual({
      kind: 'revert',
      payload: { txId: 't2', actionKind: 'b', step: 1 },
    });
  });

  it('多步：rollback(2) 撤两笔，撤销序最新在前', async () => {
    const session = new TxSession();
    for (const kind of ['a', 'b', 'c']) {
      session.stage(makeAction({ kind }).action);
      await session.commit();
    }
    const result = await session.rollback(2);
    expect(result.undone.map((tx) => tx.kind)).toEqual(['c', 'b']);
    expect(session.getCommitted().map((tx) => tx.kind)).toEqual(['a']);
  });

  it('steps 钳制：rollback(99) 撤全部可用；nothing-to-rollback 不落账', async () => {
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a' }).action);
    await session.commit();
    session.stage(makeAction({ kind: 'b' }).action);
    await session.commit();
    const result = await session.rollback(99);
    expect(result.status).toBe('rolled-back');
    expect(result.undone.length).toBe(2);
    expect(session.getCommitted().length).toBe(0);
    const before = session.getLedger().length;
    expect((await session.rollback()).status).toBe('nothing-to-rollback');
    expect(session.getLedger().length).toBe(before);
  });

  it('非法 steps → RangeError', async () => {
    const session = new TxSession();
    await expect(session.rollback(0)).rejects.toThrow(RangeError);
    await expect(session.rollback(-1)).rejects.toThrow(RangeError);
    await expect(session.rollback(1.5)).rejects.toThrow(RangeError);
  });

  it('撤销失败停链：失败笔留在已提交栈可重试，账本记录精确停点', async () => {
    const session = new TxSession();
    // 真正的 flaky：第一次 rollback 抛错，之后恢复
    let broken = true;
    const flaky: TxAction = {
      kind: 'flaky',
      describe: {},
      apply: async () => ({ ev: 'flaky' }),
      rollback: async () => {
        if (broken) throw new Error('undo broken');
      },
    };
    session.stage(makeAction({ kind: 'a' }).action);
    await session.commit();
    session.stage(flaky);
    await session.commit();
    session.stage(makeAction({ kind: 'c' }).action);
    await session.commit();

    // LIFO：t3 先撤成功，t2 撤失败停链 → t2 留栈、t3 已撤
    const failed = await session.rollback(3);
    expect(failed.status).toBe('rollback-failed');
    expect(failed.failed!.id).toBe('t2');
    expect(failed.error).toBe('undo broken');
    expect(failed.undone.map((tx) => tx.id)).toEqual(['t3']);
    expect(session.getCommitted().map((tx) => tx.id)).toEqual(['t1', 't2']);
    expect(lastEntry(session)).toEqual({
      kind: 'revert-failed',
      payload: {
        txId: 't2',
        actionKind: 'flaky',
        error: 'undo broken',
        remainingSteps: 2,
      },
    });

    // 修复后重试：t2、t1 全撤
    broken = false;
    const retried = await session.rollback(3);
    expect(retried.status).toBe('rolled-back');
    expect(retried.undone.map((tx) => tx.id)).toEqual(['t2', 't1']);
    expect(session.getCommitted().length).toBe(0);
  });
});

describe('TxSession abort / lock', () => {
  it('abort：user-abort 落账；再 abort → no-staged', () => {
    const session = new TxSession();
    session.stage(makeAction().action);
    const result = session.abort();
    expect(result).toEqual({ status: 'aborted', abortedId: 't1' });
    expect(lastEntry(session)).toEqual({
      kind: 'stage-aborted',
      payload: { txId: 't1', reason: 'user-abort' },
    });
    expect(session.abort()).toEqual({ status: 'no-staged', abortedId: null });
  });

  it('lock 对齐 session 语义：阻断新 stage + abort 当前 staged（倒二条）+ lock 落账（末条）', () => {
    const session = new TxSession();
    session.stage(makeAction().action);
    session.lock();
    expect(session.isLocked()).toBe(true);
    expect(session.getStaged()).toBeNull();
    const entries = session.getLedger().getEntries();
    expect(entries[entries.length - 2]!.kind).toBe('stage-aborted');
    expect(entries[entries.length - 2]!.payload).toEqual({ txId: 't1', reason: 'locked' });
    expect(lastEntry(session)).toEqual({ kind: 'lock', payload: {} });
    expect(session.stage(makeAction().action).status).toBe('denied-locked');
    session.unlock();
    expect(session.isLocked()).toBe(false);
    expect(session.stage(makeAction().action).status).toBe('staged');
  });
});

describe('TxSession 账本集成', () => {
  it('全操作链 verifyChain ok（事故复盘：链即真相）', async () => {
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a' }).action);
    await session.commit();
    session.stage(makeAction({ kind: 'b', requiresConfirmation: true }).action);
    await session.commit();
    await session.commit(true);
    await session.rollback(1);
    session.lock();
    const verification = verifyChain(session.getLedger().getEntries());
    expect(verification).toEqual({ ok: true, firstBrokenIndex: null });
    const kinds = session
      .getLedger()
      .getEntries()
      .map((entry) => entry.kind);
    expect(kinds).toEqual([
      'stage',
      'commit',
      'stage',
      'commit-denied',
      'commit',
      'revert',
      'lock',
    ]);
  });

  it('共享账本：两会话同链交错，verifyChain ok', async () => {
    const ledger = new TxLedger();
    const one = new TxSession({ ledger });
    const two = new TxSession({ ledger });
    one.stage(makeAction({ kind: 'x' }).action);
    await one.commit();
    two.stage(makeAction({ kind: 'y' }).action);
    await two.commit();
    const entries = ledger.getEntries();
    expect(entries.map((entry) => entry.kind)).toEqual(['stage', 'commit', 'stage', 'commit']);
    expect(verifyChain(entries).ok).toBe(true);
    // 两会话各自独立 id 空间（t1 各自起算——账本 txId 会话内才有唯一性）
    expect(entries[0]!.payload).toEqual({
      txId: 't1',
      actionKind: 'x',
      describe: { op: 'x' },
      requiresConfirmation: false,
    });
    expect(entries[2]!.payload).toEqual({
      txId: 't1',
      actionKind: 'y',
      describe: { op: 'y' },
      requiresConfirmation: false,
    });
  });

  it('确定性 ×50：同脚本两会话账本逐字节一致', async () => {
    const run = async (): Promise<string> => {
      const session = new TxSession();
      session.stage(makeAction({ kind: 'a', evidence: { ev: 1 } }).action);
      await session.commit();
      session.stage(makeAction({ kind: 'b', evidence: { ev: 2 }, requiresConfirmation: true }).action);
      await session.commit();
      await session.commit(true);
      await session.rollback(1);
      session.lock();
      session.unlock();
      return JSON.stringify(session.getLedger().getEntries());
    };
    const golden = await run();
    for (let i = 0; i < 50; i++) expect(await run()).toBe(golden);
  });
});

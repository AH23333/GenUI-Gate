import type { JsonValue } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { TxLedger, verifyChain } from '../src/ledger';
import type { TxLedgerEntry } from '../src/ledger';
import { TxSession } from '../src/tx-session';
import type { AbortToken, TxAction } from '../src/types';

interface ActionSpies {
  validateCalls: number;
  applyCalls: number;
  rollbackCalls: number;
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
  /** 跨动作调用序追踪（批测试用） */
  readonly callLog?: string[];
  readonly label?: string;
}

function makeAction(spec: ActionSpec = {}): { action: TxAction; spies: ActionSpies } {
  const rollbackEvidence: JsonValue[] = [];
  const spies: ActionSpies = {
    validateCalls: 0,
    applyCalls: 0,
    rollbackCalls: 0,
    rollbackEvidence,
  };
  const label = spec.label ?? spec.kind ?? 'test-action';
  const action: TxAction = {
    kind: spec.kind ?? 'test-action',
    describe: { op: spec.kind ?? 'test-action' },
    requiresConfirmation: spec.requiresConfirmation,
    ...(spec.hasValidate === true || spec.validateThrows !== undefined
      ? {
          validate: () => {
            spies.validateCalls += 1;
            spec.callLog?.push(`validate:${label}`);
            if (spec.validateThrows !== undefined) throw spec.validateThrows;
          },
        }
      : {}),
    apply: async () => {
      spies.applyCalls += 1;
      spec.callLog?.push(`apply:${label}`);
      if (spec.slowApply !== undefined) await spec.slowApply;
      if (spec.applyThrows !== undefined) throw spec.applyThrows;
      return spec.evidence ?? { default: true };
    },
    rollback: async (evidence: JsonValue) => {
      spies.rollbackCalls += 1;
      rollbackEvidence.push(evidence);
      spec.callLog?.push(`rollback:${label}`);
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

function tailKinds(session: TxSession, count: number): string[] {
  const entries = session.getLedger().getEntries();
  return entries.slice(-count).map((entry) => entry.kind);
}

describe('hostile thrown values at transaction boundaries', () => {
  function thrownValues(): unknown[] {
    const hostileError = new Error('unused');
    Object.defineProperty(hostileError, 'message', { get() { throw new Error('message getter must not run'); } });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    return [
      { toString() { throw new Error('toString must not run'); } },
      hostileError,
      revoked.proxy,
    ];
  }

  it('compensates the applied batch prefix and clears staged after hostile thrown values', async () => {
    for (const value of thrownValues()) {
      const session = new TxSession();
      const first = makeAction({ kind: 'first' });
      const failing: TxAction = {
        ...makeAction({ kind: 'failing' }).action,
        async apply() { throw value; },
      };
      session.stageBatch([first.action, failing]);
      const result = await session.commit();
      expect(result).toMatchObject({ status: 'apply-failed', compensated: 1, orphaned: 0 });
      expect(typeof result.error).toBe('string');
      expect(first.spies.rollbackCalls).toBe(1);
      expect(session.getStaged()).toBeNull();
      expect(tailKinds(session, 2)).toEqual(['commit-failed', 'revert']);
      expect((await session.commit()).status).toBe('no-staged');
      expect(TxSession.rebuild(session.getLedger(), () => first.action).report.orphaned).toEqual([]);
    }
  });

  it('records hostile thrown values during validation and rollback without escaping', async () => {
    for (const value of thrownValues()) {
      const session = new TxSession();
      const validating: TxAction = {
        ...makeAction().action,
        validate() { throw value; },
      };
      expect(session.stage(validating).status).toBe('denied-validation');
      expect(session.stageBatch([validating]).status).toBe('denied-validation');
      let failRollback = true;
      session.stage({
        ...makeAction().action,
        async rollback() { if (failRollback) throw value; },
      });
      await session.commit();
      expect((await session.rollback()).status).toBe('rollback-failed');
      expect(lastEntry(session).kind).toBe('revert-failed');
      failRollback = false;
      expect((await session.rollback()).status).toBe('rolled-back');
    }
  });

  it('formats one hostile rollback error once for both ledger and result', async () => {
    let reads = 0;
    const target = new Error('original');
    const hostile = new Proxy(target, {
      getOwnPropertyDescriptor(object, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
        if (key === 'message' && descriptor !== undefined && 'value' in descriptor) {
          reads += 1;
          return { ...descriptor, value: 'formatted-' + reads };
        }
        return descriptor;
      },
    });
    const session = new TxSession();
    session.stage({ ...makeAction().action, async rollback() { throw hostile; } });
    await session.commit();
    const result = await session.rollback();
    const entry = lastEntry(session);
    expect(result.status).toBe('rollback-failed');
    expect(entry.kind).toBe('revert-failed');
    expect((entry.payload as { error: string }).error).toBe(result.error);
    expect(result.error).toBe('formatted-1');
    expect(reads).toBe(1);
  });
});

describe('TxSession.stage（单笔）', () => {
  it('黄金：t1 + 账本 stage 条目（unit 判别）', () => {
    const session = new TxSession();
    const { action } = makeAction({ kind: 'file-write' });
    const result = session.stage(action);
    expect(result.status).toBe('staged');
    expect(result.failedActionIndex).toBeNull();
    expect(result.tx).toEqual({
      unit: 'single',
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
        unitType: 'single',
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
    expect(result.failedActionIndex).toBeNull();
    expect(bad.spies.validateCalls).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(lastEntry(session)).toEqual({
      kind: 'stage-denied',
      payload: {
        reason: 'validation',
        txId: 't1',
        unitType: 'single',
        actionKind: 'test-action',
        error: 'nope',
      },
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
        unitType: 'single',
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
      payload: {
        reason: 'locked',
        txId: 't1',
        unitType: 'single',
        actionKind: 'test-action',
      },
    });
    const before = session.getLedger().length;
    expect(() => session.stage({ ...makeAction().action, kind: '' })).toThrow(RangeError);
    for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() => session.stage({ ...makeAction().action, kind: blank })).toThrow(RangeError);
    }
    expect(() =>
      session.stage({ ...makeAction().action, describe: undefined as unknown as JsonValue }),
    ).toThrow(RangeError);
    expect(session.getLedger().length).toBe(before);
  });
it('rejects missing or non-function action callbacks before consuming tx ids or ledger', () => {
    const session = new TxSession();
    const valid = makeAction().action;
    const { apply: _apply, ...missingApply } = valid;
    const { rollback: _rollback, ...missingRollback } = valid;
    const malformed: unknown[] = [
      { ...valid, apply: 'nope' },
      missingApply,
      { ...valid, rollback: undefined },
      missingRollback,
      { ...valid, rollback: 42 },
      { ...valid, validate: 'nope' },
      { ...valid, validate: null },
    ];
    for (const bad of malformed) {
      expect(() => session.stage(bad as TxAction)).toThrow(RangeError);
    }
    expect(session.getLedger().length).toBe(0);
    expect(session.getStaged()).toBeNull();
    expect(session.stage({ ...valid, validate: undefined } as TxAction).status).toBe('staged');
  });
});

function nestedJson(depth: number): JsonValue {
  let value: JsonValue = { leaf: true };
  for (let index = 0; index < depth; index += 1) value = { a: value };
  return value;
}

describe('TxSession ledger depth and evidence failures', () => {
  it('rejects a describe that only becomes too deep after ledger wrapping without replacing the prior stage', () => {
    const session = new TxSession();
    session.stage(makeAction({ kind: 'first' }).action);
    const deep: TxAction = { kind: 'deep', describe: nestedJson(254), apply: async () => ({ ok: true }), rollback: async () => {} };
    expect(() => session.stage(deep)).toThrow(RangeError);
    expect(session.getStaged()?.id).toBe('t1');
    expect(tailKinds(session, 2)).toEqual(['stage', 'stage-denied']);
    expect(verifyChain(session.getLedger().getEntries()).ok).toBe(true);
  });

  it('turns unrecordable batch evidence into a failed commit and compensates the applied action', async () => {
    let rollbacks = 0;
    const session = new TxSession();
    session.stageBatch([{ kind: 'deep-evidence', describe: { op: 'deep-evidence' }, apply: async () => nestedJson(252), rollback: async () => { rollbacks += 1; } }]);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(rollbacks).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted()).toEqual([]);
    expect(tailKinds(session, 3)).toEqual(['stage', 'commit-failed', 'revert']);
    expect(verifyChain(session.getLedger().getEntries()).ok).toBe(true);
  });

  it('keeps an orphan marker in the ledger when an unrecordable applied action cannot be compensated', async () => {
    const session = new TxSession();
    session.stage({
      kind: 'unrecordable-orphan',
      describe: { op: 'unrecordable-orphan' },
      apply: async () => nestedJson(253),
      rollback: async () => { throw new Error('rollback failed'); },
    });
    const result = await session.commit();
    expect(result).toMatchObject({ status: 'apply-failed', orphaned: 1 });
    const entries = session.getLedger().getEntries();
    expect(entries.map((entry) => entry.kind)).toEqual(['stage', 'commit-failed', 'revert-failed']);
    expect(entries[1]!.payload).toMatchObject({ unrecordableAction: { actionIndex: 0, actionKind: 'unrecordable-orphan' } });
    const rebuilt = TxSession.rebuild(session.getLedger(), () => { throw new Error('resolver must not run'); });
    expect(rebuilt.report.orphaned).toEqual([{ txId: 't1', actionIndex: 0, kind: 'unrecordable-orphan' }]);
  });

  it('contains evidence snapshot failures after apply and does not leave a staged transaction', async () => {
    let rollbacks = 0;
    const hostile = new Proxy({ value: true }, { getOwnPropertyDescriptor() { throw new Error('descriptor trap'); } });
    const session = new TxSession();
    session.stage({ kind: 'proxy-evidence', describe: { op: 'proxy-evidence' }, apply: async () => hostile as unknown as JsonValue, rollback: async () => { rollbacks += 1; } });
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(rollbacks).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted()).toEqual([]);
    expect(tailKinds(session, 3)).toEqual(['stage', 'commit-failed', 'revert']);
  });
});

describe('TxSession.commit（单笔）', () => {
  it('黄金：证据落账 + 已提交栈', async () => {
    const session = new TxSession();
    const { action, spies } = makeAction({ evidence: { prevContent: 'old' } });
    session.stage(action);
    const result = await session.commit();
    expect(result.status).toBe('committed');
    expect(result.compensated).toBe(0);
    expect(result.orphaned).toBe(0);
    expect(result.tx!.evidence).toEqual({ prevContent: 'old' });
    expect(spies.applyCalls).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted().length).toBe(1);
    expect(lastEntry(session)).toEqual({
      kind: 'commit',
      payload: {
        txId: 't1',
        unitType: 'single',
        actionKind: 'test-action',
        evidence: { prevContent: 'old' },
      },
    });
  });

  it('stage rejects listed action fields whose descriptors vanish instead of dropping confirmation or validate', async () => {
    const { action, spies } = makeAction({
      requiresConfirmation: true,
      validateThrows: new Error('validation should block'),
    });
    const hide = (keys: string[]): TxAction =>
      new Proxy(action, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          keys.includes(String(key)) ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      }) as unknown as TxAction;

    const session = new TxSession();
    expect(() => session.stage(hide(['requiresConfirmation']))).toThrow(
      /action\.requiresConfirmation must be an own data property/,
    );
    expect(session.getStaged()).toBeNull();

    const session2 = new TxSession();
    expect(() => session2.stage(hide(['validate']))).toThrow(
      /action\.validate must be an own data property/,
    );
    expect(session2.getStaged()).toBeNull();
    expect(spies.validateCalls).toBe(0);
    expect(spies.applyCalls).toBe(0);
  });

  it('stage and stageBatch reject non-plain actions instead of dropping inherited confirmation or validate', () => {
    let inheritedValidateCalls = 0;
    const inherited = Object.assign(
      Object.create({
        requiresConfirmation: true,
        validate: () => {
          inheritedValidateCalls += 1;
        },
      }),
      {
        kind: 'inherited-action',
        describe: { op: 'delete-all' },
        apply: async () => ({ done: true }),
        rollback: async () => {},
      },
    );
    const session = new TxSession();
    expect(() => session.stage(inherited as unknown as TxAction)).toThrow(/action must be a plain object/);
    expect(() => session.stageBatch([inherited as unknown as TxAction])).toThrow(/action must be a plain object/);
    expect(inheritedValidateCalls).toBe(0);
    expect(session.getLedger().length).toBe(0);
    expect(session.getStaged()).toBeNull();

    const unreadable = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('prototype trap');
        },
      },
    );
    expect(() => session.stage(unreadable as TxAction)).toThrow(/action must be an object/);
    expect(session.getLedger().length).toBe(0);

    let nullValidateCalls = 0;
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      kind: 'null-proto-action',
      describe: { op: 'delete-one' },
      requiresConfirmation: true,
      validate: () => {
        nullValidateCalls += 1;
      },
      apply: async () => ({ done: true }),
      rollback: async () => {},
    });
    const staged = session.stage(nullProto as unknown as TxAction);
    expect(staged.status).toBe('staged');
    expect(staged.tx?.requiresConfirmation).toBe(true);
    expect(nullValidateCalls).toBe(1);
  });

  it('stage rejects a describe record with a listed vanished descriptor before snapshotting a smaller action', async () => {
    const { action, spies } = makeAction({ requiresConfirmation: true });
    const describeTarget = {
      ...(action.describe as Record<string, unknown>),
      hidden: 'delete-all',
    };
    const describe = new Proxy(describeTarget, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'hidden' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    const hostile = { ...action, describe } as TxAction;
    const session = new TxSession();
    expect(() => session.stage(hostile)).toThrow(RangeError);
    expect(session.getStaged()).toBeNull();
    expect(spies.applyCalls).toBe(0);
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

  it('确认把门严格要求 confirmed === true：truthy 非布尔值不能绕过', async () => {
    const session = new TxSession();
    const { action } = makeAction({ requiresConfirmation: true });
    session.stage(action);
    for (const bad of ['true', 1, {}, []] as unknown[]) {
      const denied = await session.commit(bad as never);
      expect(denied.status).toBe('confirmation-required');
      expect(session.getStaged()).not.toBeNull();
    }
    const result = await session.commit(true);
    expect(result.status).toBe('committed');
  });

  it('apply 抛错 → apply-failed，commit-failed 带 failedAtIndex/appliedEvidence 落账', async () => {
    const session = new TxSession();
    const { action } = makeAction({ applyThrows: new Error('disk full') });
    session.stage(action);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.error).toBe('disk full');
    expect(result.compensated).toBe(0);
    expect(result.orphaned).toBe(0);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted().length).toBe(0);
    expect(lastEntry(session)).toEqual({
      kind: 'commit-failed',
      payload: {
        txId: 't1',
        unitType: 'single',
        failedAtIndex: 0,
        error: 'disk full',
        appliedEvidence: [],
      },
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
    expect(tailKinds(session, 2)).toEqual(['commit-failed', 'revert']);
  });

  it('证据契约：apply 返回超出账本嵌入深度的 JSON 证据 → apply-failed 且不抛错', async () => {
    const nested = (depth: number): JsonValue => {
      let value: JsonValue = 'leaf';
      for (let i = 0; i < depth; i += 1) value = { child: value };
      return value;
    };
    const session = new TxSession();
    session.stage(makeAction({ kind: 'deep-evidence', evidence: nested(256) }).action);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.error).toContain('JSON evidence');
    expect(session.getCommitted()).toHaveLength(0);
    expect(tailKinds(session, 2)).toEqual(['commit-failed', 'revert']);
    expect(session.getLedger().verify()).toEqual({ ok: true, firstBrokenIndex: null });
  });

  it('证据契约：批内后续证据超深度时先前动作仍被补偿且账本完整', async () => {
    const nested = (depth: number): JsonValue => {
      let value: JsonValue = 'leaf';
      for (let i = 0; i < depth; i += 1) value = { child: value };
      return value;
    };
    const session = new TxSession();
    const callLog: string[] = [];
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' }, label: 'a', callLog });
    const b = makeAction({ kind: 'b', evidence: nested(256), label: 'b', callLog });
    session.stageBatch([a.action, b.action]);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.compensated).toBe(2);
    expect(callLog).toEqual(['apply:a', 'apply:b', 'rollback:b', 'rollback:a']);
    expect(session.getCommitted()).toHaveLength(0);
    expect(session.getLedger().verify()).toEqual({ ok: true, firstBrokenIndex: null });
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

  it('并发把门：commit 挂起期间 stage/stageBatch/abort/lock/unlock 一律 RangeError，账本可重建', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new TxSession();
    session.stage(makeAction({ kind: 'slow', slowApply: gate }).action);
    const committing = session.commit();
    for (const attempt of [
      () => session.stage(makeAction({ kind: 'other' }).action),
      () => session.stageBatch([makeAction({ kind: 'other' }).action]),
      () => session.abort(),
      () => session.lock(),
      () => session.unlock(),
    ]) {
      expect(attempt).toThrow(RangeError);
      expect(attempt).toThrow(/single-writer/);
    }
    release();
    expect((await committing).status).toBe('committed');
    // 交错 stage 曾让新 staged 被静默清空、账本出现 stage-aborted(t1)→stage(t2)→commit(t1) 而无法重建
    expect(session.getStaged()).toBeNull();
    const rebuilt = TxSession.rebuild(session.getLedger(), (kind) => makeAction({ kind }).action);
    expect(rebuilt.report.liveUnits).toBe(1);
    expect(rebuilt.report.nextTxId).toBe('t2');
  });
});

describe('TxSession.rollback（单笔）', () => {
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
    expect(result.failedActionIndex).toBeNull();
    expect(result.undone.length).toBe(1);
    expect(result.undone[0]!.id).toBe('t2');
    expect(b.spies.rollbackEvidence).toEqual([{ ev: 'B' }]);
    expect(a.spies.rollbackEvidence).toEqual([]);
    expect(session.getCommitted().map((tx) => tx.id)).toEqual(['t1']);
    expect(lastEntry(session)).toEqual({
      kind: 'revert',
      payload: {
        txId: 't2',
        unitType: 'single',
        actionKind: 'b',
        actionIndex: 0,
        step: 1,
      },
    });
  });

  it('多步：rollback(2) 撤两笔，撤销序最新在前', async () => {
    const session = new TxSession();
    for (const kind of ['a', 'b', 'c']) {
      session.stage(makeAction({ kind }).action);
      await session.commit();
    }
    const result = await session.rollback(2);
    const kindsOf = (units: readonly { unit: string; kind?: string }[]): string[] =>
      units.map((tx) => (tx.unit === 'single' ? tx.kind ?? '' : tx.unit));
    expect(kindsOf(result.undone)).toEqual(['c', 'b']);
    expect(kindsOf(session.getCommitted())).toEqual(['a']);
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
    await expect(session.rollback(Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow(RangeError);
    await expect(session.rollback(1e30)).rejects.toThrow(RangeError);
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
    expect(failed.failedActionIndex).toBe(0);
    expect(failed.error).toBe('undo broken');
    expect(failed.undone.map((tx) => tx.id)).toEqual(['t3']);
    expect(session.getCommitted().map((tx) => tx.id)).toEqual(['t1', 't2']);
    expect(lastEntry(session)).toEqual({
      kind: 'revert-failed',
      payload: {
        txId: 't2',
        unitType: 'single',
        actionKind: 'flaky',
        actionIndex: 0,
        error: 'undo broken',
        remainingActions: 1,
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

describe('TxSession.stageBatch（切片 3：all-or-nothing）', () => {
  it('黄金：unit=batch + 账本 stage 条目（actions 判别）', () => {
    const session = new TxSession();
    const a = makeAction({ kind: 'file-write' });
    const b = makeAction({ kind: 'shell' });
    const result = session.stageBatch([a.action, b.action]);
    expect(result.status).toBe('staged');
    expect(result.error).toBeNull();
    expect(result.failedActionIndex).toBeNull();
    expect(result.abortedPreviousId).toBeNull();
    expect(result.tx).toEqual({
      unit: 'batch',
      id: 't1',
      actions: [
        { kind: 'file-write', describe: { op: 'file-write' } },
        { kind: 'shell', describe: { op: 'shell' } },
      ],
      requiresConfirmation: false,
    });
    expect(session.getStaged()).toEqual(result.tx);
    expect(lastEntry(session)).toEqual({
      kind: 'stage',
      payload: {
        txId: 't1',
        unitType: 'batch',
        actions: [
          { actionKind: 'file-write', describe: { op: 'file-write' } },
          { actionKind: 'shell', describe: { op: 'shell' } },
        ],
        requiresConfirmation: false,
      },
    });
  });

  it('requiresConfirmation = 任一动作要求即整批要求', () => {
    const session = new TxSession();
    const plain = makeAction({ kind: 'a' });
    const guarded = makeAction({ kind: 'b', requiresConfirmation: true });
    const result = session.stageBatch([plain.action, guarded.action]);
    expect(result.status).toBe('staged');
    expect(result.tx!.requiresConfirmation).toBe(true);
  });

  it('逐动作校验：第 3 个抛错 → denied-validation + failedActionIndex=2，整批拒绝，id 已消费', () => {
    const session = new TxSession();
    const good1 = makeAction({ kind: 'a', hasValidate: true });
    const good2 = makeAction({ kind: 'b', hasValidate: true });
    const bad = makeAction({ kind: 'bad', validateThrows: new Error('nope') });
    const result = session.stageBatch([good1.action, good2.action, bad.action]);
    expect(result.status).toBe('denied-validation');
    expect(result.error).toBe('nope');
    expect(result.failedActionIndex).toBe(2);
    expect(result.tx).toBeNull();
    expect(good1.spies.validateCalls).toBe(1);
    expect(good2.spies.validateCalls).toBe(1);
    expect(bad.spies.validateCalls).toBe(1);
    expect(session.getStaged()).toBeNull();
    expect(lastEntry(session)).toEqual({
      kind: 'stage-denied',
      payload: {
        reason: 'validation',
        txId: 't1',
        unitType: 'batch',
        failedActionIndex: 2,
        actionKind: 'bad',
        error: 'nope',
      },
    });
    // id 已消费：下一批 t2
    const next = session.stageBatch([makeAction({ kind: 'ok' }).action]);
    expect(next.status).toBe('staged');
    expect(next.tx!.id).toBe('t2');
  });

  it('空批 / 空动作 kind → RangeError 且不落账', () => {
    const session = new TxSession();
    expect(() => session.stageBatch([])).toThrow(RangeError);
    const malformed = makeAction();
    expect(() => session.stageBatch([{ ...malformed.action, kind: '' }])).toThrow(RangeError);
    for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() => session.stageBatch([{ ...malformed.action, kind: blank }])).toThrow(RangeError);
    }
    expect(() => session.stage(null as unknown as TxAction)).toThrow(RangeError);
    expect(() => session.stageBatch([null as unknown as TxAction])).toThrow(RangeError);
    expect(session.getLedger().length).toBe(0);
  });

  it('stageBatch snapshots action arrays via data descriptors without running accessors', () => {
    const session = new TxSession();
    const source = [makeAction({ kind: 'a' }).action];
    let reads = 0;
    const accessor = source as unknown as TxAction[];
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return source[0];
      },
    });
    expect(() => session.stageBatch(accessor)).toThrow(RangeError);
    expect(reads).toBe(0);
    const descriptorTrap = new Proxy(source, {
      getOwnPropertyDescriptor() {
        throw new Error('descriptor boom');
      },
    });
    expect(() => session.stageBatch(descriptorTrap)).toThrow(RangeError);
    expect(session.getLedger().length).toBe(0);
    expect(session.getStaged()).toBeNull();
  });

  it('stageBatch rejects sparse action arrays without scanning every index', () => {
    const session = new TxSession();
    const target = new Array(1_000_000);
    let descriptorCalls = 0;
    const sparse = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return undefined;
        }
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect(() => session.stageBatch(sparse as unknown as TxAction[])).toThrow(/must not be sparse/);
    expect(descriptorCalls).toBe(0);
    expect(session.getLedger().length).toBe(0);
  });

  it('stageBatch rejects action arrays carrying extra named or symbol properties', () => {
    const session = new TxSession();
    for (const enumerable of [true, false]) {
      const actions = [makeAction({ kind: 'a' }).action];
      Object.defineProperty(actions, 'extra', { value: 'ignored', enumerable, configurable: true });
      expect(() => session.stageBatch(actions)).toThrow(RangeError);
    }
    const symbolActions = [makeAction({ kind: 'a' }).action];
    (symbolActions as unknown as Record<symbol, string>)[Symbol('extra')] = 'ignored';
    expect(() => session.stageBatch(symbolActions)).toThrow(RangeError);
    expect(session.getLedger().length).toBe(0);
    expect(session.getStaged()).toBeNull();
    expect(session.stageBatch([makeAction({ kind: 'ok' }).action]).status).toBe('staged');
  });

  it('locked → denied-locked 带 actionCount；lock 顶替 staged 批', () => {
    const session = new TxSession();
    const staged = session.stageBatch([
      makeAction({ kind: 'a' }).action,
      makeAction({ kind: 'b' }).action,
    ]);
    expect(staged.status).toBe('staged');
    session.lock();
    expect(session.getStaged()).toBeNull();
    const entries = session.getLedger().getEntries();
    expect(entries[entries.length - 2]!.payload).toEqual({
      txId: 't1',
      reason: 'locked',
    });
    const denied = session.stageBatch([
      makeAction({ kind: 'x' }).action,
      makeAction({ kind: 'y' }).action,
      makeAction({ kind: 'z' }).action,
    ]);
    expect(denied.status).toBe('denied-locked');
    expect(denied.failedActionIndex).toBeNull();
    expect(lastEntry(session)).toEqual({
      kind: 'stage-denied',
      payload: {
        reason: 'locked',
        txId: 't2',
        unitType: 'batch',
        actionCount: 3,
      },
    });
  });

  it('顶替语义跨单元类型：批顶替单、单顶替批', () => {
    const session = new TxSession();
    session.stage(makeAction({ kind: 'solo' }).action);
    const batch = session.stageBatch([makeAction({ kind: 'a' }).action]);
    expect(batch.status).toBe('staged');
    expect(batch.abortedPreviousId).toBe('t1');
    const single = session.stage(makeAction({ kind: 'solo2' }).action);
    expect(single.status).toBe('staged');
    expect(single.abortedPreviousId).toBe('t2');
    expect(session.getStaged()!.unit).toBe('single');
  });
});

describe('TxSession.commit（批）', () => {
  it('黄金：顺序 apply + 逐动作证据数组 + 账本 commit 条目', async () => {
    const session = new TxSession();
    const callLog: string[] = [];
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' }, label: 'a', callLog });
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' }, label: 'b', callLog });
    session.stageBatch([a.action, b.action]);
    const result = await session.commit();
    expect(result.status).toBe('committed');
    expect(result.error).toBeNull();
    expect(result.compensated).toBe(0);
    expect(result.orphaned).toBe(0);
    expect(result.tx).toEqual({
      unit: 'batch',
      id: 't1',
      actions: [
        { kind: 'a', describe: { op: 'a' } },
        { kind: 'b', describe: { op: 'b' } },
      ],
      requiresConfirmation: false,
      evidence: [{ ev: 'A' }, { ev: 'B' }],
    });
    expect(callLog).toEqual(['apply:a', 'apply:b']);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted().length).toBe(1);
    expect(session.getCommitted()[0]!.unit).toBe('batch');
    expect(lastEntry(session)).toEqual({
      kind: 'commit',
      payload: {
        txId: 't1',
        unitType: 'batch',
        actions: [
          { actionKind: 'a', evidence: { ev: 'A' } },
          { actionKind: 'b', evidence: { ev: 'B' } },
        ],
      },
    });
  });

  it('all-or-nothing：第 3 动作失败 → 已应用前缀逆序自动补偿，compensated=2 orphaned=0', async () => {
    const session = new TxSession();
    const callLog: string[] = [];
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' }, label: 'a', callLog });
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' }, label: 'b', callLog });
    const c = makeAction({
      kind: 'c',
      label: 'c',
      callLog,
      applyThrows: new Error('disk full'),
    });
    session.stageBatch([a.action, b.action, c.action]);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.error).toBe('disk full');
    expect(result.compensated).toBe(2);
    expect(result.orphaned).toBe(0);
    expect(result.tx).toBeNull();
    // 前缀逆序：b 先撤、a 后撤，证据精确
    expect(callLog).toEqual(['apply:a', 'apply:b', 'apply:c', 'rollback:b', 'rollback:a']);
    expect(b.spies.rollbackEvidence).toEqual([{ ev: 'B' }]);
    expect(a.spies.rollbackEvidence).toEqual([{ ev: 'A' }]);
    expect(c.spies.rollbackCalls).toBe(0);
    expect(session.getStaged()).toBeNull();
    expect(session.getCommitted().length).toBe(0);
    // 时间序诚实：commit-failed 先落账，再补偿条目
    expect(tailKinds(session, 3)).toEqual(['commit-failed', 'revert', 'revert']);
    const entries = session.getLedger().getEntries();
    expect(entries[entries.length - 3]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      failedAtIndex: 2,
      error: 'disk full',
      appliedEvidence: [{ ev: 'A' }, { ev: 'B' }],
    });
    expect(entries[entries.length - 2]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      actionKind: 'b',
      actionIndex: 1,
      reason: 'commit-atomic',
      step: 1,
    });
    expect(entries[entries.length - 1]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      actionKind: 'a',
      actionIndex: 0,
      reason: 'commit-atomic',
      step: 2,
    });
  });

  it('补偿失败 → 孤儿计数 + 账本留证：compensated=1 orphaned=1，补偿链在此停', async () => {
    const session = new TxSession();
    const callLog: string[] = [];
    const a = makeAction({
      kind: 'a',
      evidence: { ev: 'A' },
      label: 'a',
      callLog,
      rollbackThrows: new Error('undo broken'),
    });
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' }, label: 'b', callLog });
    const c = makeAction({
      kind: 'c',
      label: 'c',
      callLog,
      applyThrows: new Error('disk full'),
    });
    session.stageBatch([a.action, b.action, c.action]);
    const result = await session.commit();
    expect(result.status).toBe('apply-failed');
    expect(result.compensated).toBe(1);
    expect(result.orphaned).toBe(1);
    // b 撤成功，a 撤失败即停（停链纪律，同撤销失败停链）
    expect(callLog).toEqual(['apply:a', 'apply:b', 'apply:c', 'rollback:b', 'rollback:a']);
    expect(b.spies.rollbackEvidence).toEqual([{ ev: 'B' }]);
    expect(a.spies.rollbackEvidence).toEqual([{ ev: 'A' }]);
    expect(tailKinds(session, 3)).toEqual(['commit-failed', 'revert', 'revert-failed']);
    const entries = session.getLedger().getEntries();
    // 孤儿取证材料：commit-failed 携带 appliedEvidence，宿主可据此人工恢复
    expect(entries[entries.length - 3]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      failedAtIndex: 2,
      error: 'disk full',
      appliedEvidence: [{ ev: 'A' }, { ev: 'B' }],
    });
    expect(entries[entries.length - 2]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      actionKind: 'b',
      actionIndex: 1,
      reason: 'commit-atomic',
      step: 1,
    });
    expect(entries[entries.length - 1]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      actionKind: 'a',
      actionIndex: 0,
      error: 'undo broken',
      reason: 'commit-atomic',
    });
  });

  it('批确认把门：任一动作要求确认 → confirmation-required，confirmed=true 后整批过', async () => {
    const session = new TxSession();
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' } });
    const b = makeAction({ kind: 'b', requiresConfirmation: true });
    session.stageBatch([a.action, b.action]);
    const denied = await session.commit();
    expect(denied.status).toBe('confirmation-required');
    expect(a.spies.applyCalls).toBe(0);
    expect(session.getStaged()).not.toBeNull();
    expect(lastEntry(session)).toEqual({
      kind: 'commit-denied',
      payload: { txId: 't1', reason: 'confirmation-required' },
    });
    const result = await session.commit(true);
    expect(result.status).toBe('committed');
    expect(a.spies.applyCalls).toBe(1);
  });
});

describe('TxSession.rollback（批）', () => {
  it('批撤销：动作逆序、证据精确、单元出栈', async () => {
    const session = new TxSession();
    const callLog: string[] = [];
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' }, label: 'a', callLog });
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' }, label: 'b', callLog });
    session.stageBatch([a.action, b.action]);
    await session.commit();
    const result = await session.rollback();
    expect(result.status).toBe('rolled-back');
    expect(result.failed).toBeNull();
    expect(result.failedActionIndex).toBeNull();
    expect(result.undone.length).toBe(1);
    expect(result.undone[0]!.id).toBe('t1');
    expect(callLog).toEqual(['apply:a', 'apply:b', 'rollback:b', 'rollback:a']);
    expect(b.spies.rollbackEvidence).toEqual([{ ev: 'B' }]);
    expect(a.spies.rollbackEvidence).toEqual([{ ev: 'A' }]);
    expect(session.getCommitted().length).toBe(0);
    expect(lastEntry(session)).toEqual({
      kind: 'revert',
      payload: {
        txId: 't1',
        unitType: 'batch',
        actionKind: 'a',
        actionIndex: 0,
        step: 2,
      },
    });
  });

  it('批撤销失败留栈可重试且跳过已补偿动作（不要求宿主补偿幂等）', async () => {
    const session = new TxSession();
    const callLog: string[] = [];
    // a 的撤销 flaky：第一次抛错，之后恢复
    let broken = true;
    const a: TxAction = {
      kind: 'a',
      describe: { op: 'a' },
      apply: async () => {
        callLog.push('apply:a');
        return { ev: 'A' };
      },
      rollback: async () => {
        callLog.push('rollback:a');
        if (broken) throw new Error('undo broken');
      },
    };
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' }, label: 'b', callLog });
    session.stageBatch([a, b.action]);
    await session.commit();

    // 逆序：b 撤成功，a 撤失败 → 单元留栈
    const failed = await session.rollback();
    expect(failed.status).toBe('rollback-failed');
    expect(failed.failed!.id).toBe('t1');
    expect(failed.failedActionIndex).toBe(0);
    expect(failed.error).toBe('undo broken');
    expect(callLog).toEqual(['apply:a', 'apply:b', 'rollback:b', 'rollback:a']);
    expect(session.getCommitted().length).toBe(1);
    expect(lastEntry(session)).toEqual({
      kind: 'revert-failed',
      payload: {
        txId: 't1',
        unitType: 'batch',
        actionKind: 'a',
        actionIndex: 0,
        error: 'undo broken',
        remainingActions: 1,
        remainingSteps: 1,
      },
    });

    // 修复后重试：跳过已补偿的 b（不再调 b 的 rollback），只补 a，单元出栈
    broken = false;
    const retried = await session.rollback();
    expect(retried.status).toBe('rolled-back');
    expect(retried.undone.map((tx) => tx.id)).toEqual(['t1']);
    expect(callLog).toEqual([
      'apply:a',
      'apply:b',
      'rollback:b',
      'rollback:a',
      'rollback:a',
    ]);
    expect(b.spies.rollbackCalls).toBe(1);
    expect(session.getCommitted().length).toBe(0);
  });

  it('混合栈 LIFO：单笔与批交错，rollback(2) 先批后单', async () => {
    const session = new TxSession();
    const callLog: string[] = [];
    const solo = makeAction({ kind: 'solo', evidence: { ev: 'S' }, label: 'solo', callLog });
    const a = makeAction({ kind: 'a', evidence: { ev: 'A' }, label: 'a', callLog });
    const b = makeAction({ kind: 'b', evidence: { ev: 'B' }, label: 'b', callLog });
    session.stage(solo.action);
    await session.commit();
    session.stageBatch([a.action, b.action]);
    await session.commit();
    const result = await session.rollback(2);
    expect(result.status).toBe('rolled-back');
    expect(result.undone.map((tx) => tx.unit)).toEqual(['batch', 'single']);
    expect(callLog).toEqual([
      'apply:solo',
      'apply:a',
      'apply:b',
      'rollback:b',
      'rollback:a',
      'rollback:solo',
    ]);
    expect(session.getCommitted().length).toBe(0);
    expect(tailKinds(session, 3)).toEqual(['revert', 'revert', 'revert']);
    expect(lastEntry(session)).toEqual({
      kind: 'revert',
      payload: {
        txId: 't1',
        unitType: 'single',
        actionKind: 'solo',
        actionIndex: 0,
        step: 1,
      },
    });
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

  it('批全流程 verifyChain ok + kinds 序列', async () => {
    const session = new TxSession();
    session.stageBatch([makeAction({ kind: 'a' }).action, makeAction({ kind: 'b' }).action]);
    await session.commit();
    await session.rollback(1);
    const kinds = session
      .getLedger()
      .getEntries()
      .map((entry) => entry.kind);
    expect(kinds).toEqual(['stage', 'commit', 'revert', 'revert']);
    expect(verifyChain(session.getLedger().getEntries())).toEqual({
      ok: true,
      firstBrokenIndex: null,
    });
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
      unitType: 'single',
      actionKind: 'x',
      describe: { op: 'x' },
      requiresConfirmation: false,
    });
    expect(entries[2]!.payload).toEqual({
      txId: 't1',
      unitType: 'single',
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

  it('批确定性 ×50：含原子补偿路径，账本逐字节一致', async () => {
    const run = async (): Promise<string> => {
      const session = new TxSession();
      session.stageBatch([
        makeAction({ kind: 'a', evidence: { ev: 'A' } }).action,
        makeAction({ kind: 'b', evidence: { ev: 'B' } }).action,
        makeAction({ kind: 'c', applyThrows: new Error('disk full') }).action,
      ]);
      await session.commit();
      session.stageBatch([makeAction({ kind: 'ok', evidence: { ev: 1 } }).action]);
      await session.commit();
      await session.rollback(1);
      return JSON.stringify(session.getLedger().getEntries());
    };
    const golden = await run();
    for (let i = 0; i < 50; i++) expect(await run()).toBe(golden);
  });
});

describe('TxSession 跨重启（切片 4：账本续链，KAN-040）', () => {
  it('重启模拟：session B 从 A 的落盘链续——取证连续 + kinds 序 + 事务状态不复活', async () => {
    const ledgerA = new TxLedger();
    const sessionA = new TxSession({ ledger: ledgerA });
    sessionA.stage(makeAction({ kind: 'file-write', evidence: { prev: 'old' } }).action);
    await sessionA.commit();
    // 「落盘」：序列化 → 反序列化 → fromEntries 收养（进程重启模拟）
    const disk = JSON.stringify(ledgerA.getEntries());
    const restored = TxLedger.fromEntries(JSON.parse(disk) as TxLedgerEntry[]);
    const sessionB = new TxSession({ ledger: restored });
    const staged = sessionB.stage(makeAction({ kind: 'shell', evidence: { out: 'ok' } }).action);
    expect(staged.status).toBe('staged');
    // txId 会话内唯一——重启后重新起算（歧义由链上下文消解：位置即身份）
    expect(staged.tx!.id).toBe('t1');
    const result = await sessionB.commit();
    expect(result.status).toBe('committed');
    // 跨重启连续：4 条链 kinds 序拼接；seq/prevHash 接续；A 的证据照常在链
    const entries = restored.getEntries();
    expect(entries.map((entry) => entry.kind)).toEqual(['stage', 'commit', 'stage', 'commit']);
    expect(entries[2]!.seq).toBe(3);
    expect(entries[2]!.prevHash).toBe(entries[1]!.hash);
    expect(entries[1]!.payload).toEqual({
      txId: 't1',
      unitType: 'single',
      actionKind: 'file-write',
      evidence: { prev: 'old' },
    });
    expect(verifyChain(entries)).toEqual({ ok: true, firstBrokenIndex: null });
    // 恢复语义 = 取证连续，不是状态复活：A 的已提交事务不在 B 的栈上
    expect(sessionB.getCommitted().map((tx) => tx.id)).toEqual(['t1']);
    const rollback = await sessionB.rollback(2);
    expect(rollback.status).toBe('rolled-back');
    // 只撤 B 自己的 t1（钳制）；A 的 t1 补偿需活着的动作实现——不在 B 栈上
    expect(rollback.undone.length).toBe(1);
    expect(rollback.undone[0]!.unit).toBe('single');
    expect(rollback.undone[0]!.unit === 'single' ? rollback.undone[0]!.kind : '').toBe('shell');
  });

  it('重启确定性 ×50：同脚本两阶段重启续链字节一致（B 含批路径）', async () => {
    const run = async (): Promise<string> => {
      const ledgerA = new TxLedger();
      const sessionA = new TxSession({ ledger: ledgerA });
      sessionA.stage(makeAction({ kind: 'file-write', evidence: { prev: 'x' } }).action);
      await sessionA.commit();
      const disk = JSON.stringify(ledgerA.getEntries());
      const restored = TxLedger.fromEntries(JSON.parse(disk) as TxLedgerEntry[]);
      const sessionB = new TxSession({ ledger: restored });
      sessionB.stageBatch([makeAction({ kind: 'shell', evidence: { out: 1 } }).action]);
      await sessionB.commit();
      await sessionB.rollback(1);
      return JSON.stringify(restored.getEntries());
    };
    const golden = await run();
    for (let i = 0; i < 50; i++) expect(await run()).toBe(golden);
  });
});

describe('TxSession.registerInflight（切片 5：in-flight 取消，KAN-041）', () => {
  function makeAbortToken(callLog: string[], label: string): AbortToken {
    return {
      abort: () => {
        callLog.push(`abort:${label}`);
      },
    };
  }

  it('黄金：注册 → 回滚先取消 token 再补偿；计数入结果与 revert 条目', async () => {
    const callLog: string[] = [];
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a', evidence: { ev: 'A' }, callLog, label: 'a' }).action);
    const committed = await session.commit();
    expect(committed.status).toBe('committed');
    const token = makeAbortToken(callLog, 'poll');
    session.registerInflight('t1', token);

    const result = await session.rollback();
    expect(result.status).toBe('rolled-back');
    expect(result.cancelledInflight).toBe(1);
    // 回滚执行序（session §10 对齐）：取消 inflight 在补偿之前
    expect(callLog).toEqual(['apply:a', 'abort:poll', 'rollback:a']);
    // revert 条目携带取消计数（>0 才携带——0 时字段缺席，既有黄金零漂移）
    expect(lastEntry(session)).toEqual({
      kind: 'revert',
      payload: {
        txId: 't1',
        unitType: 'single',
        actionKind: 'a',
        actionIndex: 0,
        step: 1,
        cancelledInflight: 1,
      },
    });
  });

  it('多 token 全取消，计数 = token 数', async () => {
    const callLog: string[] = [];
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a', callLog }).action);
    await session.commit();
    session.registerInflight('t1', makeAbortToken(callLog, 'one'));
    session.registerInflight('t1', makeAbortToken(callLog, 'two'));
    const result = await session.rollback();
    expect(result.cancelledInflight).toBe(2);
    expect(callLog).toEqual(['apply:a', 'abort:one', 'abort:two', 'rollback:a']);
  });

  it('未注册 token 的回滚：cancelledInflight = 0，revert 条目不携带该字段', async () => {
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a' }).action);
    await session.commit();
    const result = await session.rollback();
    expect(result.cancelledInflight).toBe(0);
    expect(lastEntry(session)).toEqual({
      kind: 'revert',
      payload: { txId: 't1', unitType: 'single', actionKind: 'a', actionIndex: 0, step: 1 },
    });
  });

  it('邻近单元隔离：撤 t2 不动 t1 的 token；撤 t1 才取消', async () => {
    const callLog: string[] = [];
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a', callLog, label: 'a' }).action);
    await session.commit();
    session.stage(makeAction({ kind: 'b', callLog, label: 'b' }).action);
    await session.commit();
    session.registerInflight('t1', makeAbortToken(callLog, 't1-poll'));

    const first = await session.rollback(1); // 只撤 t2
    expect(first.status).toBe('rolled-back');
    expect(first.cancelledInflight).toBe(0);
    expect(callLog).toEqual(['apply:a', 'apply:b', 'rollback:b']); // t1 的 token 未动

    const second = await session.rollback(1); // 撤 t1
    expect(second.cancelledInflight).toBe(1);
    expect(callLog).toEqual(['apply:a', 'apply:b', 'rollback:b', 'abort:t1-poll', 'rollback:a']);
  });

  it('批单元：token 在全部逐动作补偿之前取消；每条 revert 条目携带计数', async () => {
    const callLog: string[] = [];
    const session = new TxSession();
    session.stageBatch([
      makeAction({ kind: 'a', callLog, label: 'a' }).action,
      makeAction({ kind: 'b', callLog, label: 'b' }).action,
    ]);
    await session.commit();
    session.registerInflight('t1', makeAbortToken(callLog, 'batch-poll'));

    const result = await session.rollback();
    expect(result.cancelledInflight).toBe(1);
    expect(callLog).toEqual(['apply:a', 'apply:b', 'abort:batch-poll', 'rollback:b', 'rollback:a']);
    const entries = session.getLedger().getEntries();
    const reverts = entries.filter((entry) => entry.kind === 'revert');
    expect(reverts.length).toBe(2);
    expect(reverts[0]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      actionKind: 'b',
      actionIndex: 1,
      step: 1,
      cancelledInflight: 1,
    });
    expect(reverts[1]!.payload).toEqual({
      txId: 't1',
      unitType: 'batch',
      actionKind: 'a',
      actionIndex: 0,
      step: 2,
      cancelledInflight: 1,
    });
  });

  it('撤销失败停链：token 已取消（计数入结果与 revert-failed 条目）；重试不重复取消', async () => {
    const callLog: string[] = [];
    let broken = true;
    const flaky: TxAction = {
      kind: 'b',
      describe: { op: 'b' },
      apply: async () => {
        callLog.push('apply:b');
        return { ok: true };
      },
      rollback: async () => {
        callLog.push('rollback:b');
        if (broken) {
          broken = false;
          throw new Error('undo stuck');
        }
      },
    };
    const session = new TxSession();
    session.stageBatch([makeAction({ kind: 'a', callLog, label: 'a' }).action, flaky]);
    await session.commit();
    session.registerInflight('t1', makeAbortToken(callLog, 'poll'));

    const failed = await session.rollback();
    expect(failed.status).toBe('rollback-failed');
    expect(failed.cancelledInflight).toBe(1);
    expect(lastEntry(session)).toEqual({
      kind: 'revert-failed',
      payload: {
        txId: 't1',
        unitType: 'batch',
        actionKind: 'b',
        actionIndex: 1,
        error: 'undo stuck',
        remainingActions: 2,
        remainingSteps: 1,
        cancelledInflight: 1,
      },
    });

    const retried = await session.rollback(); // 重试：b 恢复，只补未补偿
    expect(retried.status).toBe('rolled-back');
    expect(retried.cancelledInflight).toBe(0); // token 已在首次尝试取消，不重复
    expect(callLog).toEqual([
      'apply:a',
      'apply:b',
      'abort:poll',
      'rollback:b',
      'rollback:b',
      'rollback:a',
    ]);
  });

  it('未知 / staged / 已回滚的 txId 一律 RangeError fail-loud', async () => {
    const session = new TxSession();
    const token = makeAbortToken([], 'x');
    expect(() => session.registerInflight('t9', token)).toThrow(RangeError);
    expect(() => session.registerInflight('t9', token)).toThrow(/no committed transaction with id t9/);
    // 非法 txId 形状（typed 调用方打不进，防御面钉死）
    expect(() => session.registerInflight(undefined as unknown as string, token)).toThrow(RangeError);
    expect(() => session.registerInflight('', token)).toThrow(RangeError);

    session.stage(makeAction({ kind: 'a' }).action);
    // staged 尚未上已提交栈：只有活着的已提交单元才能注册（其副作用才可追溯）
    expect(() => session.registerInflight('t1', token)).toThrow(RangeError);
    await session.commit();
    session.registerInflight('t1', token); // committed：注册合法
    await session.rollback();
    expect(() => session.registerInflight('t1', token)).toThrow(RangeError); // 已回滚出栈
  });

  it('token 缺 abort() → RangeError（session 同款把门）', async () => {
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a' }).action);
    await session.commit();
    expect(() => session.registerInflight('t1', {} as AbortToken)).toThrow(RangeError);
    expect(() => session.registerInflight('t1', {} as AbortToken)).toThrow(
      /inflight token must expose an abort\(\) function/,
    );
    expect(() => session.registerInflight('t1', null as unknown as AbortToken)).toThrow(RangeError);
    expect(() => session.registerInflight('t1', undefined as unknown as AbortToken)).toThrow(RangeError);
    expect(() => session.registerInflight('t1', 42 as unknown as AbortToken)).toThrow(RangeError);
  });

  it('reads inflight token.abort via descriptor-safe lookup without running getters', async () => {
    let reads = 0;
    const session = new TxSession();
    session.stage(makeAction({ kind: 'a' }).action);
    await session.commit();

    const accessorToken: Record<string, unknown> = {};
    Object.defineProperty(accessorToken, 'abort', {
      enumerable: true,
      get() {
        reads += 1;
        return () => {};
      },
    });
    expect(() => session.registerInflight('t1', accessorToken as unknown as AbortToken)).toThrow(RangeError);

    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, 'abort', {
      enumerable: true,
      get() {
        reads += 1;
        return () => {};
      },
    });
    expect(() =>
      session.registerInflight('t1', Object.create(proto) as unknown as AbortToken),
    ).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => session.registerInflight('t1', revoked as unknown as AbortToken)).toThrow(RangeError);
    expect(reads).toBe(0);

    const controller = new AbortController();
    const callLog: string[] = [];
    session.registerInflight('t1', controller as unknown as AbortToken);
    session.registerInflight('t1', makeAbortToken(callLog, 'ok'));
    const result = await session.rollback();
    expect(result.status).toBe('rolled-back');
    expect(result.cancelledInflight).toBe(2);
    expect(controller.signal.aborted).toBe(true);
    expect(callLog).toContain('abort:ok');
  });

  it('commit 进行中注册 → RangeError（单写者把门延伸到注册面）', async () => {
    let release!: (value: void) => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new TxSession();
    session.stage(makeAction({ kind: 'slow', slowApply: gate }).action);
    const committing = session.commit(); // mutating = true，apply 挂起
    const token = makeAbortToken([], 'x');
    expect(() => session.registerInflight('t1', token)).toThrow(RangeError);
    expect(() => session.registerInflight('t1', token)).toThrow(/single-writer/);
    release();
    const result = await committing;
    expect(result.status).toBe('committed');
    // commit 完成后注册合法（单元已上已提交栈）
    session.registerInflight('t1', token);
  });

  it('nothing-to-rollback 携 cancelledInflight: 0', async () => {
    const session = new TxSession();
    const result = await session.rollback();
    expect(result.status).toBe('nothing-to-rollback');
    expect(result.cancelledInflight).toBe(0);
  });

  it('确定性 ×50：含 inflight 注册与取消的账本逐字节一致', async () => {
    const run = async (): Promise<string> => {
      const session = new TxSession();
      session.stage(makeAction({ kind: 'a', evidence: { ev: 'A' } }).action);
      await session.commit();
      session.registerInflight('t1', makeAbortToken([], 'one'));
      session.registerInflight('t1', makeAbortToken([], 'two'));
      session.stageBatch([makeAction({ kind: 'b', evidence: { ev: 'B' } }).action]);
      await session.commit();
      await session.rollback(2);
      return JSON.stringify(session.getLedger().getEntries());
    };
    const golden = await run();
    for (let i = 0; i < 50; i++) expect(await run()).toBe(golden);
  });

  it('throwing abort() on one inflight token does not block rollback compensation', async () => {
    const calls: string[] = [];
    const { action } = makeAction({ kind: 'a', callLog: calls, label: 'a' });
    const session = new TxSession();
    session.stage(action);
    await session.commit();
    const throwing: AbortToken = {
      abort() {
        calls.push('abort:throwing');
        throw new Error('abort failed');
      },
    };
    const healthy: AbortToken = {
      abort() {
        calls.push('abort:healthy');
      },
    };
    session.registerInflight('t1', throwing);
    session.registerInflight('t1', healthy);
    const result = await session.rollback();
    expect(result.status).toBe('rolled-back');
    expect(result.cancelledInflight).toBe(2);
    expect(calls).toEqual(['apply:a', 'abort:throwing', 'abort:healthy', 'rollback:a']);
    expect((await session.rollback()).status).toBe('nothing-to-rollback');
  });
});

describe('TxSession JSON snapshots', () => {
  it('stage and commit ignore hidden non-enumerable toJSON getters', async () => {
    let reads = 0;
    const describe = { op: 'deploy' } as Record<string, unknown>;
    Object.defineProperty(describe, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        throw new Error('hidden toJSON getter must not run');
      },
    });
    const evidence = { ok: true } as Record<string, unknown>;
    Object.defineProperty(evidence, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        throw new Error('hidden toJSON getter must not run');
      },
    });
    const action: TxAction = {
      kind: 'deploy',
      describe: describe as JsonValue,
      apply: async () => evidence as JsonValue,
      rollback: async () => {},
    };
    const session = new TxSession();
    const staged = session.stage(action);
    expect(staged.status).toBe('staged');
    expect(reads).toBe(0);
    expect((staged.tx as { describe: unknown }).describe).toEqual({ op: 'deploy' });
    const committed = await session.commit();
    expect(committed.status).toBe('committed');
    expect(reads).toBe(0);
    expect(committed.tx!.evidence).toEqual({ ok: true });
  });

  it('snapshots a stateful action describe once instead of validating then cloning a second view', () => {
    const small = { op: 'ok' };
    const bad = { op: () => 1 };
    let ownKeysCalls = 0;
    const stateful = new Proxy(small, {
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
    const action = { ...makeAction({ kind: 'op' }).action, describe: stateful as never };
    const session = new TxSession();
    const staged = session.stage(action);
    expect(staged.status).toBe('staged');
    // cloneJsonValue now enumerates object ownKeys in a single view.
    expect(ownKeysCalls).toBe(1);
    const stagedUnit = session.getStaged() as unknown as { describe: Record<string, unknown> };
    expect(stagedUnit.describe).toEqual(small);
  });

  it('snapshots stateful apply evidence once instead of validating then cloning a second view', async () => {
    const small = { ok: true };
    const bad = { bad: () => 1 };
    let ownKeysCalls = 0;
    const stateful = new Proxy(small, {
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
    const session = new TxSession();
    session.stage({
      kind: 'op',
      describe: { op: 'op' },
      apply: async () => stateful as never,
      rollback: async () => {},
    } as never);
    const result = await session.commit();
    expect(result.status).toBe('committed');
    // cloneJsonValue now enumerates object ownKeys in a single view.
    expect(ownKeysCalls).toBe(1);
    expect(result.tx!.evidence).toEqual(small);
  });

  it('stage reads action fields via own data descriptors without running accessors', () => {
    let reads = 0;
    const action = makeAction({ kind: 'deploy' }).action as unknown as Record<string, unknown>;
    Object.defineProperty(action, 'kind', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 'deploy';
      },
    });
    const session = new TxSession();
    expect(() => session.stage(action as unknown as TxAction)).toThrow(RangeError);
    expect(() => session.stageBatch([action as unknown as TxAction])).toThrow(RangeError);
    expect(reads).toBe(0);

    const revocable = Proxy.revocable(makeAction({ kind: 'deploy' }).action, {});
    revocable.revoke();
    expect(() => session.stage(revocable.proxy as unknown as TxAction)).toThrow(RangeError);
    expect(() => session.stageBatch([revocable.proxy as unknown as TxAction])).toThrow(RangeError);
    expect(session.getLedger().length).toBe(0);
  });

  it('stage rejects unknown action keys including hidden non-enumerable typos', () => {
    const { action } = makeAction({ kind: 'deploy' });
    const raw = action as unknown as Record<string, unknown>;
    raw['requiresConiration'] = true;
    const session = new TxSession();
    expect(() => session.stage(action)).toThrow(/unknown key "requiresConiration"/);
    expect(() => session.stageBatch([action])).toThrow(/unknown key "requiresConiration"/);
    expect(session.getLedger().length).toBe(0);

    const { action: hiddenAction } = makeAction({ kind: 'deploy' });
    const hiddenRaw = hiddenAction as unknown as Record<string, unknown>;
    Object.defineProperty(hiddenRaw, 'requiresConiration', {
      value: true,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    expect(() => session.stage(hiddenAction)).toThrow(/unknown key "requiresConiration"/);
    expect(() => session.stageBatch([hiddenAction])).toThrow(/unknown key "requiresConiration"/);
    expect(session.getLedger().length).toBe(0);
  });

  it('stage rejects action objects carrying symbol own keys', () => {
    const { action } = makeAction({ kind: 'deploy' });
    (action as unknown as Record<PropertyKey, unknown>)[Symbol('extra')] = true;
    const session = new TxSession();
    expect(() => session.stage(action)).toThrow(/unknown key "Symbol\(extra\)"/);
    expect(() => session.stageBatch([action])).toThrow(/unknown key "Symbol\(extra\)"/);
    expect(session.getLedger().length).toBe(0);
  });

  it('stage rejects non-boolean requiresConfirmation instead of coercing to false', () => {
    const { action } = makeAction({ kind: 'deploy' });
    (action as unknown as Record<string, unknown>)['requiresConfirmation'] = 'yes';
    const session = new TxSession();
    expect(() => session.stage(action)).toThrow(/requiresConfirmation must be a boolean/);
    expect(() => session.stageBatch([action])).toThrow(/requiresConfirmation must be a boolean/);
    expect(session.getLedger().length).toBe(0);

    const { action: hiddenAction } = makeAction({ kind: 'deploy' });
    Object.defineProperty(hiddenAction, 'requiresConfirmation', {
      value: 'yes',
      enumerable: false,
      writable: true,
      configurable: true,
    });
    expect(() => session.stage(hiddenAction)).toThrow(/requiresConfirmation must be a boolean/);
    expect(session.getLedger().length).toBe(0);
  });
});

describe('TxSession exposed staged units are immutable snapshots', () => {
  it('staged unit cannot be mutated to bypass the confirmation gate', async () => {
    const { action, spies } = makeAction({ kind: 'deploy', requiresConfirmation: true });
    const session = new TxSession();
    const result = session.stage(action);
    expect(result.status).toBe('staged');
    const staged = session.getStaged()!;
    expect(Object.isFrozen(staged)).toBe(true);
    expect(Object.isFrozen(result.tx)).toBe(true);
    expect(() => {
      (staged as { requiresConfirmation: boolean }).requiresConfirmation = false;
    }).toThrow(TypeError);
    expect(() => {
      (result.tx as { requiresConfirmation: boolean }).requiresConfirmation = false;
    }).toThrow(TypeError);
    const denied = await session.commit();
    expect(denied.status).toBe('confirmation-required');
    expect(spies.applyCalls).toBe(0);
    expect((await session.commit(true)).status).toBe('committed');
  });

  it('caller mutation of describe after stage cannot alter the staged unit', () => {
    const describe = { nested: { value: 'original' } };
    const action: TxAction = { ...makeAction({ kind: 'deploy' }).action, describe };
    const session = new TxSession();
    session.stage(action);
    describe.nested.value = 'mutated';
    const staged = session.getStaged() as unknown as { describe: { nested: { value: string } } };
    expect(staged.describe.nested.value).toBe('original');
  });

  it('batch staged unit is frozen including action entries', () => {
    const session = new TxSession();
    const { action } = makeAction({ kind: 'a', requiresConfirmation: true });
    const result = session.stageBatch([action]);
    expect(result.status).toBe('staged');
    const staged = session.getStaged() as unknown as { actions: { kind: string }[] };
    expect(Object.isFrozen(staged)).toBe(true);
    expect(Object.isFrozen(staged.actions)).toBe(true);
    expect(Object.isFrozen(staged.actions[0])).toBe(true);
    expect(() => {
      staged.actions[0]!.kind = 'tampered';
    }).toThrow(TypeError);
  });

  it('committed units and evidence are frozen snapshots owned by the session', async () => {
    const evidence = { nested: { ok: true } };
    const { action, spies } = makeAction({ kind: 'deploy', evidence });
    const session = new TxSession();
    session.stage(action);
    const committed = await session.commit();
    expect(committed.status).toBe('committed');
    evidence.nested.ok = false;
    const unit = session.getCommitted()[0]!;
    expect(Object.isFrozen(unit)).toBe(true);
    expect(Object.isFrozen(committed.tx)).toBe(true);
    expect((unit as unknown as { evidence: { nested: { ok: boolean } } }).evidence).toEqual({
      nested: { ok: true },
    });
    expect(() => {
      (unit as unknown as { id: string }).id = 't9';
    }).toThrow(TypeError);
    expect(() => {
      (unit as unknown as { evidence: { nested: { ok: boolean } } }).evidence.nested.ok = false;
    }).toThrow(TypeError);
    expect(verifyChain(session.getLedger().getEntries())).toEqual({ ok: true, firstBrokenIndex: null });
    const rolled = await session.rollback();
    expect(rolled.status).toBe('rolled-back');
    expect(spies.rollbackCalls).toBe(1);
    expect(spies.rollbackEvidence[0]).toEqual({ nested: { ok: true } });
    expect(verifyChain(session.getLedger().getEntries())).toEqual({ ok: true, firstBrokenIndex: null });
  });
it('rejects non-enumerable unknown constructor option keys', () => {
    const ledger = new TxLedger();
    const hiddenOptions = { ledger } as Record<string, unknown>;
    Object.defineProperty(hiddenOptions, 'ledgr', { value: new TxLedger(), enumerable: false });
    expect(() => new TxSession(hiddenOptions as unknown as { ledger?: TxLedger })).toThrow(/unknown key "ledgr"/);
  });

  it('rejects symbol own constructor option keys', () => {
    const options: Record<PropertyKey, unknown> = { ledger: new TxLedger() };
    options[Symbol('extra')] = true;
    expect(() => new TxSession(options as unknown as { ledger?: TxLedger })).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );
  });
});

describe('TxSession constructor hostile descriptors', () => {
  it('reads options.ledger via own data descriptor without running getters', () => {
    let reads = 0;
    const ledgerGetter: Record<string, unknown> = {};
    Object.defineProperty(ledgerGetter, 'ledger', {
      enumerable: true,
      get() {
        reads += 1;
        return new TxLedger();
      },
    });
    expect(() => new TxSession(ledgerGetter as unknown as { ledger?: TxLedger })).toThrow(RangeError);
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => new TxSession(revoked as unknown as { ledger?: TxLedger })).toThrow(RangeError);
    expect(reads).toBe(0);
    const ledger = new TxLedger();
    expect(new TxSession({ ledger }).getLedger()).toBe(ledger);
  });

  it('rejects options.ledger listed in ownKeys whose descriptor vanishes instead of creating a private ledger', () => {
    const vanishing = new Proxy(
      {},
      {
        ownKeys: () => ['ledger'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(() => new TxSession(vanishing as never)).toThrow(/options\.ledger must be an own data property/);
    const ledger = new TxLedger();
    expect(new TxSession({ ledger }).getLedger()).toBe(ledger);
    expect(new TxSession({ ledger: undefined }).getLedger()).toBeInstanceOf(TxLedger);
  });

  it('rejects invalid ledger options instead of silently creating a fresh ledger', () => {
    for (const ledger of [null, 0, 42, 'ledger', [], {}, { append() {} }]) {
      expect(
        () => new TxSession({ ledger: ledger as unknown as TxLedger }),
        `ledger=${String(ledger)}`,
      ).toThrow(RangeError);
    }
    const defaulted = new TxSession({ ledger: undefined });
    expect(defaulted.getLedger()).toBeInstanceOf(TxLedger);
  });

  it('rejects unknown constructor options and array options', () => {
    // "ledgr" (typo) used to be ignored: the session silently created a private
    // ledger instead of writing into the injected shared forensic ledger.
    const ledger = new TxLedger();
    expect(() => new TxSession({ ledgr: ledger } as unknown as { ledger?: TxLedger })).toThrow(RangeError);
    expect(() => new TxSession({ ledger, extra: true } as unknown as { ledger?: TxLedger })).toThrow(RangeError);
    expect(() => new TxSession([] as unknown as { ledger?: TxLedger })).toThrow(RangeError);
  });

  it('rejects non-plain constructor options instead of silently creating a private ledger', () => {
    const ledger = new TxLedger();
    expect(() => new TxSession(new Date() as unknown as { ledger?: TxLedger })).toThrow(/must be a plain object/);
    const inherited = Object.create({ ledger }) as Record<string, unknown>;
    expect(() => new TxSession(inherited as never)).toThrow(/must be a plain object/);
    const ownOnCustomProto = Object.create(
      { ledger },
      { ledger: { value: ledger, enumerable: true, configurable: true, writable: true } },
    ) as Record<string, unknown>;
    expect(() => new TxSession(ownOnCustomProto as never)).toThrow(/must be a plain object/);
    const hostileProto = new Proxy({}, {
      getPrototypeOf(): never {
        throw new Error('proto trap');
      },
    });
    expect(() => new TxSession(hostileProto as never)).toThrow(/TxSession options must be an object/);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['ledger'] = ledger;
    expect(new TxSession(nullProto as never).getLedger()).toBe(ledger);
  });
});

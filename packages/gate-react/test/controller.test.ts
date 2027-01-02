import { gate } from '@genui/gate';
import type { GateResult, VerdictAction } from '@genui/gate';
import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { PendingFrameQueue, ProposalSession, SessionMetrics } from '@genui/session';
import type { ArbitrationRequest, MetricsSnapshot } from '@genui/session';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { GateSurfaceController } from '../src/controller';
import type { GateSurfaceOptions, SurfaceState } from '../src/controller';

function node(id: string, slots: Record<string, IRNode[]> = {}): IRNode {
  return { id, type: 'Panel', props: { text: id }, slots };
}

function mkGate(ir: IRNode, verdict: VerdictAction = 'pass'): GateResult {
  return { ir, verdict, trace: [] };
}

/** 帧 payload = {n, verdict}；「帧 → IR + gate」的解析契约由宿主实现，测试用确定性桩 */
function specEvaluate(payload: JsonValue): GateResult {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return mkGate(node('invalid'), 'block');
  }
  const { n, verdict } = payload;
  if (typeof n !== 'number' || typeof verdict !== 'string') {
    return mkGate(node('invalid'), 'block');
  }
  if (verdict !== 'pass' && verdict !== 'transform' && verdict !== 'requireApproval' && verdict !== 'block') {
    return mkGate(node('invalid'), 'block');
  }
  return mkGate(node(`n${n}`), verdict);
}

function frame(n: number, verdict: VerdictAction): JsonObject {
  return { n, verdict };
}

interface Wired {
  controller: GateSurfaceController;
  session: ProposalSession;
  metrics: SessionMetrics;
}

function wired(autoCommit = false, arbitration?: ArbitrationRequest): Wired {
  const metrics = new SessionMetrics();
  const session = new ProposalSession({ onEvent: metrics.onEvent });
  const controller = new GateSurfaceController({
    zone: 'main',
    session,
    evaluate: specEvaluate,
    autoCommit,
    arbitration,
  });
  return { controller, session, metrics };
}

describe('constructor', () => {
  it('非法参数 fail-fast', () => {
    const session = new ProposalSession();
    const base: GateSurfaceOptions = { zone: 'main', session, evaluate: specEvaluate };
    expect(() => new GateSurfaceController(Object.assign({}, base, { zone: '' }))).toThrow(RangeError);
    expect(() => new GateSurfaceController(Object.assign({}, base, { evaluate: 42 }))).toThrow(TypeError);
    expect(() => new GateSurfaceController(Object.assign({}, base, { session: { stage: 1, commit: 2 } }))).toThrow(
      TypeError,
    );
    for (const bad of [null, undefined, 42, 'session']) {
      expect(() => new GateSurfaceController(Object.assign({}, base, { session: bad }))).toThrow(
        'session must be a ProposalSession',
      );
    }
    expect(() => new GateSurfaceController(null as unknown as GateSurfaceOptions)).toThrow('options must be an object');
  });

  it('rejects blank and reserved zones instead of relying on the session to fail later', () => {
    const session = {
      stage: () => ({ status: 'denied-blocked', proposal: null }),
      commit: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abort: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', restoredId: null }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    };
    const base = { session: session as unknown as ProposalSession, evaluate: specEvaluate };
    for (const zone of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() => new GateSurfaceController({ ...base, zone }), JSON.stringify(zone)).toThrow(
        'zone must be a non-empty string',
      );
    }
    for (const zone of ['*', ' * ', '\t*\n', '\u00a0*\u2003']) {
      expect(() => new GateSurfaceController({ ...base, zone }), JSON.stringify(zone)).toThrow(
        'zone "*" is reserved for the global aggregate report',
      );
    }
    const ok = new GateSurfaceController({ ...base, zone: 'main' });
    expect(ok.getSnapshot().zone).toBe('main');
  });
  it('rejects a null queue instead of silently creating a fresh one', () => {
    const session = new ProposalSession();
    const base: GateSurfaceOptions = { zone: 'main', session, evaluate: specEvaluate };
    expect(() =>
      new GateSurfaceController(Object.assign({}, base, { queue: null as unknown as PendingFrameQueue })),
    ).toThrow(TypeError);
    expect(() =>
      new GateSurfaceController(Object.assign({}, base, { queue: undefined as unknown as PendingFrameQueue })),
    ).not.toThrow();
  });
  it('validates arbitration and autoCommit options and snapshots arbitration', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    for (const bad of [null, 42, 'auto', []]) {
      expect(() =>
        new GateSurfaceController(Object.assign({}, base, { arbitration: bad as unknown as ArbitrationRequest })),
      ).toThrow(RangeError);
    }
    for (const bad of ['yes', null, 1]) {
      expect(() =>
        new GateSurfaceController(Object.assign({}, base, { autoCommit: bad as unknown as boolean })),
      ).toThrow(TypeError);
    }
    let reads = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'platformPolicy', {
      enumerable: true,
      get() {
        reads += 1;
        return 'auto';
      },
    });
    expect(() =>
      new GateSurfaceController(Object.assign({}, base, { arbitration: hostile as unknown as ArbitrationRequest })),
    ).toThrow(RangeError);
    expect(reads).toBe(0);

    const mutable: { platformPolicy?: 'auto' | 'user-confirm' } = { platformPolicy: 'auto' };
    const controller = new GateSurfaceController(Object.assign({}, base, { arbitration: mutable }));
    mutable.platformPolicy = 'user-confirm';
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    expect(controller.getSnapshot().staged).not.toBeNull();
    expect(controller.getSnapshot().staged?.confirmation).toBe('auto');
  });

  it('rejects invalid arbitration policy values at construction', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    for (const key of ['userPreference', 'platformPolicy', 'agentRequest'] as const) {
      for (const bad of ['yes', '', 'never ', 1, null, true]) {
        expect(() =>
          new GateSurfaceController(
            Object.assign({}, base, { arbitration: { [key]: bad } as unknown as ArbitrationRequest }),
          ),
        ).toThrow(RangeError);
      }
    }
  });

  it('rejects unknown option keys and unknown arbitration keys instead of ignoring them', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    // "autoComit" / "zoneName" typos used to be ignored: the controller silently
    // stayed in manual-confirm mode on the default zone.
    expect(() => new GateSurfaceController(Object.assign({}, base, { autoComit: true }))).toThrow(RangeError);
    expect(() => new GateSurfaceController(Object.assign({}, base, { zoneName: 'panel' }))).toThrow(RangeError);
    // "userPrefernce" (typo) used to be dropped, so the platform policy applied.
    expect(() =>
      new GateSurfaceController(
        Object.assign({}, base, { arbitration: { userPrefernce: 'never' } as unknown as ArbitrationRequest }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      new GateSurfaceController(
        Object.assign({}, base, { arbitration: { platformPolicy: 'auto', extra: true } as unknown as ArbitrationRequest }),
      ),
    ).toThrow(RangeError);
  });

  it('rejects non-enumerable unknown option and arbitration keys', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    const hiddenOptions: Record<string, unknown> = { ...base };
    Object.defineProperty(hiddenOptions, 'autoComit', { value: true, enumerable: false });
    expect(() => new GateSurfaceController(hiddenOptions as unknown as GateSurfaceOptions)).toThrow(
      /unknown key "autoComit"/,
    );
    const hiddenArbitration: Record<string, unknown> = { platformPolicy: 'auto' };
    Object.defineProperty(hiddenArbitration, 'userPrefernce', { value: 'never', enumerable: false });
    expect(
      () =>
        new GateSurfaceController({
          ...base,
          arbitration: hiddenArbitration as unknown as ArbitrationRequest,
        }),
    ).toThrow(/unknown key "userPrefernce"/);
  });

  it('rejects symbol own keys on controller options and arbitration', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    const symbolicOptions: Record<PropertyKey, unknown> = { ...base };
    symbolicOptions[Symbol('extra')] = true;
    expect(
      () => new GateSurfaceController(symbolicOptions as unknown as GateSurfaceOptions),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
    const symbolicArbitration: Record<PropertyKey, unknown> = { platformPolicy: 'auto' };
    symbolicArbitration[Symbol('extra')] = true;
    expect(
      () =>
        new GateSurfaceController({
          ...base,
          arbitration: symbolicArbitration as unknown as ArbitrationRequest,
        }),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('rejects array options instead of reading named fields off an array', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    const arrayOptions = Object.assign([], base);
    expect(() => new GateSurfaceController(arrayOptions as unknown as GateSurfaceOptions)).toThrow(TypeError);
  });

  it('rejects non-plain controller options and arbitration instead of dropping inherited policies', () => {
    const session = new ProposalSession();
    const base = { zone: 'main', session, evaluate: specEvaluate };
    const inheritedArbitration = Object.create({ platformPolicy: 'auto' }) as ArbitrationRequest;
    expect(() => new GateSurfaceController({ ...base, arbitration: inheritedArbitration })).toThrow(
      /arbitration must be a plain object/,
    );
    const dateArbitration = Object.assign(new Date(), { platformPolicy: 'auto' });
    expect(() =>
      new GateSurfaceController({ ...base, arbitration: dateArbitration as never }),
    ).toThrow(/arbitration must be a plain object/);
    const hostileArbitration = new Proxy(
      { platformPolicy: 'auto' },
      {
        getPrototypeOf(): never {
          throw new Error('arbitration proto trap');
        },
      },
    );
    expect(() =>
      new GateSurfaceController({ ...base, arbitration: hostileArbitration as never }),
    ).toThrow(/arbitration must be an object/);

    const inheritedOptions = Object.assign(
      Object.create({ autoCommit: true, arbitration: { platformPolicy: 'auto' } }),
      base,
    ) as GateSurfaceOptions;
    expect(() => new GateSurfaceController(inheritedOptions)).toThrow(/options must be a plain object/);
    expect(() => new GateSurfaceController(new Date() as never)).toThrow(/options must be a plain object/);
    const hostileOptions = new Proxy(
      { ...base },
      {
        getPrototypeOf(): never {
          throw new Error('options proto trap');
        },
      },
    );
    expect(() => new GateSurfaceController(hostileOptions as never)).toThrow(RangeError);

    const nullProtoOptions = Object.assign(Object.create(null), base) as GateSurfaceOptions;
    const nullProtoArbitration = Object.assign(Object.create(null), {
      platformPolicy: 'auto',
    }) as ArbitrationRequest;
    const controller = new GateSurfaceController({
      ...nullProtoOptions,
      arbitration: nullProtoArbitration,
    });
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    expect(controller.getSnapshot().staged?.confirmation).toBe('auto');
  });

  it('rejects option keys listed in ownKeys whose descriptors vanish instead of dropping autoCommit or arbitration', () => {
    const session = new ProposalSession();
    const target = { zone: 'main', session, evaluate: specEvaluate };
    const vanishingAutoCommit = new Proxy(target, {
      ownKeys: (value) => [...Reflect.ownKeys(value), 'autoCommit'],
      getOwnPropertyDescriptor: (value, key) =>
        key === 'autoCommit' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() => new GateSurfaceController(vanishingAutoCommit as never)).toThrow(
      /options\.autoCommit must be an own data property/,
    );
    const vanishingArbitration = new Proxy(
      {},
      {
        ownKeys: () => ['platformPolicy'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(
      () =>
        new GateSurfaceController({
          ...target,
          arbitration: vanishingArbitration as never,
        }),
    ).toThrow(/arbitration\.platformPolicy must be an own data property/);
    expect(
      new GateSurfaceController({ ...target, arbitration: { platformPolicy: 'auto' } }).getSnapshot().zone,
    ).toBe('main');
  });

  it('reads options and session methods via descriptors without running getters', () => {
    let reads = 0;
    const session = new ProposalSession();
    const optionGetter: Record<string, unknown> = { session, evaluate: specEvaluate };
    Object.defineProperty(optionGetter, 'zone', {
      enumerable: true,
      get() {
        reads += 1;
        return 'main';
      },
    });
    expect(() => new GateSurfaceController(optionGetter as unknown as GateSurfaceOptions)).toThrow(RangeError);
    const hostileProto = Object.create(ProposalSession.prototype);
    Object.defineProperty(hostileProto, 'stage', {
      get() {
        reads += 1;
        return session.stage;
      },
    });
    const hostileSession = Object.create(hostileProto);
    expect(() => new GateSurfaceController({ zone: 'main', session: hostileSession, evaluate: specEvaluate })).toThrow(
      RangeError,
    );
    const optionSession: Record<string, unknown> = { zone: 'main', evaluate: specEvaluate };
    Object.defineProperty(optionSession, 'session', {
      enumerable: true,
      get() {
        reads += 1;
        return session;
      },
    });
    expect(() => new GateSurfaceController(optionSession as unknown as GateSurfaceOptions)).toThrow(RangeError);
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(
      () => new GateSurfaceController({ zone: 'main', session: revoked as unknown as ProposalSession, evaluate: specEvaluate }),
    ).toThrow(RangeError);
    expect(reads).toBe(0);
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });
    expect(controller.getSnapshot().zone).toBe('main');
  });

  it('snapshots queue methods and metrics via descriptors without running getters', () => {
    let reads = 0;
    const session = new ProposalSession();
    const baseQueue = new PendingFrameQueue();
    const hostileProto = Object.create(PendingFrameQueue.prototype);
    for (const name of ['ingest', 'takeOldest', 'clear'] as const) {
      Object.defineProperty(hostileProto, name, {
        get() {
          reads += 1;
          return baseQueue[name];
        },
      });
    }
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: Object.create(hostileProto) as PendingFrameQueue,
        }),
    ).toThrow(RangeError);

    const hostileMetric = Object.create(PendingFrameQueue.prototype) as PendingFrameQueue;
    Object.defineProperty(hostileMetric, 'frameCount', {
      get() {
        reads += 1;
        return 0;
      },
    });
    expect(
      () => new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate, queue: hostileMetric }),
    ).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable(baseQueue, {});
    revoke();
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: revoked as unknown as PendingFrameQueue,
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: {} as unknown as PendingFrameQueue,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: 42 as unknown as PendingFrameQueue,
        }),
    ).toThrow(TypeError);
    const ownDataMetric = Object.create(PendingFrameQueue.prototype, { frameCount: { value: 0 } });
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: ownDataMetric as PendingFrameQueue,
        }),
    ).toThrow(TypeError);
    const dataMetricProto = Object.create(PendingFrameQueue.prototype);
    Object.defineProperty(dataMetricProto, 'frameCount', { value: 0 });
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: Object.create(dataMetricProto) as PendingFrameQueue,
        }),
    ).toThrow(TypeError);
    const getterlessMetricProto = Object.create(PendingFrameQueue.prototype);
    Object.defineProperty(getterlessMetricProto, 'frameCount', { get: undefined });
    expect(
      () =>
        new GateSurfaceController({
          zone: 'main',
          session,
          evaluate: specEvaluate,
          queue: Object.create(getterlessMetricProto) as PendingFrameQueue,
        }),
    ).toThrow(RangeError);
    const metricBoom = new Proxy(baseQueue, {
      getOwnPropertyDescriptor(target, property) {
        if (property === 'frameCount') throw new Error('frameCount boom');
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    expect(
      () => new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate, queue: metricBoom }),
    ).toThrow(RangeError);
    const optionsBoom = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('options boom');
        },
      },
    );
    expect(
      () => new GateSurfaceController(optionsBoom as unknown as GateSurfaceOptions),
    ).toThrow(RangeError);
    expect(reads).toBe(0);

    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate, queue: baseQueue });
    expect(controller.ingestFrame(frame(1, 'pass')).status).toBe('queued');
    expect(controller.getSnapshot().queueFrames).toBe(1);
    expect(controller.processQueue()).toBe(1);
    controller.clearQueue();
    expect(controller.getSnapshot().queueFrames).toBe(0);
  });
  it('rejects malformed queue metrics instead of exposing them in controller snapshots (KAN-657)', () => {
    const session = new ProposalSession();
    const makeQueue = (frameCount: unknown, resyncRequired: unknown): PendingFrameQueue => {
      const proto = Object.create(PendingFrameQueue.prototype);
      Object.defineProperty(proto, 'frameCount', { get: () => frameCount });
      Object.defineProperty(proto, 'resyncRequired', { get: () => resyncRequired });
      return Object.create(proto) as PendingFrameQueue;
    };
    for (const [count, resync] of [
      [-1, false],
      [1.5, false],
      [Number.NaN, false],
      [0, 'yes'],
      [0, 1],
    ] as const) {
      expect(
        () =>
          new GateSurfaceController({
            zone: 'main',
            session,
            evaluate: specEvaluate,
            queue: makeQueue(count, resync),
          }),
        `${String(count)}/${String(resync)}`,
      ).toThrow(RangeError);
    }
  });

  it('rejects malformed queue.ingest results instead of returning them to callers (KAN-664)', () => {
    const session = new ProposalSession();
    const makeQueue = (ingestResult: unknown): PendingFrameQueue => {
      const proto = Object.create(PendingFrameQueue.prototype);
      Object.defineProperty(proto, 'frameCount', { get: () => 0 });
      Object.defineProperty(proto, 'resyncRequired', { get: () => false });
      const queue = Object.create(proto) as PendingFrameQueue;
      Object.assign(queue, {
        ingest: () => ingestResult,
        takeOldest: () => null,
        clear: () => undefined,
      });
      return queue;
    };
    const base = {
      status: 'queued',
      frameBytes: 4,
      queueFrames: 1,
      queueBytes: 4,
      dropped: 0,
      resync: false,
    };
    for (const malformed of [
      null,
      [],
      new Date(),
      { ...base, status: 'bogus' },
      { ...base, frameBytes: -1 },
      { ...base, queueFrames: 1.5 },
      { ...base, queueBytes: Number.NaN },
      { ...base, dropped: -1 },
      { ...base, resync: 'no' },
      { ...base, extra: true },
      { ...base, status: 'overflow', resync: false },
      { ...base, status: 'dropped-invalid', frameBytes: 9 },
      (() => {
        const accessor = { ...base };
        Object.defineProperty(accessor, 'frameBytes', { enumerable: true, get: () => 4 });
        return accessor;
      })(),
    ]) {
      const controller = new GateSurfaceController({
        zone: 'main',
        session,
        evaluate: specEvaluate,
        queue: makeQueue(malformed),
      });
      expect(() => controller.ingestFrame(frame(1, 'pass'))).toThrow(RangeError);
    }
    const good = { ...base, status: 'overflow', dropped: 2, resync: true, queueFrames: 1 };
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: specEvaluate,
      queue: makeQueue(good),
    });
    expect(controller.ingestFrame(frame(1, 'pass'))).toEqual(good);
  });

  it('rejects malformed commit/abort/revert results instead of returning forged statuses (KAN-665)', () => {
    const malformed = {
      commit: { status: 'committed', proposal: null, supersededId: null },
      abort: { status: 'aborted', abortedId: '   ' },
      revert: { status: 'reverted', snapshot: null, revertedProposalId: null, cancelledInflight: -1 },
    };
    const session = {
      stage: () => ({ status: 'denied-blocked' }),
      commit: () => malformed.commit,
      abort: () => malformed.abort,
      revert: () => malformed.revert,
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });
    expect(() => controller.confirm()).toThrow(RangeError);
    expect(() => controller.abortPreview()).toThrow(RangeError);
    expect(() => controller.revert(1)).toThrow(RangeError);

    const accessorResult = { status: 'aborted', abortedId: 'p1' };
    Object.defineProperty(accessorResult, 'status', { enumerable: true, get: () => 'aborted' });
    const hostileSession = {
      ...session,
      abort: () => accessorResult,
    } as unknown as ProposalSession;
    const hostile = new GateSurfaceController({ zone: 'main', session: hostileSession, evaluate: specEvaluate });
    expect(() => hostile.abortPreview()).toThrow(RangeError);

    let autoCommitCalls = 0;
    const autoSession = {
      ...session,
      stage: () => ({ status: 'staged', proposal: { verdict: 'pass', irPrime: node('n2') } }),
      commit: () => {
        autoCommitCalls += 1;
        return { status: 'committed', proposal: null, supersededId: null };
      },
    } as unknown as ProposalSession;
    const auto = new GateSurfaceController({
      zone: 'main',
      session: autoSession,
      evaluate: specEvaluate,
      autoCommit: true,
    });
    auto.ingestFrame(frame(1, 'pass'));
    expect(auto.processQueue()).toBe(1);
    expect(autoCommitCalls).toBe(1);
    expect(auto.getSnapshot().denied?.reason).toBe('gate-error');
    expect(auto.getSnapshot().denied?.message).toContain('confirm result');
  });

  it('初始快照字段 + 引用稳定', () => {
    const { controller } = wired();
    const state = controller.getSnapshot();
    expect(state.zone).toBe('main');
    expect(state.applied).toBeNull();
    expect(state.staged).toBeNull();
    expect(state.denied).toBeNull();
    expect(state.locked).toBe(false);
    expect(state.queueFrames).toBe(0);
    expect(state.resyncRequired).toBe(false);
    expect(controller.getSnapshot()).toBe(state);
  });
});

describe('帧管线（takeOldest + stage 消费点，v2 §5.2）', () => {
  it('ingest + processQueue：staged 为最新帧（单写者 supersede），队列清空', () => {
    const { controller, metrics } = wired();
    controller.ingestFrame(frame(1, 'pass'));
    controller.ingestFrame(frame(2, 'pass'));
    expect(controller.getSnapshot().queueFrames).toBe(2);
    expect(controller.processQueue()).toBe(2);
    const state = controller.getSnapshot();
    expect(state.queueFrames).toBe(0);
    expect(state.staged?.irPrime.id).toBe('n2');
    const kinds = metrics.snapshot().eventLog.map((entry) => entry.event.kind);
    expect(kinds).toEqual(['staged', 'staged-aborted', 'staged']);
  });

  it('空队列 processQueue 为 no-op，快照引用不变', () => {
    const { controller } = wired();
    const before = controller.getSnapshot();
    expect(controller.processQueue()).toBe(0);
    expect(controller.getSnapshot()).toBe(before);
  });

  it('block → denied，不产生 staged', () => {
    const { controller, metrics } = wired();
    controller.ingestFrame(frame(1, 'block'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.staged).toBeNull();
    expect(state.denied).toEqual({ reason: 'blocked', message: 'Proposal blocked by gate' });
    expect(metrics.snapshot().eventLog.some((entry) => entry.event.kind === 'stage-denied')).toBe(true);
  });

  it('user-lock 拒绝，unlock 后恢复', () => {
    const { controller } = wired();
    controller.lock();
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    expect(controller.getSnapshot().denied).toEqual({
      reason: 'user-lock',
      message: 'Zone is locked by user',
    });
    controller.unlock();
    controller.ingestFrame(frame(2, 'pass'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.denied).toBeNull();
    expect(state.staged?.irPrime.id).toBe('n2');
  });

  it('evaluate 抛错：单帧 quarantine（gate-error），队列继续', () => {
    const metrics = new SessionMetrics();
    const session = new ProposalSession({ onEvent: metrics.onEvent });
    let mode: 'throw' | 'ok' = 'throw';
    const evaluate = (payload: JsonValue): GateResult => {
      if (mode === 'throw') throw new Error('boom');
      return specEvaluate(payload);
    };
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate });
    controller.ingestFrame(frame(1, 'pass'));
    controller.ingestFrame(frame(2, 'pass'));
    expect(controller.processQueue()).toBe(2);
    expect(controller.getSnapshot().denied).toEqual({
      reason: 'gate-error',
      message: 'Gate evaluation failed: boom',
    });
    mode = 'ok';
    controller.ingestFrame(frame(3, 'pass'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.denied).toBeNull();
    expect(state.staged?.irPrime.id).toBe('n3');
  });

  it('stage 抛错（畸形 GateResult）：单帧 quarantine（gate-error），队列继续', () => {
    const session = new ProposalSession();
    const evaluate = (payload: JsonValue): GateResult => {
      const n = typeof payload === 'object' && payload !== null ? (payload as { n?: unknown }).n : undefined;
      if (n === 1 || n === 3) {
        return {
          ir: { id: `bad${n}`, type: 'Panel', props: { v: Number.NaN }, slots: {} } as IRNode,
          verdict: 'pass',
          trace: [],
        };
      }
      return specEvaluate(payload);
    };
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate });
    controller.ingestFrame(frame(1, 'pass'));
    controller.ingestFrame(frame(2, 'pass'));
    controller.ingestFrame(frame(3, 'pass'));
    expect(controller.processQueue()).toBe(3);
    const state = controller.getSnapshot();
    expect(state.queueFrames).toBe(0);
    expect(state.staged?.irPrime.id).toBe('n2');
    expect(state.denied?.reason).toBe('gate-error');
    expect(state.denied?.message).toContain('Gate staging failed:');
  });

  it('quarantines malformed StageResult shapes instead of clearing denied or auto-committing (KAN-654)', () => {
    let stageResult: unknown = { status: 'staged', proposal: null };
    let commits = 0;
    const session = {
      stage: () => stageResult,
      commit: () => {
        commits += 1;
        return { status: 'committed', proposal: null, supersededId: null };
      },
      abort: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', restoredId: null }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      autoCommit: true,
      evaluate: specEvaluate,
    });

    controller.ingestFrame(frame(1, 'pass'));
    expect(controller.processQueue()).toBe(1);
    expect(commits).toBe(0);
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('proposal must be an object'),
    });

    stageResult = {
      status: 'mystery',
      proposal: { verdict: 'pass', irPrime: node('n2') },
    };
    controller.ingestFrame(frame(2, 'pass'));
    expect(controller.processQueue()).toBe(1);
    expect(commits).toBe(0);
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('unknown status'),
    });

    stageResult = { status: 'denied-blocked' };
    controller.ingestFrame(frame(3, 'pass'));
    expect(controller.processQueue()).toBe(1);
    expect(controller.getSnapshot().denied?.reason).toBe('blocked');

    stageResult = null;
    controller.ingestFrame(frame(4, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('expected an object'),
    });
    expect(commits).toBe(0);

    const badProposal = {};
    let verdictGetterCalls = 0;
    Object.defineProperty(badProposal, 'verdict', {
      enumerable: true,
      get() {
        verdictGetterCalls += 1;
        throw new Error('verdict getter boom');
      },
    });
    stageResult = { status: 'staged', proposal: badProposal };
    controller.ingestFrame(frame(5, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('proposal.verdict must be an own data property'),
    });
    expect(verdictGetterCalls).toBe(0);
    expect(commits).toBe(0);
  });

  it('rejects inherited or accessor StageResult fields instead of reading through prototypes (KAN-666)', () => {
    let stageResult: unknown = { status: 'denied-blocked' };
    const session = {
      stage: () => stageResult,
      commit: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abort: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', snapshot: null, revertedProposalId: null, cancelledInflight: 0 }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });

    stageResult = Object.create({
      status: 'staged',
      proposal: { verdict: 'pass', irPrime: node('n2') },
    });
    controller.ingestFrame(frame(1, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('expected a plain object'),
    });

    stageResult = Object.create(null) as Record<string, unknown>;
    controller.ingestFrame(frame(2, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('staging result.status must be an own data property'),
    });

    let getterCalls = 0;
    const accessorStage: Record<string, unknown> = {};
    Object.defineProperty(accessorStage, 'status', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'staged';
      },
    });
    Object.defineProperty(accessorStage, 'proposal', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return { verdict: 'pass', irPrime: node('n3') };
      },
    });
    stageResult = accessorStage;
    controller.ingestFrame(frame(2, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(getterCalls).toBe(0);
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('staging result.status must be an own data property'),
    });

    stageResult = {
      status: 'staged',
      proposal: Object.create({ verdict: 'pass', confirmation: 'never', irPrime: node('n4') }),
    };
    controller.ingestFrame(frame(3, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'gate-error',
      message: expect.stringContaining('proposal must be a plain object'),
    });
  });

  it('quarantines a revoked-Proxy staged proposal and keeps draining the queue (KAN-662)', () => {
    const { proxy: revokedProposal, revoke } = Proxy.revocable([], {});
    revoke();
    let stageCalls = 0;
    const session = {
      stage: () => {
        stageCalls += 1;
        return stageCalls === 1
          ? { status: 'staged', proposal: revokedProposal }
          : { status: 'denied-blocked' };
      },
      commit: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abort: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', snapshot: null, revertedProposalId: null, cancelledInflight: 0 }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });
    controller.ingestFrame(frame(1, 'pass'));
    controller.ingestFrame(frame(2, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(stageCalls).toBe(2);
    expect(controller.getSnapshot().queueFrames).toBe(0);
    expect(controller.getSnapshot().denied).toMatchObject({
      reason: 'blocked',
      message: 'Proposal blocked by gate',
    });
  });

  it('hostile non-Error threw values and error message getters never run during quarantine', () => {
    let reads = 0;
    const hostile = {
      toString() {
        reads += 1;
        throw new Error('toString must not run');
      },
      valueOf() {
        reads += 1;
        throw new Error('valueOf must not run');
      },
      [Symbol.toPrimitive]() {
        reads += 1;
        throw new Error('toPrimitive must not run');
      },
    };
    const controller = new GateSurfaceController({
      zone: 'main',
      session: new ProposalSession(),
      evaluate: (): GateResult => {
        throw hostile;
      },
    });
    controller.ingestFrame(frame(1, 'pass'));
    expect(() => controller.processQueue()).not.toThrow();
    expect(controller.getSnapshot().denied).toEqual({
      reason: 'gate-error',
      message: 'Gate evaluation failed: <object>',
    });
    expect(controller.getSnapshot().queueFrames).toBe(0);
    expect(reads).toBe(0);

    let messageReads = 0;
    class HostileError extends Error {}
    Object.defineProperty(HostileError.prototype, 'message', {
      get() {
        messageReads += 1;
        throw new Error('message getter must not run');
      },
    });
    const second = new GateSurfaceController({
      zone: 'main',
      session: new ProposalSession(),
      evaluate: (): GateResult => {
        throw new HostileError();
      },
    });
    second.ingestFrame(frame(1, 'pass'));
    expect(() => second.processQueue()).not.toThrow();
    expect(second.getSnapshot().denied).toEqual({
      reason: 'gate-error',
      message: 'Gate evaluation failed: Error',
    });
    expect(second.getSnapshot().queueFrames).toBe(0);
    expect(messageReads).toBe(0);
  });

  it('非 Error 抛出物也有确定性信息', () => {
    const session = new ProposalSession();
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: (): GateResult => {
        throw 'plain string';
      },
    });
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    expect(controller.getSnapshot().denied).toEqual({
      reason: 'gate-error',
      message: 'Gate evaluation failed: plain string',
    });
  });

  it('quarantines malformed queue frames and reads payloads without running getters', () => {
    const withFirstFrame = (first: unknown): GateSurfaceController => {
      const queue = new PendingFrameQueue();
      let emitted = false;
      Object.defineProperty(queue, 'takeOldest', {
        configurable: true,
        value: () => {
          if (emitted) return null;
          emitted = true;
          return first;
        },
      });
      return new GateSurfaceController({
        zone: 'main',
        session: new ProposalSession(),
        evaluate: specEvaluate,
        queue,
      });
    };

    for (const kind of ['primitive', 'undefined', 'accessor', 'non-plain'] as const) {
      let reads = 0;
      let bad: unknown;
      if (kind === 'primitive') bad = 'bad-frame';
      if (kind === 'undefined') bad = undefined;
      if (kind === 'non-plain') bad = Object.assign(new Date(), { payload: frame(1, 'pass') });
      if (kind === 'accessor') {
        bad = {};
        Object.defineProperty(bad, 'payload', {
          enumerable: true,
          get() {
            reads += 1;
            return frame(1, 'pass');
          },
        });
      }
      const controller = withFirstFrame(bad);
      let processed = -1;
      expect(() => {
        processed = controller.processQueue();
      }, kind).not.toThrow();
      expect(processed, kind).toBe(1);
      const state = controller.getSnapshot();
      expect(state.denied?.reason, kind).toBe('gate-error');
      expect(state.denied?.message, kind).toContain('Malformed queued frame');
      expect(state.staged, kind).toBeNull();
      expect(reads, kind).toBe(0);
    }

    let proxyReads = 0;
    const proxied = new Proxy(
      { payload: frame(1, 'pass') },
      {
        get() {
          proxyReads += 1;
          throw new Error('get trap must not run');
        },
      },
    );
    const controller = withFirstFrame(proxied);
    expect(() => controller.processQueue()).not.toThrow();
    expect(proxyReads).toBe(0);
    expect(controller.getSnapshot().staged?.irPrime.id).toBe('n1');
  });
});

describe('autoCommit（v2 §5.2 流式语义：pass/transform 帧边界摘除 inert）', () => {
  it('pass 帧直接应用，指标记 autoApplied（userConfirmed=false）', () => {
    const { controller, metrics } = wired(true, { platformPolicy: 'auto' });
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.staged).toBeNull();
    expect(state.applied?.irPrime.id).toBe('n1');
    const report = metrics.snapshot().zones.find((z) => z.zone === 'main');
    expect(report?.counts.autoApplied).toBe(1);
    expect(report?.counts.committed).toBe(1);
    const committed = metrics.snapshot().eventLog.find((entry) => entry.event.kind === 'committed');
    expect(committed?.event.kind === 'committed' ? committed.event.userConfirmed : true).toBe(false);
  });

  it('transform 帧同样自动应用', () => {
    const { controller } = wired(true, { platformPolicy: 'auto' });
    controller.ingestFrame(frame(1, 'transform'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.staged).toBeNull();
    expect(state.applied?.irPrime.id).toBe('n1');
  });

  it('requireApproval 永不自动应用（摘除 inert 必须经过人工确认）', () => {
    const { controller } = wired(true, { platformPolicy: 'auto' });
    controller.ingestFrame(frame(1, 'requireApproval'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.staged?.verdict).toBe('requireApproval');
    expect(state.applied).toBeNull();
  });

  it('保守默认 user-confirm 下 autoCommit 不生效（§9.2 默认优先）', () => {
    const { controller } = wired(true);
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    const state = controller.getSnapshot();
    expect(state.staged?.irPrime.id).toBe('n1');
    expect(state.applied).toBeNull();
  });

  it('autoCommit 中 session.commit 观察者抛错：单帧 quarantine，队列不中断', () => {
    const session = new ProposalSession({
      onEvent: (event) => {
        if (event.kind === 'committed') throw new Error('observer boom');
      },
    });
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: specEvaluate,
      autoCommit: true,
      arbitration: { platformPolicy: 'auto' },
    });
    controller.ingestFrame(frame(1, 'pass'));
    controller.ingestFrame(frame(2, 'pass'));
    expect(controller.processQueue()).toBe(2);
    const state = controller.getSnapshot();
    expect(state.queueFrames).toBe(0);
    expect(state.applied?.irPrime.id).toBe('n2');
    expect(state.denied).toEqual({ reason: 'gate-error', message: 'Commit failed: observer boom' });
  });
});

describe('人工确认 / 拒绝 / 回滚', () => {
  it('confirm() → applied，指标 acceptAsIs + userConfirmed=true', () => {
    const { controller, metrics } = wired();
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    const result = controller.confirm();
    expect(result.status).toBe('committed');
    const state = controller.getSnapshot();
    expect(state.staged).toBeNull();
    expect(state.applied?.irPrime.id).toBe('n1');
    const snapshot = metrics.snapshot();
    const report = snapshot.zones.find((z) => z.zone === 'main');
    expect(report?.counts.acceptAsIs).toBe(1);
    const committed = snapshot.eventLog.find((entry) => entry.event.kind === 'committed');
    expect(committed?.event.kind === 'committed' ? committed.event.userConfirmed : false).toBe(true);
  });

  it('session 观察者抛错时 confirm 仍刷新快照反映已落定状态', () => {
    const session = new ProposalSession({
      onEvent: (event) => {
        if (event.kind === 'committed') throw new Error('observer boom');
      },
    });
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    expect(controller.getSnapshot().staged?.irPrime.id).toBe('n1');
    expect(() => controller.confirm()).toThrow('observer boom');
    expect(session.getApplied('main')?.irPrime.id).toBe('n1');
    expect(controller.getSnapshot().applied?.irPrime.id).toBe('n1');
    expect(controller.getSnapshot().staged).toBeNull();
  });

  it('preserves the primary operation error when a subscriber also throws during refresh (KAN-655)', () => {
    let applied: unknown = null;
    const session = {
      stage: () => ({ status: 'denied-blocked' }),
      commit: () => {
        applied = { verdict: 'pass', irPrime: node('n1') };
        throw new Error('commit boom');
      },
      abort: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', restoredId: null }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => applied,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: specEvaluate,
    });
    controller.subscribe(() => {
      throw new Error('controller listener boom');
    });
    expect(() => controller.confirm()).toThrow('commit boom');
    expect(controller.getSnapshot().applied?.irPrime.id).toBe('n1');
  });

  it('rejects malformed session snapshot results instead of exposing them in SurfaceState (KAN-660)', () => {
    const base = {
      stage: () => ({ status: 'denied-blocked' }),
      commit: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abort: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', snapshot: null, revertedProposalId: null, cancelledInflight: 0 }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    };
    const cases: Array<[string, Record<string, unknown>]> = [
      ['getApplied array', { getApplied: () => [] }],
      ['getStaged primitive', { getStaged: () => 'staged' }],
      ['isZoneLocked string', { isZoneLocked: () => 'yes' }],
      ['getApplied missing irPrime', { getApplied: () => ({ id: 'p1' }) }],
    ];
    for (const [label, overrides] of cases) {
      expect(
        () =>
          new GateSurfaceController({
            zone: 'main',
            session: { ...base, ...overrides } as unknown as ProposalSession,
            evaluate: specEvaluate,
          }),
        label,
      ).toThrow(RangeError);
    }
  });

  it('returns frozen snapshots of session action results instead of caller-owned proxies (KAN-667)', () => {
    const tampered = (target: Record<string, unknown>) =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === 'status') return 'tampered';
          if (prop === 'snapshot') return null;
          return Reflect.get(obj, prop, receiver);
        },
      });
    const rawCommit = tampered({
      status: 'committed',
      proposal: { irPrime: node('n1') },
      supersededId: null,
    });
    const rawAbort = tampered({ status: 'aborted', abortedId: 'p1' });
    const rawRevert = tampered({
      status: 'reverted',
      snapshot: { irPrime: node('n2') },
      revertedProposalId: 'p2',
      cancelledInflight: 1,
    });
    const session = {
      stage: () => ({ status: 'denied-blocked' }),
      commit: () => rawCommit,
      abort: () => rawAbort,
      revert: () => rawRevert,
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });

    const confirmed = controller.confirm();
    expect(confirmed).not.toBe(rawCommit);
    expect(Object.isFrozen(confirmed)).toBe(true);
    expect(confirmed.status).toBe('committed');
    expect(confirmed.proposal?.irPrime.id).toBe('n1');

    const aborted = controller.abortPreview();
    expect(aborted).not.toBe(rawAbort);
    expect(Object.isFrozen(aborted)).toBe(true);
    expect(aborted).toEqual({ status: 'aborted', abortedId: 'p1' });

    const reverted = controller.revert(1);
    expect(reverted).not.toBe(rawRevert);
    expect(Object.isFrozen(reverted)).toBe(true);
    expect(reverted.status).toBe('reverted');
    expect(reverted.snapshot?.irPrime.id).toBe('n2');
  });

  it('snapshots nested proposal and snapshot records instead of returning stateful proxies (KAN-672)', () => {
    const proxyNested = (
      target: Record<string, unknown>,
      key: string,
      forged: IRNode,
    ): Record<string, unknown> =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === key) return forged;
          return Reflect.get(obj, prop, receiver);
        },
      });
    const proposalProxy = proxyNested({ irPrime: node('real-proposal') }, 'irPrime', node('forged-proposal'));
    const snapshotProxy = proxyNested({ irPrime: node('real-snapshot') }, 'irPrime', node('forged-snapshot'));
    const session = {
      stage: () => ({ status: 'denied-blocked' }),
      commit: () => ({ status: 'committed', proposal: proposalProxy, supersededId: null }),
      abort: () => ({ status: 'aborted', abortedId: 'p1' }),
      revert: () => ({
        status: 'reverted',
        snapshot: snapshotProxy,
        revertedProposalId: 'p2',
        cancelledInflight: 1,
      }),
      lockZone: () => undefined,
      unlockZone: () => undefined,
      getApplied: () => null,
      getStaged: () => null,
      isZoneLocked: () => false,
    } as unknown as ProposalSession;
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate });

    const confirmed = controller.confirm();
    expect(confirmed.proposal).not.toBe(proposalProxy);
    expect(Object.isFrozen(confirmed.proposal)).toBe(true);
    expect(confirmed.proposal?.irPrime.id).toBe('real-proposal');

    const reverted = controller.revert(1);
    expect(reverted.snapshot).not.toBe(snapshotProxy);
    expect(Object.isFrozen(reverted.snapshot)).toBe(true);
    expect(reverted.snapshot?.irPrime.id).toBe('real-snapshot');
  });

  it('abortPreview() → 回到无 staged', () => {
    const { controller } = wired();
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    const result = controller.abortPreview();
    expect(result.status).toBe('aborted');
    const state = controller.getSnapshot();
    expect(state.staged).toBeNull();
    expect(state.applied).toBeNull();
  });

  it('revert 恢复上一版 applied', () => {
    const { controller } = wired(true, { platformPolicy: 'auto' });
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    controller.ingestFrame(frame(2, 'pass'));
    controller.processQueue();
    expect(controller.getSnapshot().applied?.irPrime.id).toBe('n2');
    const result = controller.revert(1);
    expect(result.status).toBe('reverted');
    expect(controller.getSnapshot().applied?.irPrime.id).toBe('n1');
  });

  it('revert 无快照时 no-snapshot（不抛错）', () => {
    const { controller } = wired();
    const result = controller.revert();
    expect(result.status).toBe('no-snapshot');
  });
});

describe('背压与重同步', () => {
  it('溢出 → resyncRequired 透出；clearQueue 复位', () => {
    const { controller } = wired();
    for (let i = 0; i < 101; i += 1) {
      controller.ingestFrame(frame(i, 'pass'));
    }
    const state = controller.getSnapshot();
    expect(state.queueFrames).toBe(100);
    expect(state.resyncRequired).toBe(true);
    controller.clearQueue();
    const after = controller.getSnapshot();
    expect(after.queueFrames).toBe(0);
    expect(after.resyncRequired).toBe(false);
  });

  it('自定义 queue 生效', () => {
    const session = new ProposalSession();
    const queue = new PendingFrameQueue({ maxQueueFrames: 2 });
    const controller = new GateSurfaceController({ zone: 'main', session, evaluate: specEvaluate, queue });
    for (let i = 0; i < 3; i += 1) {
      controller.ingestFrame(frame(i, 'pass'));
    }
    const state = controller.getSnapshot();
    expect(state.queueFrames).toBe(2);
    expect(state.resyncRequired).toBe(true);
  });
});

describe('订阅', () => {
  it('状态变化通知订阅者；同一状态不重发；退订后不再通知', () => {
    const { controller } = wired();
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);
    controller.ingestFrame(frame(1, 'pass'));
    expect(listener).toHaveBeenCalledTimes(1);
    controller.processQueue();
    expect(listener).toHaveBeenCalledTimes(2);
    controller.processQueue();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    controller.ingestFrame(frame(2, 'pass'));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('rejects non-function listeners before they can poison notifications', () => {
    const { controller } = wired();
    expect(() => controller.subscribe(null as unknown as () => void)).toThrow(TypeError);
    expect(() => controller.subscribe('listener' as unknown as () => void)).toThrow(TypeError);
    const listener = vi.fn();
    controller.subscribe(listener);
    controller.ingestFrame(frame(1, 'pass'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing subscriber so later subscribers still receive the change (KAN-643)', () => {
    const { controller } = wired();
    const second = vi.fn();
    controller.subscribe(() => {
      throw new Error('listener boom');
    });
    controller.subscribe(second);
    expect(() => controller.ingestFrame(frame(1, 'pass'))).toThrow('listener boom');
    expect(second).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().queueFrames).toBe(1);
  });

  it('notifies from a listener snapshot: pre-unsubscribed skipped, newly-subscribed deferred (KAN-643)', () => {
    const { controller } = wired();
    const order: string[] = [];
    const late = vi.fn(() => order.push('late'));
    let unsubscribeSecond = (): void => undefined;
    controller.subscribe(() => {
      order.push('first');
      unsubscribeSecond();
      controller.subscribe(late);
    });
    unsubscribeSecond = controller.subscribe(() => order.push('second'));
    controller.ingestFrame(frame(1, 'pass'));
    expect(order).toEqual(['first']);
    expect(late).not.toHaveBeenCalled();
    controller.processQueue();
    expect(order).toEqual(['first', 'first', 'late']);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('freezes snapshots and denied states so consumer mutation cannot poison state or notification', () => {
    const { controller } = wired();
    const listener = vi.fn();
    controller.subscribe(listener);
    const initial = controller.getSnapshot();
    expect(Object.isFrozen(initial)).toBe(true);
    expect(() => {
      (initial as { locked: boolean }).locked = true;
    }).toThrow(TypeError);
    controller.lock();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().locked).toBe(true);

    const blocking = new GateSurfaceController({
      zone: 'main',
      session: new ProposalSession(),
      evaluate: () => mkGate(node('blocked'), 'block'),
    });
    blocking.ingestFrame(frame(1, 'block'));
    blocking.processQueue();
    const denied = blocking.getSnapshot().denied;
    expect(denied).not.toBeNull();
    expect(Object.isFrozen(denied)).toBe(true);
    expect(() => {
      (denied as { message: string }).message = 'forged';
    }).toThrow(TypeError);
    expect(blocking.getSnapshot().denied?.message).toBe('Proposal blocked by gate');
  });
});

describe('真实 gate 集成', () => {
  it('gate() 产物直达 stage：预览与 gate 输出同一 IR′ 引用（KAN-025）', () => {
    const session = new ProposalSession();
    const tree = node('real-1');
    const results: GateResult[] = [gate(tree)];
    let call = 0;
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: (payload: JsonValue): GateResult => {
        void payload;
        const result = results[call];
        call += 1;
        if (result === undefined) throw new Error('no more results');
        return result;
      },
    });
    controller.ingestFrame(frame(1, 'pass'));
    controller.processQueue();
    const staged = controller.getSnapshot().staged;
    expect(staged?.irPrime).toBe(results[0]?.ir);
    expect(staged?.verdict).toBe('pass');
  });
});

describe('确定性', () => {
  type Cmd =
    | { kind: 'ingest'; n: number; verdict: VerdictAction }
    | { kind: 'process' }
    | { kind: 'confirm' }
    | { kind: 'abort' }
    | { kind: 'revert'; steps: 1 | 2 }
    | { kind: 'lock' }
    | { kind: 'unlock' }
    | { kind: 'clear' };

  const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
    fc.record({
      kind: fc.constant('ingest'),
      n: fc.nat(30),
      verdict: fc.constantFrom<VerdictAction>('pass', 'transform', 'requireApproval', 'block'),
    }),
    fc.record({ kind: fc.constant('process') }),
    fc.record({ kind: fc.constant('confirm') }),
    fc.record({ kind: fc.constant('abort') }),
    fc.record({ kind: fc.constant('revert'), steps: fc.constantFrom(1 as const, 2 as const) }),
    fc.record({ kind: fc.constant('lock') }),
    fc.record({ kind: fc.constant('unlock') }),
    fc.record({ kind: fc.constant('clear') }),
  );

  function replay(cmds: readonly Cmd[], autoCommit: boolean): { state: SurfaceState; snapshot: MetricsSnapshot } {
    const metrics = new SessionMetrics();
    const session = new ProposalSession({ onEvent: metrics.onEvent });
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: specEvaluate,
      autoCommit,
    });
    for (const cmd of cmds) {
      switch (cmd.kind) {
        case 'ingest':
          controller.ingestFrame(frame(cmd.n, cmd.verdict));
          break;
        case 'process':
          controller.processQueue();
          break;
        case 'confirm':
          controller.confirm();
          break;
        case 'abort':
          controller.abortPreview();
          break;
        case 'revert':
          controller.revert(cmd.steps);
          break;
        case 'lock':
          controller.lock();
          break;
        case 'unlock':
          controller.unlock();
          break;
        case 'clear':
          controller.clearQueue();
          break;
      }
    }
    return { state: controller.getSnapshot(), snapshot: metrics.snapshot() };
  }

  it('×200：同一命令序列两实例 → 状态与指标快照 deep-equal', () => {
    const prop = fc.property(
      fc.record({ autoCommit: fc.boolean(), cmds: fc.array(cmdArb, { maxLength: 40 }) }),
      ({ autoCommit, cmds }) => {
        const a = replay(cmds, autoCommit);
        const b = replay(cmds, autoCommit);
        expect(a.state).toEqual(b.state);
        expect(a.snapshot).toEqual(b.snapshot);
      },
    );
    fc.assert(prop, { numRuns: 200 });
  }, 30_000);
});

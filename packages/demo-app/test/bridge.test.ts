import { describe, expect, it, vi } from 'vitest';
import { ClosedLoop, createDemoRules, DEMO_SURFACE_ID } from '@genui/proposer-example';
import { LoopBridge } from '../src/bridge';
import { RESTAURANT_LIST_PARAMS } from '../src/params';

function makeLoop(): ClosedLoop {
  return new ClosedLoop({ rules: createDemoRules(), surfaceId: DEMO_SURFACE_ID });
}

describe('LoopBridge（ClosedLoop → GateSurface 桥）', () => {
  it('snapshots loop methods via descriptors without running getters', () => {
    let reads = 0;
    const base = makeLoop();
    const hostileOwn = Object.create(base) as ClosedLoop;
    Object.defineProperty(hostileOwn, 'confirm', {
      enumerable: true,
      get() {
        reads += 1;
        return base.confirm;
      },
    });
    expect(() => new LoopBridge(hostileOwn)).toThrow(RangeError);

    const hostileProto = Object.create(base);
    Object.defineProperty(hostileProto, 'propose', {
      enumerable: true,
      get() {
        reads += 1;
        return base.propose;
      },
    });
    expect(() => new LoopBridge(Object.create(hostileProto) as ClosedLoop)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable(base, {});
    revoke();
    expect(() => new LoopBridge(revoked as unknown as ClosedLoop)).toThrow(RangeError);
    expect(() => new LoopBridge({} as unknown as ClosedLoop)).toThrow(TypeError);
    expect(() => new LoopBridge(null as unknown as ClosedLoop)).toThrow(TypeError);
    expect(() => new LoopBridge({ propose: 42 } as unknown as ClosedLoop)).toThrow(TypeError);
    const prototypeBoom = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto boom');
        },
      },
    );
    expect(() => new LoopBridge(prototypeBoom as unknown as ClosedLoop)).toThrow(RangeError);
    expect(reads).toBe(0);

    const bridge = new LoopBridge(base);
    expect(bridge.confirm().status).toBe('no-staged');
  });
  it('rejects non-function subscribers before they can poison sync notifications', () => {
    const bridge = new LoopBridge(makeLoop());
    expect(() => bridge.subscribe(null as unknown as () => void)).toThrow(TypeError);
    expect(() => bridge.subscribe('listener' as unknown as () => void)).toThrow(TypeError);
    const listener = vi.fn();
    bridge.subscribe(listener);
    bridge.lock();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing subscriber so later subscribers still receive the change (KAN-643)', () => {
    const bridge = new LoopBridge(makeLoop());
    const second = vi.fn();
    bridge.subscribe(() => {
      throw new Error('bridge listener boom');
    });
    bridge.subscribe(second);
    expect(() => bridge.lock()).toThrow('bridge listener boom');
    expect(second).toHaveBeenCalledTimes(1);
    expect(bridge.getSnapshot().locked).toBe(true);
  });

  it('notifies from a listener snapshot: pre-unsubscribed skipped, newly-subscribed deferred (KAN-643)', () => {
    const bridge = new LoopBridge(makeLoop());
    const order: string[] = [];
    const late = vi.fn(() => order.push('late'));
    let unsubscribeSecond = (): void => undefined;
    bridge.subscribe(() => {
      order.push('first');
      unsubscribeSecond();
      bridge.subscribe(late);
    });
    unsubscribeSecond = bridge.subscribe(() => order.push('second'));
    bridge.lock();
    expect(order).toEqual(['first']);
    expect(late).not.toHaveBeenCalled();
    bridge.unlock();
    expect(order).toEqual(['first', 'first', 'late']);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('validates denied snapshots as closed own-data records and freezes the mapped copy (KAN-645)', () => {
    let reads = 0;
    const denied: Record<string, unknown> = {};
    Object.defineProperty(denied, 'reason', {
      enumerable: true,
      get() {
        reads += 1;
        return 'blocked';
      },
    });
    Object.defineProperty(denied, 'message', { enumerable: true, value: 'x', writable: true });
    const baseState = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeLoopWithState = (state: unknown): ClosedLoop =>
      ({
        propose: () => state,
        confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
        discard: () => ({ status: 'no-staged', abortedId: null }),
        revert: () => ({ status: 'no-snapshot', restoredId: null }),
        lock: () => undefined,
        unlock: () => undefined,
        state: () => state,
      }) as unknown as ClosedLoop;
    expect(() => new LoopBridge(makeLoopWithState(baseState))).toThrow(RangeError);
    expect(reads).toBe(0);

    const mutableDenied = { reason: 'blocked', message: 'original' };
    let currentState: Record<string, unknown> = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: mutableDenied,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const loop = {
      propose: () => currentState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      discard: () => ({ status: 'no-staged', abortedId: null }),
      revert: () => ({ status: 'no-snapshot', restoredId: null }),
      lock: () => {
        currentState = { ...currentState };
      },
      unlock: () => undefined,
      state: () => currentState,
    } as unknown as ClosedLoop;
    const bridge = new LoopBridge(loop);
    const first = bridge.getSnapshot();
    expect(first.denied).toEqual({ reason: 'blocked', message: 'original' });
    expect(Object.isFrozen(first.denied)).toBe(true);
    mutableDenied.reason = 'bogus';
    mutableDenied.message = 'mutated';
    expect(first.denied).toEqual({ reason: 'blocked', message: 'original' });

    // A fresh denied object with identical values is not a visible state change.
    const subscriber = vi.fn();
    bridge.subscribe(subscriber);
    currentState = {
      ...currentState,
      denied: { reason: 'blocked', message: 'original' },
    };
    bridge.lock();
    expect(subscriber).not.toHaveBeenCalled();
  });

  it('rejects accessor-backed, array-backed, and malformed loop states', () => {
    let reads = 0;
    const baseState = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeLoopWithState = (state: unknown): ClosedLoop =>
      ({
        propose: () => state,
        confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
        discard: () => ({ status: 'no-staged', abortedId: null }),
        revert: () => ({ status: 'no-snapshot', restoredId: null }),
        lock: () => undefined,
        unlock: () => undefined,
        state: () => state,
      }) as unknown as ClosedLoop;
    const hostileState = { ...baseState };
    Object.defineProperty(hostileState, 'zone', {
      enumerable: true,
      get() {
        reads += 1;
        return baseState.zone;
      },
    });
    expect(() => new LoopBridge(makeLoopWithState(hostileState))).toThrow(RangeError);
    expect(reads).toBe(0);
    const badStates: unknown[] = [
      Object.assign([], baseState),
      Object.assign(new Date(), baseState),
      { ...baseState, zone: 1 },
      { ...baseState, surfaceId: 1 },
      { ...baseState, zone: '   ' },
      { ...baseState, zone: '\t\n' },
      { ...baseState, zone: '\u00a0' },
      { ...baseState, zone: '*' },
      { ...baseState, zone: ' * ' },
      { ...baseState, zone: '\u2003*\u00a0' },
      { ...baseState, surfaceId: '   ' },
      { ...baseState, surfaceId: '\u00a0' },
      { ...baseState, surfaceId: '\u2003' },
      { ...baseState, locked: 'no' },
      { ...baseState, queueFrames: -1 },
      { ...baseState, queueFrames: Number.NaN },
      { ...baseState, resyncRequired: 'no' },
      { ...baseState, applied: 1 },
      { ...baseState, applied: new Date() },
      { ...baseState, applied: { foo: 1 } },
      { ...baseState, staged: new Map() },
      { ...baseState, staged: { verdict: 'pass' } },
      { ...baseState, staged: { verdict: 'bogus', irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } } },
      { ...baseState, denied: new (class HelperState {})() },
      { ...baseState, denied: { reason: 'blocked' } },
      { ...baseState, denied: { reason: 'bogus', message: 'x' } },
      { ...baseState, denied: { reason: 'blocked', message: 5 } },
      { ...baseState, denied: { reason: 'blocked', message: 'x', extra: true } },
    ];
    for (const badState of badStates) {
      expect(() => new LoopBridge(makeLoopWithState(badState))).toThrow(RangeError);
    }
    let proposalReads = 0;
    const appliedAccessor = { foo: 1 } as Record<string, unknown>;
    Object.defineProperty(appliedAccessor, 'irPrime', {
      enumerable: true,
      get() {
        proposalReads += 1;
        return { id: 'r', type: 'Text', props: {}, slots: {} };
      },
    });
    expect(() =>
      new LoopBridge(makeLoopWithState({ ...baseState, applied: appliedAccessor })),
    ).toThrow(/applied\.irPrime must be an own data property/);
    const stagedAccessor = {
      irPrime: { id: 'r', type: 'Text', props: {}, slots: {} },
    } as Record<string, unknown>;
    Object.defineProperty(stagedAccessor, 'verdict', {
      enumerable: true,
      get() {
        proposalReads += 1;
        return 'pass';
      },
    });
    expect(() =>
      new LoopBridge(makeLoopWithState({ ...baseState, staged: stagedAccessor })),
    ).toThrow(/staged\.verdict must be an own data property/);
    expect(proposalReads).toBe(0);
    const extraApplied = { irPrime: { id: 'r', type: 'Text', props: {}, slots: {} }, extra: true };
    const symbolStaged = {
      verdict: 'pass',
      irPrime: { id: 'r', type: 'Text', props: {}, slots: {} },
      [Symbol('extra')]: true,
    };
    const hiddenStaged = {
      verdict: 'pass',
      irPrime: { id: 'r', type: 'Text', props: {}, slots: {} },
    } as Record<string, unknown>;
    Object.defineProperty(hiddenStaged, 'hiddenExtra', { value: true, enumerable: false });
    for (const badState of [
      { ...baseState, applied: extraApplied },
      { ...baseState, staged: symbolStaged },
      { ...baseState, staged: hiddenStaged },
    ]) {
      expect(() => new LoopBridge(makeLoopWithState(badState))).toThrow(/has unknown key/);
    }
    const proposalBridge = new LoopBridge(
      makeLoopWithState({
        ...baseState,
        applied: { irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } },
        staged: { verdict: 'transform', irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } },
      }),
    );
    expect(proposalBridge.getSnapshot().applied).not.toBeNull();
    expect(proposalBridge.getSnapshot().staged?.verdict).toBe('transform');
    const okBridge = new LoopBridge(makeLoopWithState(baseState));
    expect(okBridge.getSnapshot().zone).toBe('main');
    const controlSurfaceBridge = new LoopBridge(makeLoopWithState({ ...baseState, surfaceId: '\r' }));
    expect(controlSurfaceBridge.getSnapshot().zone).toBe('main');
  });

  it('rejects unknown, symbol-keyed, and hidden unexpected loop state fields', () => {
    const baseState = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeLoopWithState = (state: unknown): ClosedLoop =>
      ({
        propose: () => state,
        confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
        discard: () => ({ status: 'no-staged', abortedId: null }),
        revert: () => ({ status: 'no-snapshot', restoredId: null }),
        lock: () => undefined,
        unlock: () => undefined,
        state: () => state,
      }) as unknown as ClosedLoop;
    const hidden = { ...baseState };
    Object.defineProperty(hidden, 'stagedd', { value: true, enumerable: false });
    const withSymbol = Object.assign({ ...baseState }, { [Symbol('state')]: true });
    for (const state of [{ ...baseState, resyncRequire: true }, withSymbol, hidden]) {
      expect(() => new LoopBridge(makeLoopWithState(state))).toThrow(/loop state/);
    }
  });

  it('getSnapshot 缓存：无变化期间恒返回同一引用', () => {
    const bridge = new LoopBridge(makeLoop());
    expect(bridge.getSnapshot()).toBe(bridge.getSnapshot());
    bridge.unlock(); // 未锁 → no-op
    expect(bridge.getSnapshot()).toBe(bridge.getSnapshot());
  });

  it('propose → 快照更新（staged 非 null）+ 订阅者被通知', () => {
    const bridge = new LoopBridge(makeLoop());
    const listener = vi.fn();
    bridge.subscribe(listener);
    const state = bridge.propose({ ruleId: 'create-restaurant-list', params: RESTAURANT_LIST_PARAMS });
    expect(state.staged).not.toBeNull();
    expect(bridge.getSnapshot().staged).toBe(state.staged);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed propose() return states instead of passing them to callers (KAN-658)', () => {
    const validState = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    for (const malformed of [{ zone: 'main' }, { ...validState, extra: true }, Object.assign([], validState)]) {
      const loop = {
        propose: () => malformed,
        confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
        discard: () => ({ status: 'no-staged', abortedId: null }),
        revert: () => ({
          status: 'no-snapshot',
          snapshot: null,
          revertedProposalId: null,
          cancelledInflight: 0,
        }),
        lock: () => undefined,
        unlock: () => undefined,
        state: () => validState,
      } as unknown as ClosedLoop;
      const bridge = new LoopBridge(loop);
      expect(() =>
        bridge.propose({ ruleId: 'create-restaurant-list', params: RESTAURANT_LIST_PARAMS }),
      ).toThrow(RangeError);
      expect(bridge.getSnapshot().staged).toBeNull();
    }
  });

  it('rejects malformed commit/abort/revert results instead of passing them through (KAN-659)', () => {
    const validState = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const baseLoop = {
      propose: () => validState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      discard: () => ({ status: 'no-staged', abortedId: null }),
      state: () => validState,
      revert: () => ({
        status: 'no-snapshot',
        snapshot: null,
        revertedProposalId: null,
        cancelledInflight: 0,
      }),
      lock: () => undefined,
      unlock: () => undefined,
    };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['unknown confirm status', { confirm: () => ({ status: 'bogus', proposal: null, supersededId: null }) }, 'confirm'],
      [
        'committed without proposal',
        { confirm: () => ({ status: 'committed', proposal: null, supersededId: null }) },
        'confirm',
      ],
      ['confirm extra key', { confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null, extra: true }) }, 'confirm'],
      ['abort missing abortedId', { discard: () => ({ status: 'aborted' }) }, 'abortPreview'],
      ['abort inconsistent id', { discard: () => ({ status: 'no-staged', abortedId: 'p1' }) }, 'abortPreview'],
      [
        'revert reverted without snapshot',
        { revert: () => ({ status: 'reverted', snapshot: null, revertedProposalId: null, cancelledInflight: 0 }) },
        'revert',
      ],
      [
        'revert bad cancelledInflight',
        {
          revert: () => ({
            status: 'no-snapshot',
            snapshot: null,
            revertedProposalId: null,
            cancelledInflight: -1,
          }),
        },
        'revert',
      ],
    ];
    for (const [label, overrides, method] of cases) {
      const loop = { ...baseLoop, ...overrides } as unknown as ClosedLoop;
      const bridge = new LoopBridge(loop);
      expect(
        () => (bridge as unknown as Record<string, () => unknown>)[method]!(),
        label,
      ).toThrow(RangeError);
    }
  });

  it('returns frozen snapshots of propose and action results instead of caller-owned proxies (KAN-668)', () => {
    const node = (id: string) => ({ id, type: 'Text', props: {}, slots: {} });
    const state = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 1,
      resyncRequired: false,
    };
    const tamperedState = new Proxy(state, {
      get(obj, prop, receiver) {
        if (prop === 'zone') return 'tampered';
        return Reflect.get(obj, prop, receiver);
      },
    });
    const tampered = (target: Record<string, unknown>) =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === 'status') return 'tampered';
          if (prop === 'snapshot') return null;
          return Reflect.get(obj, prop, receiver);
        },
      });
    const rawConfirm = tampered({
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
    const loop = {
      propose: () => tamperedState,
      confirm: () => rawConfirm,
      discard: () => rawAbort,
      revert: () => rawRevert,
      lock: () => undefined,
      unlock: () => undefined,
      state: () => state,
    } as unknown as ClosedLoop;
    const bridge = new LoopBridge(loop);

    const proposed = bridge.propose({ ruleId: 'x', params: {} });
    expect(proposed).not.toBe(tamperedState);
    expect(Object.isFrozen(proposed)).toBe(true);
    expect(proposed.zone).toBe('main');
    expect(proposed.queueFrames).toBe(1);

    const confirmed = bridge.confirm();
    expect(confirmed).not.toBe(rawConfirm);
    expect(Object.isFrozen(confirmed)).toBe(true);
    expect(confirmed.status).toBe('committed');
    expect(confirmed.proposal?.irPrime.id).toBe('n1');

    const aborted = bridge.abortPreview();
    expect(aborted).not.toBe(rawAbort);
    expect(Object.isFrozen(aborted)).toBe(true);
    expect(aborted).toEqual({ status: 'aborted', abortedId: 'p1' });

    const reverted = bridge.revert(1);
    expect(reverted).not.toBe(rawRevert);
    expect(Object.isFrozen(reverted)).toBe(true);
    expect(reverted.status).toBe('reverted');
    expect(reverted.snapshot?.irPrime.id).toBe('n2');
  });

  it('无变化不通知：unlock 未锁 / revert 无快照均零 notify', () => {
    const bridge = new LoopBridge(makeLoop());
    const listener = vi.fn();
    bridge.subscribe(listener);
    bridge.unlock();
    bridge.revert(1);
    expect(listener).not.toHaveBeenCalled();
    expect(bridge.revert(1).status).toBe('no-snapshot');
  });

  it('freezes snapshots so consumer mutation cannot poison state or suppress notifications', () => {
    const bridge = new LoopBridge(makeLoop());
    const listener = vi.fn();
    bridge.subscribe(listener);
    const snap = bridge.getSnapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(() => {
      (snap as { locked: boolean }).locked = true;
    }).toThrow(TypeError);
    bridge.lock();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(bridge.getSnapshot().locked).toBe(true);
  });

  it('denied 映射：blocked-deep-chain → snapshot.denied.reason === "blocked"（需先建面）', () => {
    const bridge = new LoopBridge(makeLoop());
    bridge.propose({ ruleId: 'create-restaurant-list', params: RESTAURANT_LIST_PARAMS });
    bridge.confirm();
    bridge.propose({ ruleId: 'blocked-deep-chain', params: {} });
    const denied = bridge.getSnapshot().denied;
    expect(denied).not.toBeNull();
    expect(denied?.reason).toBe('blocked');
  });

  it('委托结果透传：confirm/discard/revert 均回传 ClosedLoop 结果', () => {
    const bridge = new LoopBridge(makeLoop());
    expect(bridge.confirm().status).toBe('no-staged');
    bridge.propose({ ruleId: 'create-restaurant-list', params: RESTAURANT_LIST_PARAMS });
    expect(bridge.confirm().status).toBe('committed');
    expect(bridge.getSnapshot().applied).not.toBeNull();
    bridge.propose({ ruleId: 'add-filter-chip', params: { label: 'Open now' } });
    expect(bridge.abortPreview().status).toBe('aborted');
    expect(bridge.getSnapshot().staged).toBeNull();
    expect(bridge.revert(1).status).toBe('no-snapshot'); // 首次提交前无快照可回退
    bridge.propose({ ruleId: 'add-filter-chip', params: { label: 'Open now' } });
    expect(bridge.confirm().status).toBe('committed');
    expect(bridge.revert(1).status).toBe('reverted'); // 回到列表基线
    expect(bridge.getSnapshot().applied).not.toBeNull();
    expect(bridge.getLoop().getCommittedFrames()).toHaveLength(1);
  });

  it('refreshes the snapshot when a loop method changes state and then throws', () => {
    let state = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const loop = {
      propose() {
        return state;
      },
      confirm() {
        state = { ...state, locked: true };
        throw new Error('confirm boom');
      },
      discard() {
        state = { ...state, locked: false };
        throw new Error('discard boom');
      },
      revert() {
        state = { ...state, locked: true };
        throw new Error('revert boom');
      },
      lock() {
        state = { ...state, locked: false };
        throw new Error('lock boom');
      },
      unlock() {
        state = { ...state, locked: true };
        throw new Error('unlock boom');
      },
      state() {
        return state;
      },
    } as unknown as ClosedLoop;
    const bridge = new LoopBridge(loop);
    const listener = vi.fn();
    bridge.subscribe(listener);
    const calls: Array<[() => unknown, RegExp, boolean]> = [
      [() => bridge.confirm(), /confirm boom/, true],
      [() => bridge.abortPreview(), /discard boom/, false],
      [() => bridge.revert(), /revert boom/, true],
      [() => bridge.lock(), /lock boom/, false],
      [() => bridge.unlock(), /unlock boom/, true],
    ];
    for (const [call, pattern, expectedLocked] of calls) {
      expect(call).toThrow(pattern);
      expect(bridge.getSnapshot().locked).toBe(expectedLocked);
    }
    expect(listener).toHaveBeenCalledTimes(5);
  });

  it('preserves the primary loop error when a subscriber also throws during sync (KAN-655)', () => {
    let state = {
      zone: 'main',
      surfaceId: DEMO_SURFACE_ID,
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const loop = {
      propose: () => state,
      confirm: () => {
        state = { ...state, locked: true };
        throw new Error('loop confirm boom');
      },
      discard: () => ({ status: 'no-staged', abortedId: null }),
      state: () => state,
      revert: () => ({ status: 'no-snapshot', restoredId: null }),
      lock: () => undefined,
      unlock: () => undefined,
    } as unknown as ClosedLoop;
    const bridge = new LoopBridge(loop);
    bridge.subscribe(() => {
      throw new Error('bridge listener boom');
    });
    expect(() => bridge.confirm()).toThrow('loop confirm boom');
    expect(bridge.getSnapshot().locked).toBe(true);
  });
});

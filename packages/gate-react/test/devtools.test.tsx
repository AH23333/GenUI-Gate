// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { VerdictAction } from '@genui/gate';
import type { SessionEvent } from '@genui/session';
import { SessionMetrics } from '@genui/session';
import type { SurfaceState } from '../src/controller';
import { DevtoolsPanel } from '../src/DevtoolsPanel';

afterEach(cleanup);

function staged(seq: number, verdict: VerdictAction): SessionEvent {
  return { kind: 'staged', zone: 'main', proposalId: `p${seq}`, seq, verdict };
}

function committed(seq: number, userConfirmed: boolean): SessionEvent {
  return { kind: 'committed', zone: 'main', proposalId: `p${seq}`, committedSeq: seq, supersededId: null, userConfirmed };
}

function reverted(): SessionEvent {
  return { kind: 'reverted', zone: 'main', restoredProposalId: 'p1', revertedProposalId: 'p2', steps: 1, cancelledInflight: 0 };
}

const SURFACE: SurfaceState = {
  zone: 'main',
  applied: null,
  staged: null,
  denied: null,
  locked: false,
  queueFrames: 0,
  resyncRequired: false,
};

function textOf(id: string): string {
  return document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';
}

function drive(...events: SessionEvent[]): SessionMetrics {
  const metrics = new SessionMetrics();
  for (const event of events) {
    metrics.onEvent(event);
  }
  return metrics;
}

describe('DevtoolsPanel（本地指标呈现，零网络出口）', () => {
  it('空快照：全比率 null 显示占位符，engagement insufficient-data，事件列表空', () => {
    const metrics = new SessionMetrics();
    render(<DevtoolsPanel snapshot={metrics.snapshot()} surface={SURFACE} />);
    expect(textOf('devtools-rate-interactionRate')).toBe('interactionRate —');
    expect(textOf('devtools-rate-gateBlockRate')).toBe('gateBlockRate —');
    expect(textOf('devtools-count-proposals')).toBe('proposals 0');
    expect(textOf('devtools-health')).toBe('engagement insufficient-data');
    expect(textOf('devtools-surface')).toBe('zone main · locked false · queueFrames 0 · resyncRequired false');
    expect(document.querySelector('[data-testid="devtools-events"]')?.children).toHaveLength(0);
  });

  it('交互全链路：staged → committed → reverted 计数/比率/事件行渲染', () => {
    const metrics = drive(
      staged(1, 'pass'),
      committed(1, true),
      staged(2, 'transform'),
      committed(2, true),
      reverted(),
    );
    render(<DevtoolsPanel snapshot={metrics.snapshot()} surface={SURFACE} />);
    expect(textOf('devtools-count-proposals')).toBe('proposals 2');
    expect(textOf('devtools-count-committed')).toBe('committed 2');
    expect(textOf('devtools-count-rollback')).toBe('rollback 1');
    expect(textOf('devtools-rate-interactionRate')).toBe('interactionRate 1.50'); // >1 不假设上界（KAN-029）
    expect(textOf('devtools-rate-directAcceptRate')).toBe('directAcceptRate 0.67');
    expect(textOf('devtools-health')).toBe('engagement pass');
  });

  it('事件行：最新在前 + kind 特异详情 + seq 稳定 testid', () => {
    const metrics = drive(
      staged(1, 'pass'),
      committed(1, true),
      { kind: 'stage-denied', zone: 'main', reason: 'blocked', seq: 3 },
      { kind: 'zone-locked', zone: 'main', abortedStagedId: 'p1' },
      { kind: 'zone-unlocked', zone: 'main' },
    );
    render(<DevtoolsPanel snapshot={metrics.snapshot()} />);
    const items = [...document.querySelectorAll('[data-testid="devtools-events"] li')];
    expect(items.map((li) => li.textContent)).toEqual([
      '#5 zone-unlocked [main]',
      '#4 zone-locked [main] aborted p1',
      '#3 stage-denied [main] blocked',
      '#2 committed [main] p1 · user-confirmed',
      '#1 staged [main] p1 · pass',
    ]);
    expect(document.querySelector('[data-testid="devtools-event-3"]')).not.toBeNull();
  });

  it('renders the staged-aborted reason emitted by revert', () => {
    const metrics = drive(
      staged(1, 'pass'),
      { kind: 'staged-aborted', zone: 'main', proposalId: 'p1', reason: 'reverted', seq: 2 },
    );
    render(<DevtoolsPanel snapshot={metrics.snapshot()} />);
    const items = [...document.querySelectorAll('[data-testid="devtools-events"] li')];
    expect(items.map((li) => li.textContent)).toEqual([
      '#2 staged-aborted [main] p1 · reverted',
      '#1 staged [main] p1 · pass',
    ]);
  });

  it('eventLimit：仅渲染最近 N 条（最旧端截断）', () => {
    const metrics = drive(staged(1, 'pass'), committed(1, true), staged(2, 'pass'));
    render(<DevtoolsPanel snapshot={metrics.snapshot()} eventLimit={2} />);
    const items = [...document.querySelectorAll('[data-testid="devtools-events"] li')];
    expect(items.map((li) => li.textContent)).toEqual([
      '#3 staged [main] p2 · pass',
      '#2 committed [main] p1 · user-confirmed',
    ]);
  });

  it('eventLimit：NaN 与 ±Infinity 不显示事件，小数向下取整', () => {
    const metrics = drive(staged(1, 'pass'), committed(1, true), staged(2, 'pass'));
    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      render(<DevtoolsPanel snapshot={metrics.snapshot()} eventLimit={limit} />);
      expect(document.querySelectorAll('[data-testid="devtools-events"] li')).toHaveLength(0);
      cleanup();
    }
    render(<DevtoolsPanel snapshot={metrics.snapshot()} eventLimit={2.9} />);
    const items = [...document.querySelectorAll('[data-testid="devtools-events"] li')];
    expect(items.map((li) => li.textContent)).toEqual([
      '#3 staged [main] p2 · pass',
      '#2 committed [main] p1 · user-confirmed',
    ]);
  });

  it('多 zone：zones 字典序块 + 全局聚合块并存', () => {
    const metrics = new SessionMetrics();
    metrics.onEvent({ kind: 'staged', zone: 'beta', proposalId: 'p1', seq: 1, verdict: 'pass' });
    metrics.onEvent({ kind: 'staged', zone: 'alpha', proposalId: 'p2', seq: 2, verdict: 'pass' });
    render(<DevtoolsPanel snapshot={metrics.snapshot()} />);
    const zones = [...document.querySelectorAll('section[data-testid^="devtools-zone-"]')].map(
      (el) => el.getAttribute('data-testid'),
    );
    expect(zones).toEqual(['devtools-zone-alpha', 'devtools-zone-beta']); // 字典序
    expect(textOf('devtools-count-proposals')).toBe('proposals 2'); // 全局聚合
    expect(document.querySelector('[data-testid="devtools-global"]')).not.toBeNull();
  });

  it('falseGreenRisk：engagement fail 且回滚率低 → 假绿标记；无回滚证据（null）不标', () => {
    // 2 提案全 autoApplied：交互率 0 → fail；rollbackRate 0 < 0.2 → 假绿
    const falseGreen = drive(staged(1, 'pass'), committed(1, false), staged(2, 'pass'), committed(2, false));
    render(<DevtoolsPanel snapshot={falseGreen.snapshot()} />);
    expect(textOf('devtools-health')).toBe('engagement fail · false-green risk');

    cleanup();
    // 交互率 fail 但无 commit → rollbackRate null = 无回滚证据，不算假绿
    const noEvidence = drive(staged(1, 'pass'), { kind: 'staged-aborted', zone: 'main', proposalId: 'p1', reason: 'user-abort', seq: 2 });
    render(<DevtoolsPanel snapshot={noEvidence.snapshot()} />);
    expect(textOf('devtools-health')).toBe('engagement fail');
  });

  it('surface 上下文：locked/queueFrames/resyncRequired/denied 呈现', () => {
    const metrics = new SessionMetrics();
    render(
      <DevtoolsPanel
        snapshot={metrics.snapshot()}
        surface={{ ...SURFACE, locked: true, queueFrames: 2, resyncRequired: true, denied: { reason: 'blocked', message: 'Proposal blocked by gate' } }}
      />,
    );
    expect(textOf('devtools-surface')).toBe(
      'zone main · locked true · queueFrames 2 · resyncRequired true · denied blocked',
    );
  });

  it('rejects unknown denied.reason values on surface context', () => {
    const snap = new SessionMetrics().snapshot();
    const reasons: string[] = ['', 'gate-err', 'BLOCKED', 'user-lock '];
    for (const reason of reasons) {
      expect(
        () =>
          DevtoolsPanel({
            snapshot: snap,
            surface: { ...SURFACE, denied: { reason, message: 'x' } } as unknown as SurfaceState,
          }),
        reason,
      ).toThrow(RangeError);
    }
    expect(
      DevtoolsPanel({
        snapshot: snap,
        surface: { ...SURFACE, denied: { reason: 'gate-error', message: 'x' } },
      }),
    ).toBeDefined();
  });

  it('确定性 ×10：同一 snapshot 恒得同一渲染（逐字节）', () => {
    const metrics = drive(staged(1, 'pass'), committed(1, true), staged(2, 'block'));
    const first = renderOnce();
    for (let i = 0; i < 9; i++) {
      expect(renderOnce()).toBe(first);
    }
    function renderOnce(): string {
      const { container } = render(<DevtoolsPanel snapshot={metrics.snapshot()} surface={SURFACE} />);
      const html = container.innerHTML;
      cleanup();
      return html;
    }
  });
  it('rejects listed optional props whose descriptors disappear after ownKeys', () => {
    const snap = drive(staged(1, 'pass'), committed(1, true)).snapshot();
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const hideDescriptor = <T extends object>(target: T, hiddenKey: string): T =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === hiddenKey ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
    expect(() =>
      call(hideDescriptor({ snapshot: snap, surface: SURFACE, eventLimit: 1 }, 'surface') as unknown as Record<string, unknown>),
    ).toThrow(/devtools props\.surface must be an own data property/);
    expect(() =>
      call(hideDescriptor({ snapshot: snap, surface: SURFACE, eventLimit: 1 }, 'eventLimit') as unknown as Record<string, unknown>),
    ).toThrow(/devtools props\.eventLimit must be an own data property/);
  });

  it('rejects non-plain props instead of dropping inherited surface and eventLimit', () => {
    const snap = drive(staged(1, 'pass')).snapshot();
    const call = (props: unknown): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const inherited = Object.assign(
      Object.create({ surface: SURFACE, eventLimit: 0 }),
      { snapshot: snap },
    );
    expect(() => call(inherited)).toThrow(
      /devtools props must be an object with own data properties/,
    );
    class PanelProps {
      readonly snapshot = snap;
      readonly surface = SURFACE;
    }
    expect(() => call(new PanelProps())).toThrow(
      /devtools props must be an object with own data properties/,
    );
  });

  it('reads props, snapshot, zones, events and surface via own data descriptors without running getters', () => {
    const snap = drive(staged(1, 'pass'), committed(1, true)).snapshot();
    let reads = 0;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const propsWithGetter: Record<string, unknown> = {};
    Object.defineProperty(propsWithGetter, 'snapshot', {
      enumerable: true,
      get() {
        reads += 1;
        return snap;
      },
    });
    expect(() => call(propsWithGetter)).toThrow(RangeError);
    for (const field of ['eventLog', 'global'] as const) {
      const hostileSnapshot = { ...snap };
      Object.defineProperty(hostileSnapshot, field, {
        enumerable: true,
        get() {
          reads += 1;
          return snap[field];
        },
      });
      expect(() => call({ snapshot: hostileSnapshot })).toThrow(RangeError);
    }
    const hostileLog = [...snap.eventLog];
    Object.defineProperty(hostileLog, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return snap.eventLog[0];
      },
    });
    expect(() => call({ snapshot: { ...snap, eventLog: hostileLog } })).toThrow(RangeError);
    const entry = snap.eventLog[0]!;
    const hostileEntry = { ...entry };
    Object.defineProperty(hostileEntry, 'event', {
      enumerable: true,
      get() {
        reads += 1;
        return entry.event;
      },
    });
    expect(() => call({ snapshot: { ...snap, eventLog: [hostileEntry] } })).toThrow(RangeError);
    const hostileZones = [snap.global];
    Object.defineProperty(hostileZones, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return snap.global;
      },
    });
    expect(() => call({ snapshot: { ...snap, zones: hostileZones } })).toThrow(RangeError);
    const hostileZone = { ...snap.global };
    Object.defineProperty(hostileZone, 'counts', {
      enumerable: true,
      get() {
        reads += 1;
        return snap.global.counts;
      },
    });
    expect(() => call({ snapshot: { ...snap, zones: [hostileZone] } })).toThrow(RangeError);
    const baseDenied = { reason: 'blocked', message: 'blocked by gate' };
    const hostileDenied = { ...baseDenied };
    Object.defineProperty(hostileDenied, 'reason', {
      enumerable: true,
      get() {
        reads += 1;
        return baseDenied.reason;
      },
    });
    expect(() => call({ snapshot: snap, surface: { ...SURFACE, denied: hostileDenied } })).toThrow(RangeError);
    const hostileSurface = { ...SURFACE };
    Object.defineProperty(hostileSurface, 'zone', {
      enumerable: true,
      get() {
        reads += 1;
        return SURFACE.zone;
      },
    });
    expect(() => call({ snapshot: snap, surface: hostileSurface })).toThrow(RangeError);
    const hostileApplied = { ...SURFACE };
    Object.defineProperty(hostileApplied, 'applied', {
      enumerable: true,
      get() {
        reads += 1;
        return SURFACE.applied;
      },
    });
    expect(() => call({ snapshot: snap, surface: hostileApplied })).toThrow(RangeError);
    const surfaceWithoutProposals = {
      zone: SURFACE.zone,
      denied: SURFACE.denied,
      locked: SURFACE.locked,
      queueFrames: SURFACE.queueFrames,
      resyncRequired: SURFACE.resyncRequired,
    };
    expect(() => call({ snapshot: snap, surface: surfaceWithoutProposals })).toThrow(RangeError);
    for (const proposalKey of ['applied', 'staged'] as const) {
      for (const badProposal of [42, 'p1', [], new Date()]) {
        expect(() =>
          call({ snapshot: snap, surface: { ...SURFACE, [proposalKey]: badProposal } }),
        ).toThrow(RangeError);
      }
    }
    const proposalReads = { applied: 0, staged: 0 };
    const appliedAccessor = { foo: 1 } as Record<string, unknown>;
    Object.defineProperty(appliedAccessor, 'irPrime', {
      enumerable: true,
      get() {
        proposalReads.applied += 1;
        return { id: 'r', type: 'Text', props: {}, slots: {} };
      },
    });
    expect(() =>
      call({ snapshot: snap, surface: { ...SURFACE, applied: appliedAccessor } }),
    ).toThrow(/devtools surface\.applied\.irPrime must be an own data property/);
    const stagedVerdictAccessor = {
      irPrime: { id: 'r', type: 'Text', props: {}, slots: {} },
    } as Record<string, unknown>;
    Object.defineProperty(stagedVerdictAccessor, 'verdict', {
      enumerable: true,
      get() {
        proposalReads.staged += 1;
        return 'pass';
      },
    });
    expect(() =>
      call({ snapshot: snap, surface: { ...SURFACE, staged: stagedVerdictAccessor } }),
    ).toThrow(/devtools surface\.staged\.verdict must be an own data property/);
    expect(proposalReads).toEqual({ applied: 0, staged: 0 });
    for (const badProposal of [
      { ...SURFACE, applied: { foo: 1 } },
      { ...SURFACE, staged: { verdict: 'pass' } },
      { ...SURFACE, staged: { verdict: 'bogus', irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } } },
      { ...SURFACE, staged: { verdict: 1, irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } } },
      { ...SURFACE, applied: { irPrime: { id: 'r', type: 'Text', props: {}, slots: {} }, extra: true } },
      {
        ...SURFACE,
        staged: {
          verdict: 'pass',
          irPrime: { id: 'r', type: 'Text', props: {}, slots: {} },
          [Symbol('extra')]: true,
        },
      },
      {
        ...SURFACE,
        staged: (() => {
          const hidden = { verdict: 'pass', irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } };
          Object.defineProperty(hidden, 'hiddenExtra', { value: true, enumerable: false });
          return hidden;
        })(),
      },
    ]) {
      expect(() => call({ snapshot: snap, surface: badProposal })).toThrow(RangeError);
    }
    expect(() =>
      call({
        snapshot: snap,
        surface: {
          ...SURFACE,
          applied: { irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } },
          staged: { verdict: 'transform', irPrime: { id: 'r', type: 'Text', props: {}, slots: {} } },
        },
      }),
    ).not.toThrow();
    const propsWithLimit: Record<string, unknown> = { snapshot: snap };
    Object.defineProperty(propsWithLimit, 'eventLimit', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    expect(() => call(propsWithLimit)).toThrow(RangeError);
    const { proxy: revoked, revoke } = Proxy.revocable(snap, {});
    revoke();
    expect(() => call({ snapshot: revoked })).toThrow(RangeError);
    const rejects = (props: unknown): void => {
      expect(() => call(props as Record<string, unknown>)).toThrow(RangeError);
    };
    rejects({ snapshot: null });
    rejects({ snapshot: 42 });
    rejects({ snapshot: snap, surface: 'bad' });
    const badSurfaces: Record<string, unknown>[] = [
      { ...SURFACE, zone: 1 },
      { ...SURFACE, zone: '' },
      { ...SURFACE, zone: '   ' },
      { ...SURFACE, zone: '*' },
      { ...SURFACE, locked: 'yes' },
      { ...SURFACE, queueFrames: '2' },
      { ...SURFACE, queueFrames: -1 },
      { ...SURFACE, queueFrames: 1.5 },
      { ...SURFACE, queueFrames: Number.NaN },
      { ...SURFACE, queueFrames: Number.POSITIVE_INFINITY },
      { ...SURFACE, queueFrames: Number.MAX_SAFE_INTEGER + 1 },
      { ...SURFACE, resyncRequired: 'no' },
      { ...SURFACE, denied: 'blocked' },
      { ...SURFACE, denied: { reason: 1 } },
    ];
    for (const badSurface of badSurfaces) {
      rejects({ snapshot: snap, surface: badSurface });
    }
    rejects({ snapshot: Object.assign([], snap) });
    rejects({ snapshot: snap, surface: Object.assign([], SURFACE) });
    rejects({ snapshot: snap, surface: { ...SURFACE, denied: Object.assign([], baseDenied) } });
    rejects({ snapshot: snap, eventLimit: '1' });
    rejects({ snapshot: { ...snap, eventLog: null } });
    rejects({ snapshot: { ...snap, eventLog: {} } });
    rejects({ snapshot: { ...snap, global: [] } });
    rejects({ snapshot: { ...snap, global: null } });
    rejects({ snapshot: { ...snap, zones: {} } });
    rejects({ snapshot: { ...snap, global: { ...snap.global, extra: () => 1 } } });
    const snapWithoutPerf = { ...snap } as Record<string, unknown>;
    delete snapWithoutPerf['perf'];
    rejects({ snapshot: snapWithoutPerf });
    rejects({ snapshot: { ...snap, perf: null } });
    rejects({ snapshot: { ...snap, perf: {} } });
    rejects({ snapshot: { ...snap, perf: '[]' } });
    const badPerfEntries: unknown[] = [
      { samples: 1, minMs: 0, maxMs: 0, meanMs: 0 },
      { label: '   ', samples: 1, minMs: 0, maxMs: 0, meanMs: 0 },
      { label: 'gate', samples: 0, minMs: 0, maxMs: 0, meanMs: 0 },
      { label: 'gate', samples: 1.5, minMs: 0, maxMs: 0, meanMs: 0 },
      { label: 'gate', samples: 1, minMs: -1, maxMs: 0, meanMs: 0 },
      { label: 'gate', samples: 1, minMs: 0, maxMs: Number.NaN, meanMs: 0 },
      { label: 'gate', samples: 2, minMs: 2, maxMs: 1, meanMs: 1.5 },
      { label: 'gate', samples: 2, minMs: 1, maxMs: 2, meanMs: 3 },
      { label: 'gate', samples: 1, minMs: 0, maxMs: 0, meanMs: 0, extra: true },
    ];
    for (const entry of badPerfEntries) {
      rejects({ snapshot: { ...snap, perf: [entry] } });
    }
    rejects({
      snapshot: {
        ...snap,
        perf: [
          { label: 'gate', samples: 1, minMs: 0, maxMs: 0, meanMs: 0 },
          { label: 'gate', samples: 1, minMs: 0, maxMs: 0, meanMs: 0 },
        ],
      },
    });
    let perfReads = 0;
    const perfAccessor = { ...snap } as Record<string, unknown>;
    Object.defineProperty(perfAccessor, 'perf', {
      enumerable: true,
      get() {
        perfReads += 1;
        return [];
      },
    });
    rejects({ snapshot: perfAccessor });
    expect(perfReads).toBe(0);
    expect(
      call({
        snapshot: {
          ...snap,
          perf: [{ label: 'gate', samples: 2, minMs: 1, maxMs: 3, meanMs: 2 }],
        },
      }),
    ).toBeDefined();
    const cyclicZone = { ...snap.global } as Record<string, unknown>;
    cyclicZone['self'] = cyclicZone;
    rejects({ snapshot: { ...snap, zones: [cyclicZone] } });
    const { proxy: revokedChild, revoke: revokeChild } = Proxy.revocable({}, {});
    revokeChild();
    rejects({ snapshot: { ...snap, zones: [revokedChild] } });
    const throwingKeys = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('hostile keys');
        },
      },
    );
    rejects({ snapshot: { ...snap, zones: [throwingKeys] } });
    rejects({ snapshot: { ...snap, global: new Date() } });
    rejects({ snapshot: { ...snap, zones: [new Map()] } });
    rejects({ snapshot: { ...snap, eventLog: [new Set()] } });
    const customProto = Object.create({ counts: snap.global.counts }) as Record<string, unknown>;
    rejects({ snapshot: { ...snap, global: customProto } });
    const sparseLog: unknown[] = [];
    sparseLog.length = 1;
    rejects({ snapshot: { ...snap, eventLog: sparseLog } });
    expect(reads).toBe(0);
    expect(call({ snapshot: snap })).toBeDefined();
    expect(call({ snapshot: snap, surface: { ...SURFACE, denied: baseDenied }, eventLimit: 1 })).toBeDefined();
    expect(call({ snapshot: snap, surface: undefined })).toBeDefined();
  });

  it('snapshotData 保留隐藏非枚举自有数据字段而不静默丢弃', () => {
    const metrics = drive(staged(1, 'pass'), committed(1, true));
    const snap = metrics.snapshot() as unknown as Record<string, unknown>;
    const globalRaw = snap['global'] as Record<string, unknown>;
    const hiddenGlobal: Record<string, unknown> = { ...globalRaw };
    delete hiddenGlobal['counts'];
    Object.defineProperty(hiddenGlobal, 'counts', {
      value: globalRaw['counts'],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const hiddenSnapshot = { ...snap, global: hiddenGlobal } as unknown as Parameters<
      typeof DevtoolsPanel
    >[0]['snapshot'];
    render(<DevtoolsPanel snapshot={hiddenSnapshot} />);
    expect(textOf('devtools-count-proposals')).toBe('proposals 1');
  });

  it('snapshotData rejects arrays carrying extra own named or symbol properties', () => {
    const snap = drive(staged(1, 'pass'), committed(1, true)).snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    for (const enumerable of [true, false]) {
      const zones = [...(snap['zones'] as unknown[])];
      Object.defineProperty(zones, 'extra', { value: 'hidden', enumerable, configurable: true });
      expect(() => call({ snapshot: { ...snap, zones } })).toThrow(RangeError);
    }
    const symbolZones = [...(snap['zones'] as unknown[])] as unknown[] & Record<symbol, unknown>;
    symbolZones[Symbol('extra')] = 'hidden';
    expect(() => call({ snapshot: { ...snap, zones: symbolZones } })).toThrow(RangeError);
    expect(call({ snapshot: snap })).toBeDefined();
  });

  it('snapshotData rejects sparse arrays before scanning index descriptors', () => {
    const snap = drive(staged(1, 'pass'), committed(1, true)).snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: {} };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => call({ snapshot: { ...snap, zones: forged } })).toThrow(/must not be sparse/);
    expect(reads).toBe(0);
  });

  it('rejects malformed eventLog entries instead of crashing or rendering untrusted fields', () => {
    const snap = drive(staged(1, 'pass'), committed(1, true)).snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const event = (value: Record<string, unknown>) => ({ seq: 1, event: { zone: 'main', ...value } });
    const badEntries: unknown[] = [
      null,
      [],
      {},
      { seq: '1', event: { kind: 'staged', zone: 'main', proposalId: 'p1', verdict: 'pass' } },
      { seq: 0, event: { kind: 'staged', zone: 'main', proposalId: 'p1', verdict: 'pass' } },
      { seq: 1.5, event: { kind: 'staged', zone: 'main', proposalId: 'p1', verdict: 'pass' } },
      { seq: 1, event: null },
      { seq: 1, event: { kind: 'bogus', zone: 'main' } },
      { seq: 1, event: { kind: 'staged', zone: 1, proposalId: 'p1', verdict: 'pass' } },
      event({ kind: 'staged', proposalId: 1, verdict: 'pass' }),
      event({ kind: 'staged', proposalId: 'p1', verdict: 'bogus' }),
      event({ kind: 'stage-denied', reason: 'bogus' }),
      event({ kind: 'staged-aborted', proposalId: 'p1', reason: 'bogus' }),
      event({ kind: 'committed', proposalId: 'p1', userConfirmed: 'yes' }),
      event({ kind: 'reverted', restoredProposalId: 'p1', steps: '1' }),
      event({ kind: 'revert-failed', reason: 'bogus', steps: 1 }),
      event({ kind: 'revert-failed', reason: 'no-snapshot', steps: -1 }),
      event({ kind: 'snapshot-evicted', proposalId: null }),
      event({ kind: 'zone-locked', abortedStagedId: 5 }),
      event({ kind: 'staged', proposalId: 'p1', verdict: 'pass' }),
      event({ kind: 'staged', proposalId: 'p1', seq: 1, verdict: 'pass', extra: 1 }),
      event({ kind: 'staged', zone: '', proposalId: 'p1', seq: 1, verdict: 'pass' }),
      event({ kind: 'staged', zone: '   ', proposalId: 'p1', seq: 1, verdict: 'pass' }),
      event({ kind: 'staged', zone: '*', proposalId: 'p1', seq: 1, verdict: 'pass' }),
      event({ kind: 'staged', proposalId: '   ', verdict: 'pass' }),
      event({ kind: 'staged-aborted', proposalId: '\t', reason: 'user-abort' }),
      {
        seq: 1,
        event: { kind: 'committed', zone: 'main', proposalId: '  ', committedSeq: 1, supersededId: null, userConfirmed: true },
      },
      {
        seq: 1,
        event: { kind: 'committed', zone: 'main', proposalId: 'p1', committedSeq: 1, supersededId: '  ', userConfirmed: true },
      },
      {
        seq: 1,
        event: { kind: 'reverted', zone: 'main', restoredProposalId: '  ', revertedProposalId: null, cancelledInflight: 0, steps: 1 },
      },
      {
        seq: 1,
        event: { kind: 'reverted', zone: 'main', restoredProposalId: 'p1', revertedProposalId: '  ', cancelledInflight: 0, steps: 1 },
      },
      event({ kind: 'snapshot-evicted', proposalId: '   ' }),
      event({ kind: 'zone-locked', abortedStagedId: '   ' }),
      event({ kind: 'committed', proposalId: 'p1', userConfirmed: true }),
      event({ kind: 'reverted', restoredProposalId: 'p1', steps: 1 }),
      event({ kind: 'reverted', restoredProposalId: 'p1', revertedProposalId: null, cancelledInflight: 0, steps: 0 }),
    ];
    for (const bad of badEntries) {
      expect(() => call({ snapshot: { ...snap, eventLog: [bad] } })).toThrow(RangeError);
    }
    const validEvents: SessionEvent[] = [
      staged(1, 'pass'),
      { kind: 'stage-denied', zone: 'main', reason: 'user-lock', seq: 2 },
      { kind: 'staged-aborted', zone: 'main', proposalId: 'p1', reason: 'user-abort', seq: 3 },
      committed(1, true),
      reverted(),
      { kind: 'revert-failed', zone: 'main', reason: 'snapshot-corrupted', steps: 1 },
      { kind: 'snapshot-evicted', zone: 'main', proposalId: 'p1' },
      { kind: 'zone-locked', zone: 'main', abortedStagedId: null },
      { kind: 'zone-unlocked', zone: 'main' },
    ];
    const validLog = validEvents.map((entry, index) => ({ seq: index + 1, event: entry }));
    expect(call({ snapshot: { ...snap, eventLog: validLog } })).toBeDefined();
  });

  it('rejects duplicate eventLog seq values instead of rendering duplicate React keys', () => {
    const snap = new SessionMetrics().snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const duplicate = [
      { seq: 1, event: { kind: 'zone-unlocked', zone: 'main' } },
      { seq: 1, event: { kind: 'zone-unlocked', zone: 'main' } },
    ];
    expect(() => call({ snapshot: { ...snap, eventLog: duplicate } })).toThrow(
      /eventLog contains duplicate seq 1/,
    );
  });

  it('rejects inconsistent DevtoolsPanel aggregates, rates, health, and eventLog ordering', () => {
    const snap = new SessionMetrics().snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const globalRaw = snap['global'] as Record<string, unknown>;
    const countsRaw = globalRaw['counts'] as Record<string, unknown>;
    const ratesRaw = globalRaw['rates'] as Record<string, unknown>;
    const healthRaw = globalRaw['health'] as Record<string, unknown>;
    expect(call({ snapshot: snap })).toBeDefined();
    expect(() =>
      call({ snapshot: { ...snap, global: { ...globalRaw, rates: { ...ratesRaw, interactionRate: 0.5 } } } }),
    ).toThrow(/rates\.interactionRate must match counts/);
    expect(() =>
      call({
        snapshot: {
          ...snap,
          global: { ...globalRaw, health: { ...healthRaw, engagementGate: 'pass' } },
        },
      }),
    ).toThrow(/health must be insufficient-data/);
    expect(() =>
      call({
        snapshot: {
          ...snap,
          global: { ...globalRaw, everInteracted: true },
        },
      }),
    ).toThrow(/everInteracted must equal/);
    const zoneRaw = { ...globalRaw, zone: 'main' };
    expect(() =>
      call({
        snapshot: {
          ...snap,
          zones: [zoneRaw],
          global: {
            ...globalRaw,
            counts: { ...countsRaw, proposals: 1 },
            rates: { ...ratesRaw, interactionRate: 0 },
            health: { ...healthRaw, engagementGate: 'fail' },
          },
        },
      }),
    ).toThrow(/global\.counts\.proposals must equal the sum of zone counts/);
    expect(() =>
      call({
        snapshot: {
          ...snap,
          eventLog: [
            { seq: 2, event: { kind: 'zone-unlocked', zone: 'main' } },
            { seq: 1, event: { kind: 'zone-unlocked', zone: 'main' } },
          ],
        },
      }),
    ).toThrow(/eventLog seq 1 must be strictly increasing/);
  });

  it('rejects malformed global/zones report shapes instead of crashing during render', () => {
    const snap = new SessionMetrics().snapshot() as unknown as Record<string, unknown>;
    const globalRaw = snap['global'] as Record<string, unknown>;
    const countsRaw = globalRaw['counts'] as Record<string, unknown>;
    const ratesRaw = globalRaw['rates'] as Record<string, unknown>;
    const healthRaw = globalRaw['health'] as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const badReports: Record<string, unknown>[] = [
      {},
      { ...globalRaw, zone: 1 },
      { ...globalRaw, counts: null },
      { ...globalRaw, counts: [] },
      { ...globalRaw, counts: { ...countsRaw, proposals: '1' } },
      { ...globalRaw, counts: { ...countsRaw, proposals: -1 } },
      { ...globalRaw, counts: { ...countsRaw, proposals: 1.5 } },
      { ...globalRaw, counts: { ...countsRaw, edits: undefined } },
      { ...globalRaw, rates: null },
      { ...globalRaw, rates: { ...ratesRaw, rollbackRate: '0.5' } },
      { ...globalRaw, health: null },
      { ...globalRaw, health: { ...healthRaw, engagementGate: 'maybe' } },
      { ...globalRaw, health: { ...healthRaw, falseGreenRisk: 'no' } },
      { ...globalRaw, everInteracted: 'yes' },
      { ...globalRaw, pendingProposalId: 3 },
      { ...globalRaw, pendingProposalId: '' },
      { ...globalRaw, pendingProposalId: '   ' },
    ];
    for (const bad of badReports) {
      expect(() => call({ snapshot: { ...snap, global: bad } })).toThrow(RangeError);
      expect(() => call({ snapshot: { ...snap, zones: [bad] } })).toThrow(RangeError);
    }
    expect(() => call({ snapshot: { ...snap, zones: [null] } })).toThrow(RangeError);
    expect(() => call({ snapshot: { ...snap, zones: [[]] } })).toThrow(RangeError);
    expect(() => call({ snapshot: { ...snap, global: { ...globalRaw, zone: 'main' } } })).toThrow(
      /global\.zone must be "\*"/,
    );
    const zoneReport = { ...globalRaw, zone: 'main' };
    expect(() => call({ snapshot: { ...snap, zones: [{ ...zoneReport, zone: '*' }] } })).toThrow(
      /non-empty string and not "\*"/,
    );
    expect(() => call({ snapshot: { ...snap, zones: [{ ...zoneReport, zone: '' }] } })).toThrow(
      /non-empty string and not "\*"/,
    );
    expect(() => call({ snapshot: { ...snap, zones: [{ ...zoneReport, zone: '   ' }] } })).toThrow(
      /non-empty string and not "\*"/,
    );
    expect(() => call({ snapshot: { ...snap, zones: [zoneReport, { ...zoneReport }] } })).toThrow(
      /duplicate zone "main"/,
    );
    const valid = call({ snapshot: snap });
    expect(valid).toBeDefined();
    expect(call({ snapshot: { ...snap, zones: [zoneReport] } })).toBeDefined();
    expect(() => call({ snapshot: { ...snap, global: { ...globalRaw, extra: 'x' } } })).toThrow(
      /global has unknown key "extra"/,
    );
    expect(() =>
      call({ snapshot: { ...snap, global: { ...globalRaw, counts: { ...countsRaw, extra: 1 } } } }),
    ).toThrow(/counts has unknown key "extra"/);
    expect(() =>
      call({ snapshot: { ...snap, global: { ...globalRaw, rates: { ...ratesRaw, extra: null } } } }),
    ).toThrow(/rates has unknown key "extra"/);
    expect(() =>
      call({ snapshot: { ...snap, global: { ...globalRaw, health: { ...healthRaw, extra: true } } } }),
    ).toThrow(/health has unknown key "extra"/);
    expect(() =>
      call({
        snapshot: {
          ...snap,
          eventLog: [
            {
              seq: 1,
              extra: true,
              event: { kind: 'staged', zone: 'main', proposalId: 'p1', seq: 1, verdict: 'pass' },
            },
          ],
        },
      }),
    ).toThrow(/eventLog\[0\] has unknown key "extra"/);
  });

  it('rejects whitespace-padded reserved zone names in zones, surface, and events', () => {
    const snap = new SessionMetrics().snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const globalRaw = snap['global'] as Record<string, unknown>;
    for (const zone of [' * ', '\t*\n', '* ']) {
      expect(() => call({ snapshot: { ...snap, zones: [{ ...globalRaw, zone }] } })).toThrow(
        /non-empty string and not "\*"/,
      );
      expect(() => call({ snapshot: snap, surface: { ...SURFACE, zone } })).toThrow(
        /surface\.zone must be a non-empty string and not "\*"/,
      );
      expect(() =>
        call({
          snapshot: {
            ...snap,
            eventLog: [{ seq: 1, event: { kind: 'zone-unlocked', zone } }],
          },
        }),
      ).toThrow(/event\.zone must be a non-empty string and not "\*"/);
    }
  });

  it('rejects unknown envelope fields and symbol keys on props, snapshot, surface, and denied', () => {
    const snap = drive(staged(1, 'pass')).snapshot() as unknown as Record<string, unknown>;
    const call = (props: unknown): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    expect(call({ snapshot: snap, surface: SURFACE })).toBeDefined();

    const propsWithSymbol: Record<PropertyKey, unknown> = { snapshot: snap };
    propsWithSymbol[Symbol('injected')] = true;
    expect(() => call(propsWithSymbol)).toThrow(/devtools props must not contain symbol keys/);
    expect(() => call({ snapshot: snap, extra: true })).toThrow(/devtools props has unknown key "extra"/);

    expect(() => call({ snapshot: { ...snap, injected: true } })).toThrow(
      /props\.snapshot has unknown key "injected"/,
    );
    const hiddenSnapshot: Record<string, unknown> = { ...snap };
    Object.defineProperty(hiddenSnapshot, 'injected', { value: true, enumerable: false });
    expect(() => call({ snapshot: hiddenSnapshot })).toThrow(
      /props\.snapshot has unknown key "injected"/,
    );

    expect(() => call({ snapshot: snap, surface: { ...SURFACE, bypass: true } })).toThrow(
      /devtools surface has unknown key "bypass"/,
    );
    expect(() =>
      call({
        snapshot: snap,
        surface: { ...SURFACE, denied: { reason: 'blocked', message: 'x', bypass: true } },
      }),
    ).toThrow(/devtools surface\.denied has unknown key "bypass"/);
    expect(() =>
      call({ snapshot: snap, surface: { ...SURFACE, denied: { reason: 'blocked' } } }),
    ).toThrow(/devtools surface\.denied\.message must be/);
  });

  it('rejects non-JSON primitives and non-finite numbers in injected snapshot data', () => {
    const snap = drive(staged(1, 'pass')).snapshot() as unknown as Record<string, unknown>;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    const withProposalCount = (bad: unknown): Record<string, unknown> => {
      const global = snap['global'] as Record<string, unknown>;
      const counts = { ...(global['counts'] as Record<string, unknown>), proposals: bad };
      return { ...snap, global: { ...global, counts } };
    };
    for (const bad of [undefined, Symbol('x'), BigInt(1), Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => call({ snapshot: withProposalCount(bad) })).toThrow(RangeError);
    }
    expect(call({ snapshot: snap })).toBeDefined();
  });

  it('rejects symbol keys in injected snapshot records instead of dropping them', () => {
    const snap = drive(staged(1, 'pass')).snapshot() as unknown as Record<string, unknown>;
    const eventLog = snap['eventLog'] as unknown as Record<string, unknown>[];
    const entry: Record<PropertyKey, unknown> = { ...eventLog[0]! };
    entry[Symbol('extra')] = true;
    const call = (props: Record<string, unknown>): unknown =>
      DevtoolsPanel(props as unknown as Parameters<typeof DevtoolsPanel>[0]);
    expect(() => call({ snapshot: { ...snap, eventLog: [entry] } })).toThrow(RangeError);
  });
});

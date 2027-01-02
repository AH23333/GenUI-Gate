import { useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { DevtoolsPanel, GateSurface } from '@genui/gate-react';
import type { SurfaceController, SurfaceState } from '@genui/gate-react';
import type { LoopBridge } from './bridge';
import { demoCatalog } from './catalog';
import { DEMO_GOALS } from './params';

function formatRate(rate: number | null): string {
  return rate === null ? '—' : rate.toFixed(2);
}

export interface DemoAppProps {
  /** 闭环桥（GateSurface 结构化控制器 + 提议入口） */
  readonly bridge: LoopBridge;
}

interface SafeDemoBridge extends SurfaceController {
  getLoop(): ReturnType<LoopBridge['getLoop']>;
  propose(goal: Parameters<LoopBridge['propose']>[0]): ReturnType<LoopBridge['propose']>;
  lock(): void;
  unlock(): void;
  revert(steps?: number): ReturnType<LoopBridge['revert']>;
}

function readOwnDataField(target: unknown, key: string, label: string): unknown {
  if (target === null || typeof target !== 'object') {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function lookupDataMethod(target: unknown, name: string, label: string): (...args: unknown[]) => unknown {
  if (target === null || typeof target !== 'object') {
    throw new RangeError(`demo-app: ${label} must expose own data methods`);
  }
  let current: object | null = target as object;
  for (let depth = 0; current !== null && depth < 64; depth++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, name);
    } catch {
      throw new RangeError(`demo-app: ${label}.${name} must be an own data method`);
    }
    if (descriptor !== undefined) {
      if (!('value' in descriptor) || typeof descriptor.value !== 'function') {
        throw new RangeError(`demo-app: ${label}.${name} must be an own data method`);
      }
      return descriptor.value as (...args: unknown[]) => unknown;
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      throw new RangeError(`demo-app: ${label}.${name} must be an own data method`);
    }
  }
  throw new RangeError(`demo-app: ${label}.${name} must be an own data method`);
}

const bridgeSnapshotCache = new WeakMap<object, SafeDemoBridge>();

function snapshotDemoBridge(bridge: unknown): SafeDemoBridge {
  if (bridge === null || typeof bridge !== 'object') {
    throw new RangeError('demo-app: bridge must be an object with own data methods');
  }
  const cached = bridgeSnapshotCache.get(bridge as object);
  if (cached !== undefined) return cached;
  const subscribe = lookupDataMethod(bridge, 'subscribe', 'bridge');
  const getSnapshot = lookupDataMethod(bridge, 'getSnapshot', 'bridge');
  const confirm = lookupDataMethod(bridge, 'confirm', 'bridge');
  const abortPreview = lookupDataMethod(bridge, 'abortPreview', 'bridge');
  const getLoop = lookupDataMethod(bridge, 'getLoop', 'bridge');
  const propose = lookupDataMethod(bridge, 'propose', 'bridge');
  const lock = lookupDataMethod(bridge, 'lock', 'bridge');
  const unlock = lookupDataMethod(bridge, 'unlock', 'bridge');
  const revert = lookupDataMethod(bridge, 'revert', 'bridge');
  const snapshot: SafeDemoBridge = {
    subscribe: (listener: () => void) => {
      const cleanup = subscribe.call(bridge, listener);
      if (typeof cleanup !== 'function') {
        throw new RangeError('demo-app: bridge.subscribe must return an unsubscribe function');
      }
      return cleanup as () => void;
    },
    getSnapshot: () => getSnapshot.call(bridge) as SurfaceState,
    confirm: () => confirm.call(bridge) as ReturnType<SurfaceController['confirm']>,
    abortPreview: () => abortPreview.call(bridge) as ReturnType<SurfaceController['abortPreview']>,
    getLoop: () => getLoop.call(bridge) as ReturnType<LoopBridge['getLoop']>,
    propose: (goal) => propose.call(bridge, goal) as ReturnType<LoopBridge['propose']>,
    lock: () => {
      lock.call(bridge);
    },
    unlock: () => {
      unlock.call(bridge);
    },
    revert: (steps = 1) => revert.call(bridge, steps) as ReturnType<LoopBridge['revert']>,
  };
  bridgeSnapshotCache.set(bridge as object, snapshot);
  return snapshot;
}

function snapshotDemoAppProps(props: DemoAppProps): SafeDemoBridge {
  if (props === null || typeof props !== 'object') {
    throw new RangeError('demo-app: props must be an object with own data properties');
  }
  let keys: (string | symbol)[];
  try {
    const proto = Object.getPrototypeOf(props);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('demo-app: props must be a plain object');
    }
    keys = Reflect.ownKeys(props);
  } catch {
    throw new RangeError('demo-app: props must be an object with own data properties');
  }
  const knownKeys = ['bridge'] as const;
  for (const key of keys) {
    if (typeof key !== 'string' || !(knownKeys as readonly string[]).includes(key)) {
      throw new RangeError(
        `demo-app: props has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`,
      );
    }
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(props, 'bridge');
  } catch {
    throw new RangeError('demo-app: props.bridge must be an own data property');
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError('demo-app: props.bridge must be an own data property');
  }
  return snapshotDemoBridge(descriptor.value);
}

function readLockedState(rawState: unknown): boolean {
  if (rawState === null || typeof rawState !== 'object') {
    throw new RangeError('demo-app: snapshot must be an own data object');
  }
  const locked = readOwnDataField(rawState, 'locked', 'demo-app: snapshot');
  if (typeof locked !== 'boolean') {
    throw new RangeError('demo-app: snapshot.locked must be an own data boolean');
  }
  return locked;
}

interface MetricsView {
  readonly snapshot: Parameters<typeof DevtoolsPanel>[0]['snapshot'];
  readonly proposals: number;
  readonly committed: number;
  readonly rollback: number;
  readonly interactionRate: number | null;
}

function readMetricNumber(record: unknown, key: string, label: string): number {
  const value = readOwnDataField(record, key, label);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`demo-app: ${label}.${key} must be an own data number`);
  }
  return value;
}

function readMetricsView(loop: unknown): MetricsView {
  if (loop === null || typeof loop !== 'object') {
    throw new RangeError('demo-app: loop.metrics must be an own data property');
  }
  const metrics = readOwnDataField(loop, 'metrics', 'demo-app: loop');
  const snapshotMethod = lookupDataMethod(metrics, 'snapshot', 'metrics');
  const snapshot = snapshotMethod.call(metrics);
  const global = readOwnDataField(snapshot, 'global', 'demo-app: metrics snapshot');
  const counts = readOwnDataField(global, 'counts', 'demo-app: metrics snapshot.global');
  const rates = readOwnDataField(global, 'rates', 'demo-app: metrics snapshot.global');
  const interactionRate = readOwnDataField(rates, 'interactionRate', 'demo-app: metrics snapshot.global.rates');
  if (interactionRate !== null && (typeof interactionRate !== 'number' || !Number.isFinite(interactionRate))) {
    throw new RangeError(
      'demo-app: metrics snapshot.global.rates.interactionRate must be an own data number or null',
    );
  }
  return {
    snapshot: snapshot as Parameters<typeof DevtoolsPanel>[0]['snapshot'],
    proposals: readMetricNumber(counts, 'proposals', 'demo-app: metrics snapshot.global.counts'),
    committed: readMetricNumber(counts, 'committed', 'demo-app: metrics snapshot.global.counts'),
    rollback: readMetricNumber(counts, 'rollback', 'demo-app: metrics snapshot.global.counts'),
    interactionRate,
  };
}

/**
 * 闭环 demo 主界面（v3 §6-M1）：
 *
 * - header：标题 + metrics 一行（proposals / committed / rollbacks / interactionRate）；
 * - 左栏：5 个确定性 goal 提议按钮 + zone Lock/Unlock 切换；
 * - 主区：`GateSurface`（pending-inert 预览 + Apply/Discard + fallback + 空态）+ Revert 按钮；
 * - metrics 行在渲染体由 `bridge.getLoop().metrics.snapshot()` 派生——
 *   所有影响 counts 的 session 事件必伴 SurfaceState 变化（同步经 sync() 通知重渲染）。
 */
export function DemoApp(rawProps: DemoAppProps): ReactElement {
  const bridge = snapshotDemoAppProps(rawProps);
  const state = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
  const locked = readLockedState(state);
  const metrics = readMetricsView(bridge.getLoop());
  return (
    <div className="demo-app" data-zone-locked={locked ? 'true' : 'false'}>
      <header className="demo-header">
        <h1>GenUI Gate — closed-loop demo</h1>
        <p className="demo-metrics" data-testid="metrics-line">
          proposals {metrics.proposals} · committed {metrics.committed} · rollbacks{' '}
          {metrics.rollback} · interactionRate {formatRate(metrics.interactionRate)}
        </p>
      </header>
      <div className="demo-body">
        <nav className="demo-goals">
          {DEMO_GOALS.map((demoGoal) => (
            <button
              key={demoGoal.key}
              type="button"
              data-goal={demoGoal.key}
              onClick={() => bridge.propose(demoGoal.goal)}
            >
              {demoGoal.label}
            </button>
          ))}
          <button
            type="button"
            data-lock-toggle=""
            onClick={() => (locked ? bridge.unlock() : bridge.lock())}
          >
            {locked ? 'Unlock zone' : 'Lock zone'}
          </button>
        </nav>
        <main className="demo-main">
          <GateSurface
            controller={bridge}
            catalog={demoCatalog}
            pendingBadge="Pending review"
            empty={<p data-testid="demo-empty">No proposal yet — pick a goal on the left.</p>}
          />
          <button type="button" data-revert="" onClick={() => bridge.revert(1)}>
            Revert last commit
          </button>
        </main>
      </div>
      <section className="demo-devtools" data-testid="demo-devtools">
        <DevtoolsPanel snapshot={metrics.snapshot} surface={state} />
      </section>
    </div>
  );
}
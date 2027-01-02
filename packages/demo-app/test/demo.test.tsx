// @vitest-environment jsdom
import { act } from 'react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ClosedLoop, createDemoRules, DEMO_SURFACE_ID } from '@genui/proposer-example';
import type { IRNode } from '@genui/ir';
import { IrView } from '@genui/gate-react';
import { LoopBridge } from '../src/bridge';
import { demoCatalog } from '../src/catalog';
import { DemoApp } from '../src/DemoApp';

// Each deterministic UI case repeats full jsdom render/interaction cycles;
// allow for the same worker contention handled by the CLI integration tests.
vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanup);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function renderDemo(): { bridge: LoopBridge } {
  const loop = new ClosedLoop({ rules: createDemoRules(), surfaceId: DEMO_SURFACE_ID });
  const bridge = new LoopBridge(loop);
  render(<DemoApp bridge={bridge} />);
  return { bridge };
}

function clickGoal(key: string): void {
  fireEvent.click(document.querySelector(`[data-goal="${key}"]`)!);
}

function clickApply(): void {
  fireEvent.click(screen.getByText('Apply'));
}

function metricsLine(): string {
  return screen.getByTestId('metrics-line').textContent ?? '';
}

function queryFallbackReason(): string | null {
  return document.querySelector('[data-genui-fallback]')?.getAttribute('data-genui-denied-reason') ?? null;
}

describe('DemoApp（闭环 demo：提议 → Gate → 预览 → 确认 → 回滚）', () => {
  it('初始空态 + metrics 行（interactionRate 无数据显示 —）', () => {
    renderDemo();
    expect(screen.getByTestId('demo-empty')).toBeTruthy();
    expect(metricsLine()).toBe('proposals 0 · committed 0 · rollbacks 0 · interactionRate —');
  });

  it('提议后：pending-inert 预览 + Pending review 标注 + 确认条，applied 尚未渲染', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    const pending = document.querySelector('[data-genui-pending]');
    expect(pending).not.toBeNull();
    expect(pending?.hasAttribute('inert')).toBe(true);
    expect(screen.getByText('Pending review')).toBeTruthy();
    expect(screen.getByText('Apply')).toBeTruthy();
    expect(screen.getByText('Discard')).toBeTruthy();
    expect(screen.queryByText('Golden Dragon')).not.toBeNull(); // 预览内可见
    expect(document.querySelector('[data-genui-confirm-bar]')).not.toBeNull();
  });

  it('确认（Apply）→ inert 摘除、卡片渲染、metrics 更新', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(screen.getByText('Golden Dragon')).toBeTruthy();
    expect(screen.getByText('Sushi Kaido')).toBeTruthy();
    expect(metricsLine()).toBe('proposals 1 · committed 1 · rollbacks 0 · interactionRate 1.00');
  });

  it('筛选 chip 增量：Open now 渲染于 Restaurants 之前（DOM 顺序）', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('add-filter-chip');
    clickApply();
    const chip = screen.getByText('Open now');
    const title = screen.getByText('Restaurants');
    expect(chip.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('餐馆详情增量：footer 挂载详情卡', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('show-restaurant-details');
    clickApply();
    expect(screen.getByText('1.2 km')).toBeTruthy();
    expect(screen.getByText('25-35 min')).toBeTruthy();
  });

  it('拒绝（Discard）→ 回到 applied 基线，metrics 不记 commit', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('add-filter-chip');
    fireEvent.click(screen.getByText('Discard'));
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(screen.queryByText('Open now')).toBeNull();
    expect(screen.getByText('Golden Dragon')).toBeTruthy();
    expect(metricsLine()).toBe('proposals 2 · committed 1 · rollbacks 0 · interactionRate 0.50');
  });

  it('Revert 逐步回退：chip 回退后列表保留；再回退越界 no-snapshot 静默；interactionRate 可超 1（KAN-029）', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('add-filter-chip');
    clickApply();
    fireEvent.click(document.querySelector('[data-revert]')!);
    expect(screen.queryByText('Open now')).toBeNull();
    expect(screen.getByText('Restaurants')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-revert]')!); // 首次提交前无快照 → 静默
    expect(screen.getByText('Restaurants')).toBeTruthy();
    expect(metricsLine()).toBe('proposals 2 · committed 2 · rollbacks 1 · interactionRate 1.50');
  });

  it('blocked-deep-chain（先建面）→ fallback（data-genui-denied-reason=blocked），applied 保留', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('blocked-deep-chain');
    expect(queryFallbackReason()).toBe('blocked');
    expect(screen.getByText('Golden Dragon')).toBeTruthy();
    expect(screen.queryByTestId('demo-empty')).toBeNull();
  });

  it('Lock → 提议被拒（user-lock）→ Unlock 恢复可提议；按钮标签随状态切换', () => {
    const { bridge } = renderDemo();
    fireEvent.click(screen.getByText('Lock zone'));
    expect(document.querySelector('.demo-app')?.getAttribute('data-zone-locked')).toBe('true');
    clickGoal('create-restaurant-list');
    expect(queryFallbackReason()).toBe('user-lock');
    fireEvent.click(screen.getByText('Unlock zone'));
    expect(document.querySelector('.demo-app')?.getAttribute('data-zone-locked')).toBe('false');
    expect(bridge.getSnapshot().denied).not.toBeNull(); // 解锁不清 denied（历史事实）
    clickGoal('create-restaurant-list');
    expect(document.querySelector('[data-genui-pending]')).not.toBeNull();
  });

  it('三态共存：applied（列表）+ staged（chip 预览）同时可见，预览含全量列表', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('add-filter-chip');
    expect(screen.getAllByText('Golden Dragon')).toHaveLength(2); // applied + staged 预览各一份
    const pending = document.querySelector('[data-genui-pending]');
    expect(pending?.contains(screen.getByText('Open now'))).toBe(true);
    expect(metricsLine()).toBe('proposals 2 · committed 1 · rollbacks 0 · interactionRate 0.50');
  });

  it('set-sort-order：dataModel 级提案确认后结构不变（列表仍在）', () => {
    renderDemo();
    clickGoal('create-restaurant-list');
    clickApply();
    clickGoal('set-sort-order');
    clickApply();
    expect(screen.getByText('Golden Dragon')).toBeTruthy();
    expect(metricsLine()).toContain('committed 2');
  });

  it('确定性：同一操作序列 ×10 次渲染结果逐字节一致', () => {
    const first = runOnce();
    for (let i = 0; i < 9; i++) {
      expect(runOnce()).toBe(first);
    }
    function runOnce(): string {
      const { bridge } = renderDemo();
      clickGoal('create-restaurant-list');
      clickApply();
      clickGoal('show-restaurant-details');
      clickApply();
      act(() => {
        bridge.revert(1);
      });
      const html = document.body.innerHTML;
      cleanup();
      return html;
    }
  });

  it('空态点 Revert：no-snapshot 静默，空态保持', () => {
    const { bridge } = renderDemo();
    fireEvent.click(document.querySelector('[data-revert]')!);
    expect(screen.getByTestId('demo-empty')).toBeTruthy();
    expect(bridge.getSnapshot().applied).toBeNull();
  });

  it('Text 组件按自有数据描述符读取 props.text：accessor 不执行 getter', () => {
    let reads = 0;
    const props: Record<string, unknown> = {};
    Object.defineProperty(props, 'text', {
      enumerable: true,
      get() {
        reads += 1;
        return 'secret';
      },
    });
    const node = { id: 't-hostile', type: 'Text', props, slots: {} } as unknown as IRNode;
    render(<IrView node={node} catalog={demoCatalog} />);
    expect(reads).toBe(0);
    const span = document.querySelector('[data-ir-id="t-hostile"]');
    expect(span).not.toBeNull();
    expect(span?.textContent).toBe('');
  });
});

describe('demo catalog descriptor boundaries', () => {
  it('reads node.id via own data descriptors without running getters in every component', () => {
    let reads = 0;
    const node: Record<string, unknown> = { type: 'Text', props: { text: 'hidden' }, slots: {} };
    Object.defineProperty(node, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        return 'hostile-id';
      },
    });
    type DirectComponent = (props: { readonly node: IRNode; readonly children?: ReactElement }) => ReactElement;
    for (const name of ['Column', 'Row', 'Card', 'Text'] as const) {
      const component = demoCatalog[name]!;
      const element = (component as unknown as DirectComponent)({ node: node as unknown as IRNode });
      const props = element.props as Record<string, unknown>;
      expect(props['data-ir-id']).toBeUndefined();
    }
    expect(reads).toBe(0);
    const component = demoCatalog.Column as unknown as DirectComponent;
    const { proxy: revoked, revoke } = Proxy.revocable({ id: 'gone' }, {});
    revoke();
    const revokedElement = component({ node: revoked as unknown as IRNode });
    expect((revokedElement.props as Record<string, unknown>)['data-ir-id']).toBeUndefined();
    const nullElement = component({ node: null as unknown as IRNode });
    expect((nullElement.props as Record<string, unknown>)['data-ir-id']).toBeUndefined();
  });
});

describe('DemoApp descriptor boundaries', () => {
  it('reads props, bridge methods, state, and metrics via own descriptors without running getters', () => {
    let reads = 0;
    const loop = new ClosedLoop({ rules: createDemoRules(), surfaceId: DEMO_SURFACE_ID });
    const realBridge = new LoopBridge(loop);
    const hostileProps: Record<string, unknown> = {};
    Object.defineProperty(hostileProps, 'bridge', {
      enumerable: true,
      get() {
        reads += 1;
        return realBridge;
      },
    });
    expect(() => DemoApp(hostileProps as never)).toThrow(/own data/);
    expect(reads).toBe(0);

    const baseMethods: Record<string, unknown> = {
      subscribe: realBridge.subscribe,
      getSnapshot: realBridge.getSnapshot,
      confirm: realBridge.confirm,
      abortPreview: realBridge.abortPreview,
      getLoop: realBridge.getLoop,
      propose: realBridge.propose,
      lock: realBridge.lock,
      unlock: realBridge.unlock,
      revert: realBridge.revert,
    };
    for (const method of Object.keys(baseMethods)) {
      const hostile: Record<string, unknown> = { ...baseMethods };
      Object.defineProperty(hostile, method, {
        enumerable: true,
        get() {
          reads += 1;
          return baseMethods[method];
        },
      });
      expect(() => DemoApp({ bridge: hostile as never }), method).toThrow(/own data/);
    }
    const revoked = Proxy.revocable(baseMethods, {});
    revoked.revoke();
    expect(() => DemoApp({ bridge: revoked.proxy as never })).toThrow(/own data/);
    expect(() => DemoApp(null as never)).toThrow(/own data/);
    expect(() => DemoApp({ bridge: null as never })).toThrow(/own data/);
    expect(() => DemoApp({ bridge: { ...baseMethods, propose: 'nope' } as never })).toThrow(/own data/);
    expect(reads).toBe(0);

    const baseState = { ...realBridge.getSnapshot() };
    const makeBridge = (overrides: Record<string, unknown>): LoopBridge => {
      const bridge: Record<string, unknown> = {
        ...baseMethods,
        subscribe: () => () => undefined,
        getSnapshot: () => overrides['state'] ?? baseState,
        getLoop: () => overrides['loop'],
        ...overrides,
      };
      return bridge as unknown as LoopBridge;
    };
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const hostileState: Record<string, unknown> = { ...baseState };
      Object.defineProperty(hostileState, 'locked', {
        enumerable: true,
        get() {
          reads += 1;
          return false;
        },
      });
      expect(() => render(<DemoApp bridge={makeBridge({ state: hostileState })} />)).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ state: null })} />)).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ state: { ...baseState, locked: 'no' } })} />)).toThrow(RangeError);
      let badSubscribeError: unknown;
      try {
        render(<DemoApp bridge={makeBridge({ loop, subscribe: () => undefined })} />);
      } catch (error) {
        badSubscribeError = error;
      }
      expect(badSubscribeError).toBeInstanceOf(AggregateError);
      expect(
        (badSubscribeError as AggregateError).errors.map((error) =>
          error instanceof Error ? error.message : String(error),
        ),
      ).toContain('demo-app: bridge.subscribe must return an unsubscribe function');

      const loopWithMetricsGetter: Record<string, unknown> = {};
      Object.defineProperty(loopWithMetricsGetter, 'metrics', {
        enumerable: true,
        get() {
          reads += 1;
          return loop.metrics;
        },
      });
      expect(() => render(<DemoApp bridge={makeBridge({ loop: loopWithMetricsGetter })} />)).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ loop: null })} />)).toThrow(RangeError);
      const loopWithRevokedMetrics = Proxy.revocable({}, {});
      loopWithRevokedMetrics.revoke();
      expect(() => render(<DemoApp bridge={makeBridge({ loop: { metrics: loopWithRevokedMetrics.proxy } })} />)).toThrow(RangeError);
      const hostileMetrics: Record<string, unknown> = {};
      Object.defineProperty(hostileMetrics, 'snapshot', {
        enumerable: true,
        get() {
          reads += 1;
          return () => loop.metrics.snapshot();
        },
      });
      expect(() => render(<DemoApp bridge={makeBridge({ loop: { metrics: hostileMetrics } })} />)).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ loop: { metrics: { snapshot: 'nope' } } })} />)).toThrow(RangeError);

      const realMetrics = loop.metrics;
      const realSnap = realMetrics.snapshot();
      const makeMetricsLoop = (snapshotValue: unknown) => ({ metrics: { snapshot: () => snapshotValue } });
      const hostileSnap: Record<string, unknown> = { ...realSnap };
      Object.defineProperty(hostileSnap, 'global', {
        enumerable: true,
        get() {
          reads += 1;
          return realSnap.global;
        },
      });
      expect(() => render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop(hostileSnap) })} />)).toThrow(RangeError);
      const hostileGlobal: Record<string, unknown> = { ...realSnap.global };
      Object.defineProperty(hostileGlobal, 'counts', {
        enumerable: true,
        get() {
          reads += 1;
          return realSnap.global.counts;
        },
      });
      expect(() => render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop({ ...realSnap, global: hostileGlobal }) })} />)).toThrow(RangeError);
      const hostileCounts: Record<string, unknown> = { ...realSnap.global.counts };
      Object.defineProperty(hostileCounts, 'proposals', {
        enumerable: true,
        get() {
          reads += 1;
          return 0;
        },
      });
      expect(() =>
        render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop({ ...realSnap, global: { ...realSnap.global, counts: hostileCounts } }) })} />),
      ).toThrow(RangeError);
      const hostileRates: Record<string, unknown> = {};
      Object.defineProperty(hostileRates, 'interactionRate', {
        enumerable: true,
        get() {
          reads += 1;
          return null;
        },
      });
      expect(() =>
        render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop({ ...realSnap, global: { ...realSnap.global, rates: hostileRates } }) })} />),
      ).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop({ ...realSnap, global: null }) })} />)).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop({ ...realSnap, global: { ...realSnap.global, counts: { ...realSnap.global.counts, proposals: 'x' } } }) })} />)).toThrow(RangeError);
      expect(() => render(<DemoApp bridge={makeBridge({ loop: makeMetricsLoop({ ...realSnap, global: { ...realSnap.global, rates: { interactionRate: Number.NaN } } }) })} />)).toThrow(RangeError);
    } finally {
      suppressed.mockRestore();
    }
    expect(reads).toBe(0);
  });

  it('rejects unknown, symbol, array, and non-plain props instead of silently ignoring them', () => {
    const loop = new ClosedLoop({ rules: createDemoRules(), surfaceId: DEMO_SURFACE_ID });
    const bridge = new LoopBridge(loop);
    expect(() => DemoApp({ bridge, typoProp: true } as never)).toThrow(
      /demo-app: props has unknown key "typoProp" \(known: bridge\)/,
    );
    expect(() => DemoApp({ bridge, [Symbol('extra')]: true } as never)).toThrow(/demo-app: props has unknown key/);

    const arrayProps: unknown[] = [];
    Object.defineProperty(arrayProps, 'bridge', { value: bridge, enumerable: true, configurable: true });
    expect(() => DemoApp(arrayProps as never)).toThrow(/demo-app: props must be an object with own data properties/);

    class PropsBox {
      bridge = bridge;
    }
    expect(() => DemoApp(new PropsBox() as never)).toThrow(/demo-app: props must be an object with own data properties/);

    let reads = 0;
    const hiddenUnknown: Record<string, unknown> = { bridge };
    Object.defineProperty(hiddenUnknown, 'extra', {
      enumerable: false,
      get() {
        reads += 1;
        return true;
      },
    });
    expect(() => DemoApp(hiddenUnknown as never)).toThrow(/demo-app: props has unknown key "extra"/);
    expect(reads).toBe(0);
  });
});

describe('demo catalog props descriptor boundaries', () => {
  it('reads component node and children via own descriptors without running getters', () => {
    let reads = 0;
    const node = { id: 'n1', type: 'Text', props: { text: 'ok' }, slots: {} } as unknown as IRNode;
    type DirectComponent = (props: unknown) => ReactElement;
    for (const name of ['Column', 'Row', 'Card', 'Text'] as const) {
      const component = demoCatalog[name] as unknown as DirectComponent;
      const nodeGetter: Record<string, unknown> = { children: null };
      Object.defineProperty(nodeGetter, 'node', {
        enumerable: true,
        get() {
          reads += 1;
          return node;
        },
      });
      expect(() => component(nodeGetter), `${name}.node`).toThrow(/own data/);
      if (name !== 'Text') {
        const childrenGetter: Record<string, unknown> = { node };
        Object.defineProperty(childrenGetter, 'children', {
          enumerable: true,
          get() {
            reads += 1;
            return null;
          },
        });
        expect(() => component(childrenGetter), `${name}.children`).toThrow(/own data/);
      }
      const revoked = Proxy.revocable({ node }, {});
      revoked.revoke();
      expect(() => component(revoked.proxy), `${name}.revoked`).toThrow(/own data/);
      expect(() => component(null), `${name}.null`).toThrow(/own data/);
    }
    expect(reads).toBe(0);
    const textComponent = demoCatalog.Text as unknown as DirectComponent;
    const textElement = textComponent({ node, children: null });
    expect((textElement.props as Record<string, unknown>)['data-ir-id']).toBe('n1');
  });

  it('rejects listed optional children whose descriptor disappears after ownKeys', () => {
    const node = { id: 'n1', type: 'Text', props: { text: 'ok' }, slots: {} } as unknown as IRNode;
    type DirectComponent = (props: unknown) => ReactElement;
    for (const name of ['Column', 'Row', 'Card', 'Text'] as const) {
      const component = demoCatalog[name] as unknown as DirectComponent;
      const target = { node, children: null };
      const hidden = new Proxy(target, {
        ownKeys(object) {
          return Reflect.ownKeys(object);
        },
        getOwnPropertyDescriptor(object, key) {
          if (key === 'children') return undefined;
          return Reflect.getOwnPropertyDescriptor(object, key);
        },
      });
      expect(() => component(hidden), name).toThrow(
        /demo-catalog: props\.children must be an own data property/,
      );
      const unreadable = new Proxy(target, {
        ownKeys() {
          throw new Error('boom');
        },
      });
      expect(() => component(unreadable), name).toThrow(
        /demo-catalog: props must be an object with own data properties/,
      );
      const symbolKeyed: Record<PropertyKey, unknown> = {
        node,
        children: null,
        [Symbol('ignored')]: true,
      };
      expect(() => component(symbolKeyed), name).not.toThrow();
    }
  });

  it('rejects unknown string props, arrays, and non-plain props instead of silently dropping them (KAN-661)', () => {
    const node = { id: 'n1', type: 'Text', props: { text: 'ok' }, slots: {} } as unknown as IRNode;
    type DirectComponent = (props: unknown) => ReactElement;
    for (const name of ['Column', 'Row', 'Card', 'Text'] as const) {
      const component = demoCatalog[name] as unknown as DirectComponent;
      expect(() => component({ node, extra: true }), name).toThrow(/demo-catalog: props has unknown key "extra"/);
      expect(() => component({ node, childern: 'typo' }), name).toThrow(/demo-catalog: props has unknown key "childern"/);
      expect(() => component(Object.assign([], { node })), name).toThrow(/demo-catalog: props must be an object/);
      expect(() => component(Object.assign(Object.create({ inherited: true }), { node })), name).toThrow(
        /demo-catalog: props/,
      );
    }
  });
});

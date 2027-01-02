// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { GateResult, VerdictAction } from '@genui/gate';
import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { ProposalSession } from '@genui/session';
import { GateSurface } from '../src/GateSurface';
import type { SurfaceController, SurfaceState } from '../src/controller';
import { GateSurfaceController } from '../src/controller';
import type { ComponentCatalog } from '../src/IrView';

afterEach(cleanup);

// React 19：显式声明 act 测试环境（RTL 16 不再代设）
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeCatalog(onClick: () => void): ComponentCatalog {
  return {
    Panel: ({ node, children }) => <div data-testid={`panel-${node.id}`}>{children}</div>,
    ActionButton: ({ node }) => (
      <button type="button" data-testid={`btn-${node.id}`} onClick={onClick}>
        {String(node.props.label ?? '')}
      </button>
    ),
  };
}

function tree(n: string): IRNode {
  return {
    id: `root-${n}`,
    type: 'Panel',
    props: {},
    slots: { default: [{ id: n, type: 'ActionButton', props: { label: `Go ${n}` }, slots: {} }] },
  };
}

function specEvaluate(payload: JsonValue): GateResult {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ir: tree('invalid'), verdict: 'block', trace: [] };
  }
  const { n, verdict } = payload;
  if (typeof n !== 'string' || typeof verdict !== 'string') {
    return { ir: tree('invalid'), verdict: 'block', trace: [] };
  }
  if (verdict !== 'pass' && verdict !== 'transform' && verdict !== 'requireApproval' && verdict !== 'block') {
    return { ir: tree('invalid'), verdict: 'block', trace: [] };
  }
  return { ir: tree(n), verdict, trace: [] };
}

function frame(n: string, verdict: VerdictAction): JsonObject {
  return { n, verdict };
}

interface Wired {
  controller: GateSurfaceController;
  onClick: ReturnType<typeof vi.fn>;
}

function wired(autoCommit = false): Wired {
  const session = new ProposalSession();
  const controller = new GateSurfaceController({
    zone: 'main',
    session,
    evaluate: specEvaluate,
    autoCommit,
    arbitration: autoCommit ? { platformPolicy: 'auto' } : undefined,
  });
  const onClick = vi.fn();
  return { controller, onClick };
}

function renderSurface(w: Wired): void {
  render(<GateSurface controller={w.controller} catalog={makeCatalog(w.onClick)} />);
}

function propose(controller: GateSurfaceController, n: string, verdict: VerdictAction = 'pass'): void {
  act(() => {
    controller.ingestFrame(frame(n, verdict));
    controller.processQueue();
  });
}

describe('GateSurface（v2 §5.2 pending-inert + §14 fallback）', () => {
  it('空态：仅 surface 容器 + 自定义空态渲染', () => {
    const { controller } = wired();
    render(
      <GateSurface controller={controller} catalog={makeCatalog(vi.fn())} empty={<p>nothing</p>} />,
    );
    expect(screen.getByText('nothing')).toBeTruthy();
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(document.querySelector('[data-genui-fallback]')).toBeNull();
    expect(document.querySelector('[data-genui-confirm-bar]')).toBeNull();
  });

  it('staged = pending-inert 预览 + 确认条（默认文案）', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1');
    expect(document.querySelector('[data-genui-pending]')).not.toBeNull();
    expect(document.querySelector('[data-genui-confirm-bar]')).not.toBeNull();
    expect(screen.getByText('Pending review')).toBeTruthy();
    expect(screen.getByTestId('btn-1')).toBeTruthy();
    expect(screen.getByText('Apply')).toBeTruthy();
    expect(screen.getByText('Discard')).toBeTruthy();
  });

  it('e2e 判定（§5.2.3）：pending 期间零事件派发 + activeElement 不进入 pending 子树', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1');
    const button = screen.getByTestId('btn-1');
    act(() => {
      button.focus();
    });
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(button);
    expect(w.onClick).not.toHaveBeenCalled();
  });

  it('确认（Apply）→ inert 摘除、恢复交互', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1');
    fireEvent.click(screen.getByText('Apply'));
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(document.querySelector('[data-genui-confirm-bar]')).toBeNull();
    const button = screen.getByTestId('btn-1');
    expect(button).toBeTruthy();
    fireEvent.click(button);
    expect(w.onClick).toHaveBeenCalledTimes(1);
  });

  it('拒绝（Discard）→ 回到空态', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1');
    fireEvent.click(screen.getByText('Discard'));
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(screen.queryByTestId('btn-1')).toBeNull();
  });

  it('block → fallback（§14，role=status + reason）', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1', 'block');
    const fallback = document.querySelector('[data-genui-fallback]');
    expect(fallback).not.toBeNull();
    expect(fallback?.getAttribute('role')).toBe('status');
    expect(fallback?.getAttribute('data-genui-denied-reason')).toBe('blocked');
    expect(fallback?.textContent).toContain('Proposal blocked by gate');
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
  });

  it('gate 异常 → fallback reason=gate-error', () => {
    const session = new ProposalSession();
    const controller = new GateSurfaceController({
      zone: 'main',
      session,
      evaluate: (): GateResult => {
        throw new Error('kaboom');
      },
    });
    const onClick = vi.fn();
    render(<GateSurface controller={controller} catalog={makeCatalog(onClick)} />);
    propose(controller, '1');
    const fallback = document.querySelector('[data-genui-fallback]');
    expect(fallback?.getAttribute('data-genui-denied-reason')).toBe('gate-error');
    expect(fallback?.textContent).toContain('kaboom');
  });

  it('自定义 fallback 组件', () => {
    const w = wired();
    render(
      <GateSurface
        controller={w.controller}
        catalog={makeCatalog(w.onClick)}
        fallback={({ denied }) => <mark data-testid="custom-fallback">{denied.reason}</mark>}
      />,
    );
    propose(w.controller, '1', 'block');
    expect(screen.getByTestId('custom-fallback').textContent).toBe('blocked');
  });

  it('applied 与 staged 共存：已提交可交互，pending 预览不可交互', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1');
    fireEvent.click(screen.getByText('Apply'));
    propose(w.controller, '2');
    fireEvent.click(screen.getByTestId('btn-1'));
    expect(w.onClick).toHaveBeenCalledTimes(1);
    const pending = document.querySelector('[data-genui-pending]');
    expect(pending).not.toBeNull();
    expect(pending?.contains(screen.getByTestId('btn-2'))).toBe(true);
    fireEvent.click(screen.getByTestId('btn-2'));
    expect(w.onClick).toHaveBeenCalledTimes(1);
  });

  it('revert 恢复上一版渲染', () => {
    const w = wired();
    renderSurface(w);
    propose(w.controller, '1');
    fireEvent.click(screen.getByText('Apply'));
    propose(w.controller, '2');
    fireEvent.click(screen.getByText('Apply'));
    expect(screen.getByTestId('btn-2')).toBeTruthy();
    act(() => {
      w.controller.revert(1);
    });
    expect(screen.queryByTestId('btn-2')).toBeNull();
    expect(screen.getByTestId('btn-1')).toBeTruthy();
  });

  it('autoCommit：pass 帧边界直接应用（v2 §5.2 摘除 inert）', () => {
    const w = wired(true);
    renderSurface(w);
    propose(w.controller, '1');
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(document.querySelector('[data-genui-confirm-bar]')).toBeNull();
    expect(screen.getByTestId('btn-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('btn-1'));
    expect(w.onClick).toHaveBeenCalledTimes(1);
  });

  it('autoCommit + requireApproval：仍需人工确认', () => {
    const w = wired(true);
    renderSurface(w);
    propose(w.controller, '1', 'requireApproval');
    expect(document.querySelector('[data-genui-pending]')).not.toBeNull();
    expect(document.querySelector('[data-genui-confirm-bar]')).not.toBeNull();
    fireEvent.click(screen.getByText('Apply'));
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(screen.getByTestId('btn-1')).toBeTruthy();
  });

  it('SurfaceController 结构化接口：非类实例的宿主桥接对象可驱动 GateSurface（1.11 demo 桥形态）', () => {
    const session = new ProposalSession();
    const listeners = new Set<() => void>();
    const compute = (): SurfaceState => ({
      zone: 'main',
      applied: session.getApplied('main'),
      staged: session.getStaged('main'),
      denied: null,
      locked: session.isZoneLocked('main'),
      queueFrames: 0,
      resyncRequired: false,
    });
    let snapshot = compute();
    const sync = (): void => {
      snapshot = compute();
      for (const listener of listeners) listener();
    };
    const bridge: SurfaceController = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => snapshot,
      confirm: () => {
        const result = session.commit('main', { confirmed: true });
        sync();
        return result;
      },
      abortPreview: () => {
        const result = session.abort('main');
        sync();
        return result;
      },
    };
    render(<GateSurface controller={bridge} catalog={makeCatalog(vi.fn())} />);
    act(() => {
      session.stage('main', specEvaluate(frame('1', 'pass')), undefined);
      sync();
    });
    expect(document.querySelector('[data-genui-pending]')).not.toBeNull();
    expect(screen.getByTestId('btn-1')).toBeTruthy();
    fireEvent.click(screen.getByText('Apply'));
    expect(document.querySelector('[data-genui-pending]')).toBeNull();
    expect(screen.getByTestId('btn-1')).toBeTruthy();
  });
  it('reads props, controller methods, and state fields via own descriptors without running getters', () => {
    let reads = 0;
    const w = wired();
    const catalog = makeCatalog(w.onClick);
    const props: Record<string, unknown> = { controller: w.controller, catalog };
    Object.defineProperty(props, 'catalog', {
      enumerable: true,
      get() {
        reads += 1;
        return catalog;
      },
    });
    expect(() => GateSurface(props as unknown as Parameters<typeof GateSurface>[0])).toThrow(/own data/);
    expect(reads).toBe(0);
    const arrayProps = Object.assign([], { controller: w.controller, catalog }) as unknown as Parameters<
      typeof GateSurface
    >[0];
    expect(() => GateSurface(arrayProps)).toThrow(RangeError);

    for (const method of ['subscribe', 'getSnapshot', 'confirm', 'abortPreview'] as const) {
      const hostileController: Record<string, unknown> = {
        subscribe: w.controller.subscribe,
        getSnapshot: w.controller.getSnapshot,
        confirm: w.controller.confirm,
        abortPreview: w.controller.abortPreview,
      };
      Object.defineProperty(hostileController, method, {
        enumerable: true,
        get() {
          reads += 1;
          return w.controller[method];
        },
      });
      expect(
        () => GateSurface({ controller: hostileController as unknown as SurfaceController, catalog }),
        method,
      ).toThrow(/own data/);
    }
    const revokedController = Proxy.revocable(w.controller, {});
    revokedController.revoke();
    expect(() => GateSurface({ controller: revokedController.proxy, catalog })).toThrow(/own data/);
    expect(() => GateSurface({ controller: null as unknown as SurfaceController, catalog })).toThrow(/own data/);
    expect(() => GateSurface({ controller: { ...w.controller, confirm: 'nope' } as unknown as SurfaceController, catalog })).toThrow(/own data/);
    expect(reads).toBe(0);

    const baseState = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeBridge = (state: unknown): SurfaceController => ({
      subscribe: () => () => undefined,
      getSnapshot: () => state as SurfaceState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    });
    const treeNode = tree('1');
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const field of ['zone', 'applied', 'staged', 'denied'] as const) {
        const hostileState: Record<string, unknown> = { ...baseState };
        Object.defineProperty(hostileState, field, {
          enumerable: true,
          get() {
            reads += 1;
            return baseState[field];
          },
        });
        expect(() => render(<GateSurface controller={makeBridge(hostileState)} catalog={catalog} />), field).toThrow(RangeError);
      }
      const hostileApplied = { id: 'p1', irPrime: treeNode };
      Object.defineProperty(hostileApplied, 'irPrime', {
        enumerable: true,
        get() {
          reads += 1;
          return treeNode;
        },
      });
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, applied: hostileApplied })} catalog={catalog} />)).toThrow(RangeError);
      const staged = { verdict: 'pass', irPrime: treeNode };
      Object.defineProperty(staged, 'verdict', {
        enumerable: true,
        get() {
          reads += 1;
          return 'pass';
        },
      });
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, staged })} catalog={catalog} />)).toThrow(RangeError);
      const stagedTree = { verdict: 'pass', irPrime: treeNode };
      Object.defineProperty(stagedTree, 'irPrime', {
        enumerable: true,
        get() {
          reads += 1;
          return treeNode;
        },
      });
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, staged: stagedTree })} catalog={catalog} />)).toThrow(RangeError);
      const denied = { reason: 'blocked', message: 'blocked by gate' };
      Object.defineProperty(denied, 'reason', {
        enumerable: true,
        get() {
          reads += 1;
          return 'blocked';
        },
      });
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, denied })} catalog={catalog} />)).toThrow(RangeError);
      const deniedMessage = { reason: 'blocked', message: 'blocked by gate' };
      Object.defineProperty(deniedMessage, 'message', {
        enumerable: true,
        get() {
          reads += 1;
          return 'blocked by gate';
        },
      });
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, denied: deniedMessage })} catalog={catalog} />)).toThrow(RangeError);
      const revokedState = Proxy.revocable({ ...baseState }, {});
      revokedState.revoke();
      expect(() => render(<GateSurface controller={makeBridge(revokedState.proxy)} catalog={catalog} />)).toThrow(RangeError);
      expect(() => render(<GateSurface controller={makeBridge(null)} catalog={catalog} />)).toThrow(RangeError);
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, zone: 1 })} catalog={catalog} />)).toThrow(RangeError);
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, applied: 1 })} catalog={catalog} />)).toThrow(RangeError);
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, staged: 'x' })} catalog={catalog} />)).toThrow(RangeError);
      expect(() => render(<GateSurface controller={makeBridge({ ...baseState, denied: 'x' })} catalog={catalog} />)).toThrow(RangeError);
      expect(() => render(<GateSurface controller={makeBridge(Object.assign([], baseState))} catalog={catalog} />)).toThrow(RangeError);
    } finally {
      suppressed.mockRestore();
    }
    expect(reads).toBe(0);
    const normal = render(<GateSurface controller={makeBridge({ ...baseState, applied: { irPrime: treeNode } })} catalog={catalog} />);
    expect(normal.container.querySelector('[data-genui-surface]')).not.toBeNull();
    cleanup();
    const fallback = render(
      <GateSurface
        controller={makeBridge({ ...baseState, denied: { reason: 'blocked', message: 'blocked by gate' } })}
        catalog={catalog}
      />,
    );
    expect(fallback.container.querySelector('[data-genui-fallback]')).not.toBeNull();
  });

  it('rejects listed optional props whose descriptors disappear after ownKeys', () => {
    const w = wired();
    const catalog = makeCatalog(w.onClick);
    const optionalValues: Record<string, unknown> = {
      fallback: () => null,
      confirmBar: () => null,
      empty: 'empty',
      pendingBadge: 'pending',
      onSkip: () => undefined,
    };
    for (const hiddenKey of Object.keys(optionalValues)) {
      const hiddenProps = new Proxy(
        { controller: w.controller, catalog, ...optionalValues },
        {
          ownKeys: (value) => Reflect.ownKeys(value),
          getOwnPropertyDescriptor: (value, key) =>
            key === hiddenKey ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
        },
      );
      expect(
        () => GateSurface(hiddenProps as unknown as Parameters<typeof GateSurface>[0]),
        hiddenKey,
      ).toThrow(new RegExp(`props\\.${hiddenKey} must be an own data property`));
      expect((hiddenProps as unknown as Record<string, unknown>)[hiddenKey]).toBe(optionalValues[hiddenKey]);
    }
  });

  it('rejects non-plain props instead of dropping inherited optional fields', () => {
    const w = wired();
    const catalog = makeCatalog(w.onClick);
    const inherited = Object.assign(Object.create({ fallback: () => null, onSkip: () => undefined }), {
      controller: w.controller,
      catalog,
    });
    expect(() => GateSurface(inherited as unknown as Parameters<typeof GateSurface>[0])).toThrow(
      /gate-surface: props must be an object with own data properties/,
    );
    class PropsRecord {
      readonly controller = w.controller;
      readonly catalog = catalog;
    }
    expect(() => GateSurface(new PropsRecord() as unknown as Parameters<typeof GateSurface>[0])).toThrow(
      /gate-surface: props must be an object with own data properties/,
    );
  });

  it('rejects unknown and symbol props instead of silently ignoring typos', () => {
    const w = wired();
    const catalog = makeCatalog(w.onClick);
    expect(() =>
      GateSurface({ controller: w.controller, catalog, pendingbadge: 'pending' } as never),
    ).toThrow(/gate-surface: props has unknown key "pendingbadge" \(known: controller, catalog, fallback, confirmBar, empty, pendingBadge, onSkip\)/);
    const symbolProps: Record<string | symbol, unknown> = { controller: w.controller, catalog };
    symbolProps[Symbol('extra')] = true;
    expect(() => GateSurface(symbolProps as never)).toThrow(/gate-surface: props has unknown key "Symbol\(extra\)"/);
    const hiddenProps: Record<string, unknown> = { controller: w.controller, catalog };
    Object.defineProperty(hiddenProps, 'pendingbadge', { value: 'p', enumerable: false });
    expect(() => GateSurface(hiddenProps as never)).toThrow(/gate-surface: props has unknown key "pendingbadge"/);
  });

  it('rejects invalid staged verdict and denied reason enum values', () => {
    const w = wired();
    const catalog = makeCatalog(w.onClick);
    const baseState = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeBridge = (state: unknown): SurfaceController => ({
      subscribe: () => () => undefined,
      getSnapshot: () => state as SurfaceState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    });
    const treeNode = tree('1');
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const verdict of ['PASS', 'pwned']) {
        expect(() =>
          render(
            <GateSurface
              controller={makeBridge({ ...baseState, staged: { verdict, irPrime: treeNode } })}
              catalog={catalog}
            />,
          ),
        ).toThrow(RangeError);
      }
      for (const reason of ['nope', 'locked']) {
        expect(() =>
          render(
            <GateSurface
              controller={makeBridge({ ...baseState, denied: { reason, message: 'denied' } })}
              catalog={catalog}
            />,
          ),
        ).toThrow(RangeError);
      }
    } finally {
      suppressed.mockRestore();
    }
  });

  it('rejects non-plain snapshot, applied, staged, and denied records while keeping null-prototype records', () => {
    const catalog = makeCatalog(vi.fn());
    const baseState = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeBridge = (state: unknown): SurfaceController => ({
      subscribe: () => () => undefined,
      getSnapshot: () => state as SurfaceState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    });
    const treeNode = tree('1');
    const denied = { reason: 'blocked', message: 'blocked by gate' };
    const states: unknown[] = [
      Object.assign(new Date(0), baseState, { denied }),
      { ...baseState, applied: Object.assign(new Date(0), { irPrime: treeNode }) },
      { ...baseState, staged: Object.assign(new Date(0), { verdict: 'pass', irPrime: treeNode }) },
      { ...baseState, denied: Object.assign(new Date(0), denied) },
    ];
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const state of states) {
        expect(() => render(<GateSurface controller={makeBridge(state)} catalog={catalog} />)).toThrow(RangeError);
      }
    } finally {
      suppressed.mockRestore();
    }
    const nullProtoState: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, baseState);
    const nullProtoApplied = Object.assign(Object.create(null) as Record<string, unknown>, { irPrime: treeNode });
    nullProtoState['applied'] = nullProtoApplied;
    const view = render(<GateSurface controller={makeBridge(nullProtoState)} catalog={catalog} />);
    expect(view.container.querySelector('[data-genui-surface]')?.getAttribute('data-genui-zone')).toBe('main');
  });

  it('rejects unknown, symbol, and hidden keys on snapshot states and denied records', () => {
    const catalog = makeCatalog(vi.fn());
    const baseState = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: { reason: 'blocked' as const, message: 'blocked by gate' },
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeBridge = (state: unknown): SurfaceController => ({
      subscribe: () => () => undefined,
      getSnapshot: () => state as SurfaceState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    });
    const hiddenState = { ...baseState };
    Object.defineProperty(hiddenState, 'hiddenExtra', { value: true, enumerable: false });
    const hiddenDenied = { reason: 'blocked' as const, message: 'blocked by gate' };
    Object.defineProperty(hiddenDenied, 'hiddenExtra', { value: true, enumerable: false });
    const treeNode = tree('1');
    const hiddenStaged = { verdict: 'pass', irPrime: treeNode };
    Object.defineProperty(hiddenStaged, 'hiddenExtra', { value: true, enumerable: false });
    const states: unknown[] = [
      { ...baseState, typoField: true },
      { ...baseState, [Symbol('extra')]: true },
      hiddenState,
      { ...baseState, denied: { ...baseState.denied, extra: true } },
      { ...baseState, denied: hiddenDenied },
      { ...baseState, applied: { irPrime: treeNode, extra: true } },
      { ...baseState, staged: { verdict: 'pass', irPrime: treeNode, extra: true } },
      { ...baseState, staged: { verdict: 'pass', irPrime: treeNode, [Symbol('extra')]: true } },
      { ...baseState, staged: hiddenStaged },
    ];
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const state of states) {
        expect(() => render(<GateSurface controller={makeBridge(state)} catalog={catalog} />)).toThrow(
          /gate-surface: snapshot(?:\.\w+)? has unknown key/,
        );
      }
    } finally {
      suppressed.mockRestore();
    }
  });

  it('validates locked, queueFrames, and resyncRequired as own data fields', () => {
    const catalog = makeCatalog(vi.fn());
    const baseState = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const makeBridge = (state: unknown): SurfaceController => ({
      subscribe: () => () => undefined,
      getSnapshot: () => state as SurfaceState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    });
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const field of ['locked', 'queueFrames', 'resyncRequired'] as const) {
        const missing: Record<string, unknown> = { ...baseState };
        delete missing[field];
        expect(() => render(<GateSurface controller={makeBridge(missing)} catalog={catalog} />), field).toThrow(
          /snapshot\.\w+ must be an own data/,
        );
      }
      const badStates: unknown[] = [
        { ...baseState, locked: 'false' },
        { ...baseState, queueFrames: -1 },
        { ...baseState, queueFrames: 1.5 },
        { ...baseState, queueFrames: Number.NaN },
        { ...baseState, resyncRequired: 0 },
      ];
      for (const state of badStates) {
        expect(() => render(<GateSurface controller={makeBridge(state)} catalog={catalog} />)).toThrow(RangeError);
      }
      let reads = 0;
      for (const field of ['locked', 'queueFrames', 'resyncRequired'] as const) {
        const hostileState: Record<string, unknown> = { ...baseState };
        Object.defineProperty(hostileState, field, {
          enumerable: true,
          get() {
            reads += 1;
            return baseState[field];
          },
        });
        expect(() => render(<GateSurface controller={makeBridge(hostileState)} catalog={catalog} />), field).toThrow(
          /own data/,
        );
      }
      expect(reads).toBe(0);
    } finally {
      suppressed.mockRestore();
    }
  });

  it('rejects controllers whose subscribe does not return an unsubscribe function', () => {
    const catalog = makeCatalog(vi.fn());
    const state = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const cleanup of [undefined, 42, null, {}]) {
        const bridge = {
          subscribe: () => cleanup,
          getSnapshot: () => state,
          confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
          abortPreview: () => ({ status: 'no-staged', abortedId: null }),
        } as unknown as SurfaceController;
        expect(() => render(<GateSurface controller={bridge} catalog={catalog} />)).toThrow(
          'gate-surface: controller.subscribe must return an unsubscribe function',
        );
      }
    } finally {
      suppressed.mockRestore();
    }
  });

  it('rejects whitespace-only and reserved snapshot zones', () => {
    const catalog = makeCatalog(vi.fn());
    const makeBridge = (zone: string): SurfaceController => ({
      subscribe: () => () => undefined,
      getSnapshot: () =>
        ({ zone, applied: null, staged: null, denied: null, locked: false, queueFrames: 0, resyncRequired: false }) as SurfaceState,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    });
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const zone of ['', '   ', '\t', ' * ', '*']) {
        expect(() => render(<GateSurface controller={makeBridge(zone)} catalog={catalog} />), zone).toThrow(RangeError);
      }
    } finally {
      suppressed.mockRestore();
    }
  });

  it('rejects optional props with non-contract runtime types', () => {
    const w = wired();
    const catalog = makeCatalog(w.onClick);
    const state: SurfaceState = {
      zone: 'main',
      applied: null,
      staged: null,
      denied: null,
      locked: false,
      queueFrames: 0,
      resyncRequired: false,
    };
    const bridge: SurfaceController = {
      subscribe: () => () => undefined,
      getSnapshot: () => state,
      confirm: () => ({ status: 'no-staged', proposal: null, supersededId: null }),
      abortPreview: () => ({ status: 'no-staged', abortedId: null }),
    };
    const badProps: Array<Record<string, unknown>> = [
      { fallback: 'not-a-component' },
      { confirmBar: 42 },
      { fallback: { $$typeof: Symbol('bogus') } },
      { confirmBar: { $$typeof: Symbol.for('react.element'), type: 'span', props: {} } },
      { pendingBadge: 123 },
      { pendingBadge: '   ' },
      { pendingBadge: '\t\n' },
      { pendingBadge: '\u00a0' },
      { pendingBadge: '\u2003' },
      { onSkip: 'nope' },
    ];
    const suppressed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const extra of badProps) {
        const props = { ...extra, controller: bridge, catalog } as unknown as Parameters<typeof GateSurface>[0];
        expect(() => render(<GateSurface {...props} />)).toThrow(RangeError);
      }
    } finally {
      suppressed.mockRestore();
    }
  });
});

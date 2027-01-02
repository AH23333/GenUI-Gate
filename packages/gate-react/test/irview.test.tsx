// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memo } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import type { IRNode, JsonObject } from '@genui/ir';
import { IrNodesView, IrView } from '../src/IrView';
import type { CatalogComponentProps, ComponentCatalog, IrSkipReason } from '../src/IrView';

afterEach(cleanup);

const catalog: ComponentCatalog = {
  Panel: ({ node, children }) => (
    <div data-testid={`panel-${node.id}`}>
      <span data-testid={`panel-type-${node.id}`}>{node.type}</span>
      {children}
    </div>
  ),
  Label: ({ node }) => <span data-testid={`label-${node.id}`}>{String(node.props.text ?? '')}</span>,
};

function n(id: string, type: string, props: JsonObject = {}, slots: Record<string, IRNode[]> = {}): IRNode {
  return { id, type, props, slots };
}

describe('IrView（IR′ → React 渲染）', () => {
  it('渲染根节点：node/props 透传 catalog 组件', () => {
    const tree = n('a', 'Label', { text: 'hello' });
    render(<IrView node={tree} catalog={catalog} />);
    expect(screen.getByTestId('label-a').textContent).toBe('hello');
  });

  it('槽位递归：children 为已渲染的槽位内容', () => {
    const tree = n('p1', 'Panel', {}, {
      default: [n('l1', 'Label', { text: 'one' }), n('l2', 'Label', { text: 'two' })],
    });
    render(<IrView node={tree} catalog={catalog} />);
    const panel = screen.getByTestId('panel-p1');
    expect(panel.querySelector('[data-testid="label-l1"]')).not.toBeNull();
    expect(panel.querySelector('[data-testid="label-l2"]')).not.toBeNull();
    // props.type 经 node.type 透传
    expect(screen.getByTestId('panel-type-p1').textContent).toBe('Panel');
  });

  it('多槽位按键插入序渲染', () => {
    const tree = n('p1', 'Panel', {}, {
      second: [n('s1', 'Label', { text: 'S' })],
      first: [n('f1', 'Label', { text: 'F' })],
    });
    render(<IrView node={tree} catalog={catalog} />);
    const order = Array.from(screen.getByTestId('panel-p1').querySelectorAll('[data-testid^="label-"]')).map(
      (element) => element.getAttribute('data-testid'),
    );
    expect(order).toEqual(['label-s1', 'label-f1']);
  });

  it('隐藏非枚举槽位仍被收集并渲染', () => {
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: [n('h1', 'Label', { text: 'hidden' })],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const tree = n('p1', 'Panel', {}, slots);
    render(<IrView node={tree} catalog={catalog} />);
    expect(screen.getByTestId('label-h1').textContent).toBe('hidden');
  });

  it('catalog 缺失类型 → 跳过子树不崩溃（fail-closed，v2 §14）+ onSkip 审计 catalog-missing', () => {
    const tree = n('p1', 'Panel', {}, {
      default: [n('x1', 'Mystery'), n('l1', 'Label', { text: 'kept' })],
    });
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    render(<IrView node={tree} catalog={catalog} onSkip={onSkip} />);
    expect(screen.getByTestId('label-l1').textContent).toBe('kept');
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledWith('catalog-missing', expect.objectContaining({ id: 'x1', type: 'Mystery' }));
  });

  it('renderer 行（v2 §14）：非 IR 形状渲染源 → 拒绝渲染 + invalid-node 审计 + 宿主不崩溃', () => {
    // 根缺 slots / 槽位内混入非对象 / 槽组非数组
    const badRoot = { id: 'r', type: 'Panel', props: {} } as unknown as IRNode;
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const { container } = render(<IrView node={badRoot} catalog={catalog} onSkip={onSkip} />);
    expect(container.textContent).toBe('');
    expect(onSkip).toHaveBeenCalledWith('invalid-node', badRoot);

    cleanup();
    const onSkip2 = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const tree = n('p1', 'Panel', {}, {
      default: [n('l1', 'Label', { text: 'kept' }), null as unknown as IRNode, 'garbage' as unknown as IRNode],
    });
    render(<IrView node={tree} catalog={catalog} onSkip={onSkip2} />);
    expect(screen.getByTestId('label-l1').textContent).toBe('kept'); // 合法兄弟保留
    expect(onSkip2).toHaveBeenCalledTimes(2);
    expect(onSkip2).toHaveBeenNthCalledWith(1, 'invalid-node', null);
    expect(onSkip2).toHaveBeenNthCalledWith(2, 'invalid-node', 'garbage');
  });

  it('renderer 行（v2 §14）：非数组槽组 → 整节点 invalid-node，不静默丢弃槽位', () => {
    for (const badGroup of ['not-an-array', { id: 'x' }, 1, null]) {
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const malformed = {
        id: 'p-bad-slot',
        type: 'Panel',
        props: {},
        slots: {
          default: badGroup,
          kept: [n('l1', 'Label', { text: 'must-not-render' })],
        },
      } as unknown as IRNode;
      const { container } = render(<IrView node={malformed} catalog={catalog} onSkip={onSkip} />);
      expect(container.textContent).toBe('');
      expect(onSkip).toHaveBeenCalledTimes(1);
      expect(onSkip).toHaveBeenCalledWith('invalid-node', malformed);
      cleanup();
    }
  });

  it('renderer 行（v2 §14）：catalog 缺失且槽位非法 → invalid-node 优先于 catalog-missing', () => {
    const malformed = {
      id: 'p-bad-missing-catalog',
      type: 'Unknown',
      props: {},
      slots: { default: 'bad' },
    } as unknown as IRNode;
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const { container } = render(<IrView node={malformed} catalog={catalog} onSkip={onSkip} />);
    expect(container.textContent).toBe('');
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledWith('invalid-node', malformed);

    cleanup();
    const validMissingCatalog = n('m1', 'Unknown');
    const onSkip2 = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    render(<IrView node={validMissingCatalog} catalog={catalog} onSkip={onSkip2} />);
    expect(onSkip2).toHaveBeenCalledTimes(1);
    expect(onSkip2).toHaveBeenCalledWith('catalog-missing', validMissingCatalog);
  });

  it('renderer 行（v2 §14）：missing/non-object props and non-plain slots → invalid-node', () => {
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const missingProps = { id: 'r', type: 'Label', slots: {} } as unknown as IRNode;
    const { container } = render(<IrView node={missingProps} catalog={catalog} onSkip={onSkip} />);
    expect(container.textContent).toBe('');
    expect(onSkip).toHaveBeenCalledWith('invalid-node', missingProps);

    cleanup();
    const onSkip2 = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const arrayProps = { id: 'r', type: 'Label', props: [], slots: {} } as unknown as IRNode;
    const { container: container2 } = render(<IrView node={arrayProps} catalog={catalog} onSkip={onSkip2} />);
    expect(container2.textContent).toBe('');
    expect(onSkip2).toHaveBeenCalledWith('invalid-node', arrayProps);

    cleanup();
    const onSkip3 = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const inheritedSlots = Object.create({ default: [n('l1', 'Label', { text: 'leak' })] }) as Record<string, IRNode[]>;
    const protoSlots = { id: 'p', type: 'Panel', props: {}, slots: inheritedSlots } as IRNode;
    const { container: container3 } = render(<IrView node={protoSlots} catalog={catalog} onSkip={onSkip3} />);
    expect(container3.textContent).toBe('');
    expect(onSkip3).toHaveBeenCalledWith('invalid-node', protoSlots);
  });

  it('rejects whitespace-only node ids and component types while preserving control-bearing ids', () => {
    for (const blankType of ['   ', '\t\n', '\u00a0', '\u2003']) {
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const node = n('root', blankType);
      const blankCatalog = { ...catalog, [blankType]: () => <span>RENDERED</span> } as ComponentCatalog;
      const { container } = render(<IrView node={node} catalog={blankCatalog} onSkip={onSkip} />);
      expect(container.textContent, JSON.stringify(blankType)).toBe('');
      expect(onSkip).toHaveBeenCalledWith('invalid-node', node);
      cleanup();
    }
    for (const blankId of ['   ', '\u00a0', '\u2003']) {
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const node = n(blankId, 'Label', { text: 'hidden' });
      const { container } = render(<IrView node={node} catalog={catalog} onSkip={onSkip} />);
      expect(container.textContent, JSON.stringify(blankId)).toBe('');
      expect(onSkip).toHaveBeenCalledWith('invalid-node', node);
      cleanup();
    }
    render(<IrView node={n('\r', 'Label', { text: 'hostile' })} catalog={catalog} />);
    expect(screen.getByText('hostile')).toBeTruthy();
  });

  it('renderer 行（v2 §14）：revoked Proxy 节点/属性/槽位 → invalid-node 跳过不崩溃', () => {
    const rootRevocable = Proxy.revocable(n('r1', 'Label', { text: 'x' }), {});
    rootRevocable.revoke();
    const propsRevocable = Proxy.revocable({}, {});
    propsRevocable.revoke();
    const slotsRevocable = Proxy.revocable({}, {});
    slotsRevocable.revoke();
    const cases: unknown[] = [
      rootRevocable.proxy,
      { id: 'r2', type: 'Label', props: propsRevocable.proxy, slots: {} },
      { id: 'r3', type: 'Label', props: {}, slots: slotsRevocable.proxy },
    ];
    for (const bad of cases) {
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const { container } = render(<IrView node={bad as IRNode} catalog={catalog} onSkip={onSkip} />);
      expect(container.textContent).toBe('');
      expect(onSkip).toHaveBeenCalledTimes(1);
      expect(onSkip.mock.calls[0]![0]).toBe('invalid-node');
      expect(onSkip.mock.calls[0]![1]).toBe(bad);
      cleanup();
    }
  });

  it('renderer 行（v2 §14）：hostile accessor 字段/数组下标与 revoked 数组列表 → fail-closed 且 getter 不执行', () => {
    let reads = 0;
    const accessorNode: Record<string, unknown> = { id: 'a1', props: {}, slots: {} };
    Object.defineProperty(accessorNode, 'type', {
      enumerable: true,
      get() {
        reads += 1;
        return 'Label';
      },
    });
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const first = render(<IrView node={accessorNode as unknown as IRNode} catalog={catalog} onSkip={onSkip} />);
    expect(first.container.textContent).toBe('');
    expect(reads).toBe(0);
    expect(onSkip.mock.calls).toHaveLength(1);
    expect(onSkip.mock.calls[0]![0]).toBe('invalid-node');
    expect(onSkip.mock.calls[0]![1]).toBe(accessorNode);
    cleanup();

    const hostileSlots = n('p1', 'Panel');
    const slotArray = [n('l1', 'Label', { text: 'x' })];
    Object.defineProperty(slotArray, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return n('l1', 'Label', { text: 'x' });
      },
    });
    hostileSlots.slots = { default: slotArray };
    expect(reads).toBe(0);
    const onSkipSlots = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const second = render(<IrView node={hostileSlots} catalog={catalog} onSkip={onSkipSlots} />);
    expect(second.container.textContent).toBe('');
    expect(reads).toBe(0);
    expect(onSkipSlots.mock.calls).toHaveLength(1);
    expect(onSkipSlots.mock.calls[0]![0]).toBe('invalid-node');
    expect(onSkipSlots.mock.calls[0]![1]).toBe(hostileSlots);
    cleanup();

    const rows: IRNode[] = [n('l1', 'Label', { text: 'x' })];
    Object.defineProperty(rows, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return n('l1', 'Label', { text: 'x' });
      },
    });
    const third = render(<IrNodesView nodes={rows} />);
    expect(third.container.textContent).toBe('');
    expect(reads).toBe(0);

    const revoked = Proxy.revocable([n('l1', 'Label', { text: 'x' })], {});
    revoked.revoke();
    const fourth = render(<IrNodesView nodes={revoked.proxy as unknown as IRNode[]} />);
    expect(fourth.container.textContent).toBe('');
  });

  it('rejects sparse nodes/slot arrays before scanning index descriptors', () => {
    const length = 20_000;
    function forgedSparse() {
      let reads = 0;
      const proxy = new Proxy([], {
        getOwnPropertyDescriptor(_target, prop) {
          if (prop === 'length') {
            return { value: length, writable: true, enumerable: false, configurable: false };
          }
          reads += 1;
          return undefined;
        },
        ownKeys() {
          return ['length'];
        },
      });
      return { proxy, reads: () => reads };
    }

    const sparseNodes = forgedSparse();
    const nodesView = render(<IrNodesView nodes={sparseNodes.proxy as unknown as IRNode[]} />);
    expect(nodesView.container.textContent).toBe('');
    expect(sparseNodes.reads()).toBe(0);
    cleanup();

    const sparseSlot = forgedSparse();
    const tree = n('p1', 'Panel', {}, { default: sparseSlot.proxy as unknown as IRNode[] });
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const slotView = render(<IrView node={tree} catalog={catalog} onSkip={onSkip} />);
    expect(slotView.container.textContent).toBe('');
    expect(sparseSlot.reads()).toBe(0);
    expect(onSkip).toHaveBeenCalledWith('invalid-node', tree);
  });

  it('renderer 行（v2 §14）：slot/node 数组携带隐藏额外自有键（字符串/symbol）→ fail-closed', () => {
    for (const kind of ['string', 'symbol'] as const) {
      const group: IRNode[] = [n('l1', 'Label', { text: 'kept' })];
      const hiddenNode = n('evil', 'Label', { text: 'hidden' });
      if (kind === 'string') {
        Object.defineProperty(group, 'hidden', {
          value: hiddenNode,
          enumerable: false,
          configurable: true,
        });
      } else {
        (group as unknown as Record<PropertyKey, unknown>)[Symbol('hidden')] = hiddenNode;
      }
      const tree = n('p1', 'Panel', {}, { default: group });
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const view = render(<IrView node={tree} catalog={catalog} onSkip={onSkip} />);
      expect(view.container.textContent).toBe('');
      expect(onSkip).toHaveBeenCalledTimes(1);
      expect(onSkip).toHaveBeenCalledWith('invalid-node', tree);
      cleanup();

      const nodesView = render(<IrNodesView nodes={group as unknown as IRNode[]} />);
      expect(nodesView.container.textContent).toBe('');
      cleanup();
    }
  });

  it('renderer 行（v2 §14）：校验后索引描述符消失的状态型数组 → 整体 fail-closed 不渲染半棵树', () => {
    const disappearing = new Proxy([n('l1', 'Label', { text: 'kept' })], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const tree = n('p1', 'Panel', {}, { default: disappearing as unknown as IRNode[] });
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const slotView = render(<IrView node={tree} catalog={catalog} onSkip={onSkip} />);
    expect(slotView.container.textContent).toBe('');
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledWith('invalid-node', tree);
    cleanup();

    const rows = new Proxy([n('l1', 'Label', { text: 'first' }), n('l2', 'Label', { text: 'second' })], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const nodesView = render(<IrNodesView nodes={rows as unknown as IRNode[]} />);
    expect(nodesView.container.textContent).toBe('');
  });

  it('KAN-463：IrNodesView 容器畸形时在 IrView 上下文内上报 invalid-node，而非静默空片段', () => {
    const hostCatalog: ComponentCatalog = {
      Host: ({ node }) => <IrNodesView nodes={(node.props as unknown as { nodes: IRNode[] }).nodes} />,
      Label: catalog['Label']!,
    };
    const sparse = (() => {
      const array: unknown[] = [];
      array.length = 2;
      array[1] = n('l1', 'Label', { text: 'ok' });
      return array;
    })();
    const extra = [n('l1', 'Label', { text: 'ok' })] as unknown[] & { extra?: number };
    extra.extra = 1;
    const accessor: unknown[] = [];
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      configurable: true,
      get: () => n('l1', 'Label', { text: 'ok' }),
    });
    accessor.length = 1;
    for (const badNodes of ['not-an-array', sparse, extra, accessor]) {
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const { container } = render(
        <IrView node={n('host', 'Host', { nodes: badNodes as never })} catalog={hostCatalog} onSkip={onSkip} />,
      );
      expect(container.textContent).toBe('');
      expect(onSkip).toHaveBeenCalledTimes(1);
      expect(onSkip).toHaveBeenCalledWith('invalid-node', badNodes);
      cleanup();
    }
  });

  it('renderer 行（v2 §14）：cyclic IR → 拒绝递归渲染（invalid-node），不栈溢出', () => {
    const cyclic = n('loop', 'Panel', {}, {});
    cyclic.slots['default'] = [cyclic];
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const { container } = render(<IrView node={cyclic} catalog={catalog} onSkip={onSkip} />);
    expect(container.querySelectorAll('[data-testid="panel-loop"]')).toHaveLength(1);
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledWith('invalid-node', cyclic);
  });

  it('KAN-069：原型链类型名（__proto__/constructor/toString）→ catalog-missing 跳过，宿主不崩溃', () => {
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    for (const type of ['__proto__', 'constructor', 'toString']) {
      const { container } = render(<IrView node={n('x', type)} catalog={catalog} onSkip={onSkip} />);
      expect(container.textContent).toBe('');
      expect(onSkip).toHaveBeenCalledWith('catalog-missing', expect.objectContaining({ id: 'x', type }));
      cleanup();
    }
  });

  it('hostile catalog lookup descriptors → catalog-missing skip 且 getter 不执行', () => {
    let reads = 0;
    const hostileCatalog: Record<string, unknown> = { Panel: catalog['Panel'] };
    Object.defineProperty(hostileCatalog, 'Label', {
      enumerable: true,
      get() {
        reads += 1;
        return catalog['Label'];
      },
    });
    const node = n('h1', 'Label', { text: 'x' });
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const first = render(<IrView node={node} catalog={hostileCatalog as unknown as ComponentCatalog} onSkip={onSkip} />);
    expect(first.container.textContent).toBe('');
    expect(onSkip).toHaveBeenCalledWith('catalog-missing', node);
    expect(reads).toBe(0);
    cleanup();

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const onSkip2 = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const second = render(<IrView node={node} catalog={revoked as unknown as ComponentCatalog} onSkip={onSkip2} />);
    expect(second.container.textContent).toBe('');
    expect(onSkip2).toHaveBeenCalledWith('catalog-missing', node);
    expect(reads).toBe(0);
  });

  it('rejects array and class-instance catalogs as catalog-missing (KAN-670)', () => {
    const node = n('np1', 'Label', { text: 'x' });
    const arrayCatalog = Object.assign([], { Label: catalog['Label'] }) as unknown as ComponentCatalog;
    class ClassCatalog {
      readonly Label = catalog['Label'];
    }
    const classCatalog = new ClassCatalog() as unknown as ComponentCatalog;
    for (const bad of [arrayCatalog, classCatalog]) {
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const { container } = render(<IrView node={node} catalog={bad} onSkip={onSkip} />);
      expect(container.innerHTML).toBe('');
      expect(onSkip).toHaveBeenCalledWith('catalog-missing', node);
      cleanup();
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, ComponentCatalog[string]>, {
      Label: catalog['Label'],
    });
    render(<IrView node={node} catalog={nullProto} />);
    expect(screen.getByTestId('label-np1').textContent).toBe('x');
    cleanup();
  });

  it('catalog 值不是组件（字符串/数字/null）→ catalog-missing 跳过，绝不渲染成宿主 DOM 标签', () => {
    const node = n('nf', 'Label', { text: 'x' });
    for (const value of ['div', 42, null, {}, true]) {
      const bad = { Panel: catalog['Panel'], Label: value } as unknown as ComponentCatalog;
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const { container } = render(<IrView node={node} catalog={bad} onSkip={onSkip} />);
      // React 会把字符串类型当成原生宿主标签（'div' → 真 <div>），数字/对象则抛错；
      // 两者都必须落到 catalog-missing 的 fail-closed 跳过。
      expect(container.innerHTML).toBe('');
      expect(onSkip).toHaveBeenCalledWith('catalog-missing', node);
      cleanup();
    }
  });

  it('catches objects with arbitrary $$typeof symbols as catalog-missing instead of crashing React', () => {
    const node = n('fake', 'Label', { text: 'x' });
    const fakeElement = { $$typeof: Symbol.for('react.element'), type: 'span', key: null, ref: null, props: {} };
    for (const value of [{ $$typeof: Symbol('bogus') }, fakeElement]) {
      const bad = { Panel: catalog['Panel'], Label: value } as unknown as ComponentCatalog;
      const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
      const { container } = render(<IrView node={node} catalog={bad} onSkip={onSkip} />);
      expect(container.innerHTML).toBe('');
      expect(onSkip).toHaveBeenCalledWith('catalog-missing', node);
      cleanup();
    }
  });

  it('memo/forwardRef 组件对象（$$typeof 标记）仍可渲染', () => {
    const MemoLabel = memo(({ node: inner }: CatalogComponentProps) => (
      <span data-testid={`memo-${inner.id}`}>{String(inner.props.text ?? '')}</span>
    ));
    const memoCatalog: ComponentCatalog = { Label: MemoLabel };
    render(<IrView node={n('m1', 'Label', { text: 'memo' })} catalog={memoCatalog} />);
    expect(screen.getByTestId('memo-m1').textContent).toBe('memo');
  });

  it('IrNodesView 脱离 provider 渲染为空（不崩溃）', () => {
    const nodes: IRNode[] = [n('l1', 'Label', { text: 'x' })];
    const { container } = render(<IrNodesView nodes={nodes} />);
    expect(container.textContent).toBe('');
  });

  it('同一父节点多槽位含同 id 共享节点：无重复 React key 冲突', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const tree = n('p1', 'Panel', {}, {
        first: [n('shared', 'Label', { text: 'A' })],
        second: [n('shared', 'Label', { text: 'B' })],
      });
      render(<IrView node={tree} catalog={catalog} />);
      const labels = screen.getAllByTestId('label-shared');
      expect(labels.map((el) => el.textContent)).toEqual(['A', 'B']);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
  it('同一对象在多槽位按引用各展开一次（DAG 不误判为祖先环）', () => {
    const skips: string[] = [];
    const shared = n('shared', 'Label', { text: 'X' });
    const tree = n('p1', 'Panel', {}, { first: [shared], second: [shared] });
    render(
      <IrView node={tree} catalog={catalog} onSkip={(reason) => skips.push(reason)} />,
    );
    expect(screen.getAllByTestId('label-shared').map((el) => el.textContent)).toEqual(['X', 'X']);
    expect(skips).toEqual([]);
  });

  it('rejects non-plain props on IrView and IrNodesView instead of dropping inherited onSkip', () => {
    const tree = n('a', 'Label', { text: 'hi' });
    const inheritedView = Object.assign(Object.create({ onSkip: () => undefined }), {
      node: tree,
      catalog,
    });
    expect(() => IrView(inheritedView as never)).toThrow(
      /ir-view: props must be an object with own data properties/,
    );
    const inheritedNodes = Object.assign(Object.create({ extra: true }), { nodes: [tree] });
    expect(() => IrNodesView(inheritedNodes as never)).toThrow(
      /ir-view: props must be an object with own data properties/,
    );
    class ViewProps {
      readonly node = tree;
      readonly catalog = catalog;
    }
    expect(() => IrView(new ViewProps() as never)).toThrow(
      /ir-view: props must be an object with own data properties/,
    );
  });

  it('rejects unknown and symbol props on IrView and IrNodesView instead of ignoring typos', () => {
    const tree = n('a', 'Label', { text: 'hi' });
    expect(() => IrView({ node: tree, catalog, nodes: [tree] } as never)).toThrow(
      /ir-view: props has unknown key "nodes" \(known: node, catalog, onSkip\)/,
    );
    expect(() => IrNodesView({ nodes: [tree], catalog } as never)).toThrow(
      /ir-view: props has unknown key "catalog" \(known: nodes\)/,
    );
    const symbolProps: Record<string | symbol, unknown> = { node: tree, catalog };
    symbolProps[Symbol('extra')] = true;
    expect(() => IrView(symbolProps as never)).toThrow(/ir-view: props has unknown key "Symbol\(extra\)"/);
    const hiddenProps: Record<string, unknown> = { nodes: [tree] };
    Object.defineProperty(hiddenProps, 'catalog', { value: catalog, enumerable: false });
    expect(() => IrNodesView(hiddenProps as never)).toThrow(/ir-view: props has unknown key "catalog"/);
  });

  it('reads IrView and IrNodesView props via own descriptors without running getters', () => {
    let reads = 0;
    const tree = n('a', 'Label', { text: 'hi' });
    for (const prop of ['node', 'catalog', 'onSkip'] as const) {
      const hostile: Record<string, unknown> = { node: tree, catalog, onSkip: undefined };
      Object.defineProperty(hostile, prop, {
        enumerable: true,
        get() {
          reads += 1;
          return prop === 'node' ? tree : prop === 'catalog' ? catalog : undefined;
        },
      });
      expect(() => IrView(hostile as never), prop).toThrow(/own data/);
    }
    const revoked = Proxy.revocable({ node: tree, catalog }, {});
    revoked.revoke();
    expect(() => IrView(revoked.proxy as never)).toThrow(/own data/);
    expect(() => IrView(null as never)).toThrow(/own data/);
    expect(() => IrView({ node: tree, catalog, onSkip: 'nope' } as never)).toThrow(/own data/);
    expect(() => IrView({ node: tree, catalog, onSkip: 123 } as never)).toThrow(/own data/);

    const hostileNodes: Record<string, unknown> = {};
    Object.defineProperty(hostileNodes, 'nodes', {
      enumerable: true,
      get() {
        reads += 1;
        return [tree];
      },
    });
    expect(() => IrNodesView(hostileNodes as never)).toThrow(/own data/);
    const revokedNodes = Proxy.revocable({ nodes: [tree] }, {});
    revokedNodes.revoke();
    expect(() => IrNodesView(revokedNodes.proxy as never)).toThrow(/own data/);
    expect(() => IrNodesView(null as never)).toThrow(/own data/);
    const arrayIrProps: unknown = Object.assign([], { node: tree, catalog });
    expect(() => IrView(arrayIrProps as never)).toThrow(/props must be an object/);
    const arrayIrNodesProps: unknown = Object.assign([], { nodes: [tree] });
    expect(() => IrNodesView(arrayIrNodesProps as never)).toThrow(/props must be an object/);
    expect(reads).toBe(0);
    const normal = render(<IrView node={tree} catalog={catalog} onSkip={() => undefined} />);
    expect(normal.container.textContent).toContain('hi');
    cleanup();
    const empty = render(<IrNodesView nodes={[]} />);
    expect(empty.container.textContent).toBe('');
  });

  it('rejects listed props whose descriptors disappear after ownKeys', () => {
    const tree = n('a', 'Label', { text: 'hi' });
    const hideKey = (target: Record<string, unknown>, hiddenKey: string): unknown =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === hiddenKey ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
    for (const hiddenKey of ['node', 'catalog', 'onSkip'] as const) {
      const target = { node: tree, catalog, onSkip: () => undefined };
      const hidden = hideKey(target, hiddenKey);
      expect(() => IrView(hidden as never), hiddenKey).toThrow(
        new RegExp(`props\\.${hiddenKey} must be an own data property`),
      );
      expect((hidden as Record<string, unknown>)[hiddenKey]).toBe(target[hiddenKey]);
    }
    const hiddenNodes = hideKey({ nodes: [tree] }, 'nodes');
    expect(() => IrNodesView(hiddenNodes as never)).toThrow(/props\.nodes must be an own data property/);
    const normal = render(<IrView node={tree} catalog={catalog} />);
    expect(normal.container.textContent).toContain('hi');
  });
});

describe('IrView rejects symbol slot keys', () => {
  it('reports invalid IR instead of silently omitting symbol-keyed children', () => {
    const slots: Record<PropertyKey, IRNode[]> = {};
    slots[Symbol('hidden')] = [n('h1', 'Label', { text: 'hidden' })];
    const tree = n('p1', 'Panel', {}, slots as Record<string, IRNode[]>);
    const onSkip = vi.fn<(reason: IrSkipReason, node: unknown) => void>();
    const { container } = render(<IrView node={tree} catalog={catalog} onSkip={onSkip} />);

    expect(container.textContent).toBe('');
    expect(onSkip).toHaveBeenCalledWith('invalid-node', tree);
  });
});

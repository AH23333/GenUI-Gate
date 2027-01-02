import type { IRNode, JsonObject } from '@genui/ir';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diffTrees } from '../src/diff';

function node(
  id: string,
  type: string,
  props: JsonObject = {},
  slots: Record<string, IRNode[]> = {},
): IRNode {
  return { id, type, props, slots };
}

function nodeCount(root: IRNode): number {
  let count = 0;
  const stack: IRNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    count += 1;
    for (const children of Object.values(current.slots)) {
      for (const child of children) stack.push(child);
    }
  }
  return count;
}

function treeArbitrary(maxDepth: number): fc.Arbitrary<IRNode> {
  const makeNode = (slotsArb: fc.Arbitrary<Record<string, IRNode[]>>): fc.Arbitrary<IRNode> =>
    fc.record({
      id: fc.nat({ max: 999999 }).map((n) => `n${n}`),
      type: fc.constantFrom('Text', 'Row', 'Button'),
      props: fc.dictionary(fc.constantFrom('a', 'b', 'c', 'k'), fc.nat({ max: 99 })),
      slots: slotsArb,
    });
  if (maxDepth <= 0) {
    return makeNode(fc.constant({}));
  }
  const childArb = treeArbitrary(maxDepth - 1);
  return makeNode(
    fc.dictionary(
      fc.constantFrom('default', 'footer'),
      fc.array(childArb, { maxLength: 2 }),
    ),
  );
}

describe('diffTrees (v2 §9.1 提案 diff，路径键控)', () => {
  it('previous === null：全部 added（含 <root>），无 removed/changed/unchanged', () => {
    const next = node('root', 'Column', { gap: 8 }, {
      default: [node('c1', 'Text', { content: 'hi' })],
    });
    const diff = diffTrees(null, next);
    expect(diff.added).toEqual(['<root>', '<root>/slots.default[0]']);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.unchangedCount).toBe(0);
  });

  it('diffs non-enumerable slots instead of treating them as absent', () => {
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: [node('h1', 'Text', { content: 'v1' })],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const next = node('root', 'Column', {}, slots);
    const diff = diffTrees(null, next);
    expect(diff.added).toEqual(['<root>', '<root>/slots.hidden[0]']);
  });

  it('rejects slots carrying symbol own keys instead of silently dropping them', () => {
    const slots: Record<PropertyKey, IRNode[]> = { default: [node('c1', 'Text')] };
    slots[Symbol('extra')] = [node('hidden', 'Text')];
    expect(() =>
      diffTrees(null, node('root', 'Column', {}, slots as unknown as Record<string, IRNode[]>)),
    ).toThrow(RangeError);
    expect(() =>
      diffTrees(null, node('root', 'Column', {}, slots as unknown as Record<string, IRNode[]>)),
    ).toThrow(/symbol/);
  });

  it('rejects cyclic slots with RangeError instead of looping forever', () => {
    const a = node('a', 'Column');
    const b = node('b', 'Row');
    a.slots = { default: [b] };
    b.slots = { default: [a] };
    expect(() => diffTrees(null, a)).toThrow(RangeError);
    expect(() => diffTrees(null, a)).toThrow('slot cycle detected at <root>/slots.default[0]/slots.default[0]');
  });

  it('rejects hostile node/slot descriptors and revoked proxies with RangeError without invoking getters', () => {
    let reads = 0;
    const withGetter: IRNode = node('root', 'Column', { content: 'ok' });
    const props = { content: 'ok' };
    Object.defineProperty(props, 'content', {
      enumerable: true,
      get() {
        reads += 1;
        return 'ok';
      },
    });
    withGetter.props = props;
    expect(() => diffTrees(null, withGetter)).toThrow(RangeError);
    expect(reads).toBe(0);

    const slotsGetter = node('root', 'Column');
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'default', {
      enumerable: true,
      get() {
        reads += 1;
        return [node('c1', 'Text')];
      },
    });
    slotsGetter.slots = slots;
    expect(() => diffTrees(null, slotsGetter)).toThrow(RangeError);
    expect(reads).toBe(0);

    const children: IRNode[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return node('c1', 'Text');
      },
    });
    children.length = 1;
    const arrayGetter = node('root', 'Column', {}, { default: children });
    expect(() => diffTrees(null, arrayGetter)).toThrow(RangeError);
    expect(reads).toBe(0);

    const revoked = Proxy.revocable(node('root', 'Text'), {});
    revoked.revoke();
    expect(() => diffTrees(null, revoked.proxy)).toThrow(RangeError);
  });

  it('rejects slot children arrays carrying extra own properties', () => {
    const named = [node('c1', 'Text')];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    expect(() => diffTrees(null, node('root', 'Column', {}, { default: named }))).toThrow(RangeError);

    const symbolic = [node('c1', 'Text')] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    expect(() =>
      diffTrees(null, node('root', 'Column', {}, { default: symbolic as unknown as IRNode[] })),
    ).toThrow(RangeError);
    expect(diffTrees(null, node('root', 'Column', {}, { default: [node('c1', 'Text')] })).added).toEqual([
      '<root>',
      '<root>/slots.default[0]',
    ]);
  });

  it('does not mistake a shared DAG node in sibling slots for a cycle', () => {
    const shared = node('shared', 'Text', { c: 'x' });
    const root = node('root', 'Column', {}, { default: [shared, shared] });
    const diff = diffTrees(null, root);
    expect(diff.added).toEqual(['<root>', '<root>/slots.default[0]', '<root>/slots.default[1]']);
  });

  it('同树 diff：全 unchanged，计数 = 节点总数', () => {
    const tree = node('root', 'Column', { gap: 8 }, {
      default: [
        node('c1', 'Text', { content: 'hi' }),
        node('c2', 'Button', { label: 'ok' }, { footer: [node('c3', 'Text')] }),
      ],
    });
    const diff = diffTrees(tree, tree);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.unchangedCount).toBe(nodeCount(tree));
  });

  it('路径格式：`<root>/slots.<name>[<idx>]`，槽名与索引按文档序展开', () => {
    const tree = node('root', 'Column', {}, {
      default: [node('c1', 'Text'), node('c2', 'Text')],
      footer: [node('f1', 'Text')],
    });
    const diff = diffTrees(null, tree);
    expect(diff.added).toEqual([
      '<root>',
      '<root>/slots.default[0]',
      '<root>/slots.default[1]',
      '<root>/slots.footer[0]',
    ]);
  });

  it('同路径 type 变化 → changed', () => {
    const previous = node('root', 'Column', {}, { default: [node('c1', 'Text')] });
    const next = node('root', 'Column', {}, { default: [node('c1', 'Row')] });
    const diff = diffTrees(previous, next);
    expect(diff.changed).toEqual(['<root>/slots.default[0]']);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.unchangedCount).toBe(1);
  });

  it('同路径 props 变化 → changed；props 键序无关（canonical 比较）→ unchanged', () => {
    const previous = node('root', 'Text', { a: 1, b: 2 });
    const changed = node('root', 'Text', { a: 1, b: 3 });
    const reordered = node('root', 'Text', { b: 2, a: 1 });
    expect(diffTrees(previous, changed).changed).toEqual(['<root>']);
    expect(diffTrees(previous, reordered).changed).toEqual([]);
    expect(diffTrees(previous, reordered).unchangedCount).toBe(1);
  });

  it('仅 id 不同（内容同 type+props）→ unchanged（内容基准，非 id 基准）', () => {
    const previous = node('a', 'Text', { content: 'x' });
    const next = node('b', 'Text', { content: 'x' });
    expect(diffTrees(previous, next).unchangedCount).toBe(1);
  });

  it('子树新增 → added；子树移除 → removed', () => {
    const previous = node('root', 'Column', {}, { default: [node('c1', 'Text')] });
    const next = node('root', 'Column', {}, { default: [node('c1', 'Text'), node('c2', 'Row', {}, { footer: [node('g', 'Text')] })] });
    const added = diffTrees(previous, next);
    expect(added.added).toEqual(['<root>/slots.default[1]', '<root>/slots.default[1]/slots.footer[0]']);
    expect(added.removed).toEqual([]);
    const removed = diffTrees(next, previous);
    expect(removed.removed).toEqual(['<root>/slots.default[1]', '<root>/slots.default[1]/slots.footer[0]']);
    expect(removed.added).toEqual([]);
  });

  it('escapes slot path delimiters so exotic slot names cannot overwrite nested node paths', () => {
    const tree = (nestedText: string): IRNode =>
      node('root', 'Column', {}, {
        a: [node('nested', 'Column', {}, { b: [node('nestedChild', 'Text', { text: nestedText })] })],
        'a[0]/slots.b': [node('exotic', 'Text', { text: 'same' })],
      });
    const fromEmpty = diffTrees(null, tree('new'));
    expect(fromEmpty.added).toEqual([
      '<root>',
      '<root>/slots.a[0]',
      '<root>/slots.a[0]/slots.b[0]',
      '<root>/slots.a%5B0%5D%2Fslots.b[0]',
    ]);
    const changed = diffTrees(tree('old'), tree('new'));
    expect(changed.changed).toEqual(['<root>/slots.a[0]/slots.b[0]']);
    expect(changed.unchangedCount).toBe(3);
  });

  it('确定性 + 划分不变量（200 runs）', () => {
    fc.assert(
      fc.property(treeArbitrary(2), treeArbitrary(2), (previous, next) => {
        const diff = diffTrees(previous, next);
        // 确定性：同一对树两次 diff 结果深度相等
        expect(diff).toEqual(diffTrees(previous, next));
        // 划分不变量：added+changed+unchanged = next 节点数；removed+changed+unchanged = previous 节点数
        expect(diff.added.length + diff.changed.length + diff.unchangedCount).toBe(nodeCount(next));
        expect(diff.removed.length + diff.changed.length + diff.unchangedCount).toBe(nodeCount(previous));
        expect(diffTrees(null, next).added.length).toBe(nodeCount(next));
      }),
      { numRuns: 200 },
    );
  }, 30000);
});

describe('diffTrees sparse slot array guard', () => {
  it('rejects a sparse slot children proxy without scanning indices', () => {
    const target = new Array(20_000);
    let descriptorCalls = 0;
    const child = node('c', 'Text');
    const fakeChildren = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value: child, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    const root = node('r', 'Row', {}, { content: fakeChildren as unknown as IRNode[] });
    expect(() => diffTrees(null, root)).toThrow(/must not be sparse/);
    expect(descriptorCalls).toBe(0);
  });

  it('scans slot child keys once so a stateful ownKeys proxy is not misclassified as sparse', () => {
    let ownKeysCalls = 0;
    const child = node('c', 'Text');
    const children = new Proxy([child], {
      ownKeys(target) {
        ownKeysCalls += 1;
        if (ownKeysCalls > 1) throw new Error('stateful ownKeys trap');
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const root = node('r', 'Row', {}, { default: children });
    expect(diffTrees(null, root).added).toEqual(['<root>', '<root>/slots.default[0]']);
    expect(ownKeysCalls).toBe(1);
  });
});

describe('diffTrees non-plain props/slots guard (KAN-465)', () => {
  it('rejects primitive, null, and array props instead of hashing them as node props', () => {
    for (const props of ['hello', 42, null, ['a'], true]) {
      const root = { id: 'r', type: 'Text', props, slots: {} } as unknown as IRNode;
      expect(() => diffTrees(null, root)).toThrow(/props must be a plain object/);
    }
  });

  it('rejects Date, Map, and class-instance slots even when they expose no keys', () => {
    class SlotsBox {
      default = [node('c', 'Text')];
    }
    for (const slots of [new Date(), new Map(), new SlotsBox()]) {
      const root = { id: 'r', type: 'Text', props: {}, slots } as unknown as IRNode;
      expect(() => diffTrees(null, root)).toThrow(/slots must be a plain object/);
    }
  });

  it('rejects non-plain node instances and functions', () => {
    class NodeBox {
      id = 'r';
      type = 'Text';
      props = {};
      slots = {};
    }
    const box = new NodeBox();
    expect(() => diffTrees(null, box as unknown as IRNode)).toThrow(/invalid node/);
    const fn = Object.assign(function nodeFn() {}, { id: 'r', type: 'Text', props: {}, slots: {} });
    expect(() => diffTrees(null, fn as unknown as IRNode)).toThrow(/invalid node/);
  });

  it('still accepts null-prototype props and slots records', () => {
    const props = Object.create(null) as JsonObject;
    props.text = 'ok';
    const slots = Object.create(null) as Record<string, IRNode[]>;
    slots.default = [node('c', 'Text')];
    const root = { id: 'r', type: 'Row', props, slots } as IRNode;
    expect(diffTrees(null, root).added).toEqual(['<root>', '<root>/slots.default[0]']);
  });

  it('rejects nodes with missing or blank ids and blank component types', () => {
    const malformed = [
      { type: 'Text', props: {}, slots: {} },
      { id: '   ', type: 'Text', props: {}, slots: {} },
      { id: 'r', type: '   ', props: {}, slots: {} },
    ];
    for (const bad of malformed) {
      expect(() => diffTrees(null, bad as unknown as IRNode)).toThrow(RangeError);
    }
    expect(() =>
      diffTrees(null, {
        id: 'r',
        type: 'Column',
        props: {},
        slots: { default: [{ type: 'Text', props: {}, slots: {} }] },
      } as unknown as IRNode),
    ).toThrow(/<root>\/slots\.default\[0\]\.id must be an own data property/);
    expect(() =>
      diffTrees(null, {
        id: 'r',
        type: 'Column',
        props: {},
        slots: { default: [{ id: 'c', type: '\t', props: {}, slots: {} }] },
      } as unknown as IRNode),
    ).toThrow(/<root>\/slots\.default\[0\]\.type must be a non-empty string/);
  });

  it('accepts control-only node ids matching the IR/timeline contract (KAN-673)', () => {
    for (const id of ['\r', '\t', '\n']) {
      const root = node(id, 'Column', {}, { default: [node(id, 'Text')] });
      expect(diffTrees(null, root)).toEqual({
        added: ['<root>', '<root>/slots.default[0]'],
        removed: [],
        changed: [],
        unchangedCount: 0,
      });
    }
    for (const id of ['', '   ', '\u00a0', '\u2003']) {
      expect(() => diffTrees(null, node(id, 'Text'))).toThrow(/id must be a non-empty string/);
    }
    expect(() => diffTrees(null, node('\r', '\t'))).toThrow(/type must be a non-empty string/);
  });

  it('diffs hidden non-enumerable props and rejects hidden accessors', () => {
    const withHidden = (hidden: string | undefined): IRNode => {
      const props: Record<string, unknown> = { text: 'A' };
      if (hidden !== undefined) {
        Object.defineProperty(props, 'hidden', { value: hidden, enumerable: false });
      }
      return { id: 'r', type: 'Text', props: props as JsonObject, slots: {} };
    };
    expect(diffTrees(withHidden(undefined), withHidden('injected')).changed).toEqual(['<root>']);
    expect(diffTrees(withHidden('old'), withHidden('new')).changed).toEqual(['<root>']);
    expect(diffTrees(withHidden('same'), withHidden('same')).changed).toEqual([]);

    const accessorProps = { text: 'A' };
    Object.defineProperty(accessorProps, 'secret', {
      enumerable: false,
      get() {
        throw new Error('accessor must not run');
      },
    });
    expect(() =>
      diffTrees(null, { id: 'r', type: 'Text', props: accessorProps as JsonObject, slots: {} }),
    ).toThrow(/invalid props/);
  });
});


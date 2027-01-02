import type { IRNode, JsonValue } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, checkLimits } from '../src/limits';

function leaf(id: string): IRNode {
  return { id, type: 'Text', props: {}, slots: {} };
}

function chain(depth: number): IRNode {
  const root = leaf('n0');
  let current = root;
  for (let i = 1; i < depth; i++) {
    const child = leaf(`n${i}`);
    current.slots = { default: [child] };
    current = child;
  }
  return root;
}

function wide(count: number): IRNode {
  const children = Array.from({ length: count }, (_, i) => leaf(`c${i}`));
  return { id: 'root', type: 'Row', props: {}, slots: { default: children } };
}

describe('DEFAULT_LIMITS (ARCHITECTURE §5.3 hard-limit defaults)', () => {
  // Other tests exercise DEFAULT_LIMITS via boundary helpers (chain(32/33),
  // wide(64/65)) and via DEFAULT_LIMITS.maxPropBytes +/- k — which never pins
  // the ABSOLUTE documented values, so a silent drift of maxNodes/maxPropBytes
  // would go uncaught. Pin the exact object (mirrors queue.test DEFAULT_SESSION_LIMITS).
  it('matches the documented absolute defaults', () => {
    expect(DEFAULT_LIMITS).toEqual({
      maxDepth: 32,
      maxNodes: 2000,
      maxChildrenPerNode: 64,
      maxPropBytes: 16384,
    });
  });
});

describe('checkLimits', () => {
  it('passes a small tree with no violations', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Column',
      props: { gap: 8 },
      slots: {
        default: [
          { id: 'n1', type: 'Text', props: { content: 'hello' }, slots: {} },
          { id: 'n2', type: 'Button', props: { label: '确定' }, slots: {} },
        ],
      },
    };
    expect(checkLimits(ir, DEFAULT_LIMITS)).toEqual([]);
  });

  it('flags depth beyond the limit at the offending path', () => {
    const violations = checkLimits(chain(33), DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.tree-depth',
      action: 'block',
      severity: 'critical',
    });
    expect(violations[0]!.nodePath).toContain('slots.default[0]');
  });

  it('does not flag depth exactly at the limit', () => {
    expect(checkLimits(chain(32), DEFAULT_LIMITS)).toEqual([]);
  });

  it('flags node count beyond the limit and stops scanning', () => {
    const violations = checkLimits(chain(2500), DEFAULT_LIMITS);
    expect(violations[0]!.ruleId).toBe('limits.tree-depth');
    expect(violations.at(-1)!.ruleId).toBe('limits.node-count');
    expect(violations.length).toBeLessThan(2 * DEFAULT_LIMITS.maxNodes);
  });

  it('flags children count beyond the limit', () => {
    const violations = checkLimits(wide(65), DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.children-count',
      action: 'block',
    });
  });

  it('rejects oversized child arrays before enumerating their indexes', () => {
    let ownKeysReads = 0;
    const target = Array.from({ length: 65 }, (_, i) => leaf(`child-${i}`));
    const children = new Proxy(target, {
      ownKeys(array) {
        ownKeysReads += 1;
        return Reflect.ownKeys(array);
      },
    });
    const root: IRNode = { id: 'root', type: 'Row', props: {}, slots: { default: children } };

    const violations = checkLimits(root, DEFAULT_LIMITS);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ruleId: 'limits.children-count', action: 'block' });
    expect(ownKeysReads).toBe(0);
  });

  it('does not flag children count exactly at the limit', () => {
    expect(checkLimits(wide(64), DEFAULT_LIMITS)).toEqual([]);
  });

  it('flags oversized string props by UTF-8 byte length', () => {
    const ascii = 'x'.repeat(20000);
    const cjk = '好'.repeat(6000);
    for (const content of [ascii, cjk]) {
      const node: IRNode = { id: 'a', type: 'Text', props: { content }, slots: {} };
      const violations = checkLimits(node, DEFAULT_LIMITS);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        ruleId: 'limits.prop-size',
        action: 'block',
        nodePath: '<root>.props.content',
      });
    }
  });

  it('does not flag props at exactly the byte limit', () => {
    // A prop value is measured on its own JSON size; a plain string contributes
    // its UTF-8 bytes plus the two JSON quote delimiters.
    const node: IRNode = {
      id: 'a',
      type: 'Text',
      props: { content: 'x'.repeat(DEFAULT_LIMITS.maxPropBytes - 2) },
      slots: {},
    };
    expect(checkLimits(node, DEFAULT_LIMITS)).toEqual([]);
    const over: IRNode = {
      id: 'a',
      type: 'Text',
      props: { content: 'x'.repeat(DEFAULT_LIMITS.maxPropBytes - 1) },
      slots: {},
    };
    expect(checkLimits(over, DEFAULT_LIMITS)).toMatchObject([{ ruleId: 'limits.prop-size' }]);
  });

  it('counts JSON escaping and object separators toward the prop byte limit', () => {
    const mixedString =
      '"\\\b\t\n\f\r\0\u001f你好😀' + String.fromCharCode(0xd800) + 'x' + String.fromCharCode(0xdc00);
    const mixedStringBytes = new TextEncoder().encode(JSON.stringify(mixedString)).length;
    const exactMixedString = mixedString + 'x'.repeat(DEFAULT_LIMITS.maxPropBytes - mixedStringBytes);
    expect(new TextEncoder().encode(JSON.stringify(exactMixedString)).length).toBe(DEFAULT_LIMITS.maxPropBytes);
    expect(
      checkLimits(
        { id: 'exact-mixed-string', type: 'Text', props: { value: exactMixedString }, slots: {} },
        DEFAULT_LIMITS,
      ),
    ).toEqual([]);
    expect(
      checkLimits(
        { id: 'over-mixed-string', type: 'Text', props: { value: `${exactMixedString}x` }, slots: {} },
        DEFAULT_LIMITS,
      ),
    ).toMatchObject([{ ruleId: 'limits.prop-size' }]);

    const escapedString = '\0'.repeat(Math.floor((DEFAULT_LIMITS.maxPropBytes - 2) / 6) + 1);
    expect(new TextEncoder().encode(JSON.stringify(escapedString)).length).toBeGreaterThan(
      DEFAULT_LIMITS.maxPropBytes,
    );
    const escapedStringNode: IRNode = {
      id: 'escaped-string',
      type: 'Text',
      props: { value: escapedString },
      slots: {},
    };
    expect(checkLimits(escapedStringNode, DEFAULT_LIMITS)).toMatchObject([{ ruleId: 'limits.prop-size' }]);

    const escapedKey = '\0'.repeat(Math.floor((DEFAULT_LIMITS.maxPropBytes - 4) / 6) + 1);
    const escapedKeyNode: IRNode = {
      id: 'escaped-key',
      type: 'Text',
      props: { value: { [escapedKey]: 0 } },
      slots: {},
    };
    expect(new TextEncoder().encode(JSON.stringify(escapedKeyNode.props.value)).length).toBeGreaterThan(
      DEFAULT_LIMITS.maxPropBytes,
    );
    expect(checkLimits(escapedKeyNode, DEFAULT_LIMITS)).toMatchObject([{ ruleId: 'limits.prop-size' }]);

    const separatedEntries: Record<string, JsonValue> = { a: 0, b: 0 };
    const separatedNode: IRNode = {
      id: 'separators',
      type: 'Text',
      props: { value: separatedEntries },
      slots: {},
    };
    const separatorLimit = new TextEncoder().encode(JSON.stringify(separatedEntries)).length - 1;
    expect(
      checkLimits(separatedNode, { ...DEFAULT_LIMITS, maxPropBytes: separatorLimit }),
    ).toMatchObject([{ ruleId: 'limits.prop-size' }]);
  });

  it('counts object keys and numeric arrays, closing the key/digit size bypass', () => {
    // Long keys carry the payload: counting only string values weighed this as 0.
    const longKeys: Record<string, JsonValue> = {};
    for (let i = 0; i < 40; i += 1) longKeys[`k${i}-${'x'.repeat(500)}`] = 1;
    const keyNode: IRNode = { id: 'a', type: 'Text', props: { blob: longKeys }, slots: {} };
    expect(checkLimits(keyNode, DEFAULT_LIMITS)).toMatchObject([{ ruleId: 'limits.prop-size' }]);

    // A numeric array under the scan budget but far over the byte limit.
    const numbers: number[] = [];
    for (let i = 0; i < 4000; i += 1) numbers.push(123456789);
    const numberNode: IRNode = { id: 'a', type: 'Text', props: { values: numbers }, slots: {} };
    expect(checkLimits(numberNode, DEFAULT_LIMITS)).toMatchObject([{ ruleId: 'limits.prop-size' }]);

    // Small payloads are still under the limit after the accounting change.
    const small: IRNode = {
      id: 'a',
      type: 'Text',
      props: { ok: true, count: 42, nested: [null, { s: 'x' }] },
      slots: {},
    };
    expect(checkLimits(small, DEFAULT_LIMITS)).toEqual([]);
  });

  it('measures nested array/object props by serialized JSON bytes', () => {
    const within: IRNode = {
      id: 'a',
      type: 'Text',
      props: { config: { items: ['x'.repeat(100), { nested: 'y'.repeat(100) }] } },
      slots: {},
    };
    expect(checkLimits(within, DEFAULT_LIMITS)).toEqual([]);

    const over: IRNode = {
      id: 'a',
      type: 'Text',
      props: { config: { items: ['x'.repeat(8200), 'y'.repeat(8200)] } },
      slots: {},
    };
    const violations = checkLimits(over, DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ruleId: 'limits.prop-size', action: 'block' });
  });

  it('counts non-enumerable nested object keys toward the prop byte budget', () => {
    const nested: Record<string, JsonValue> = {};
    Object.defineProperty(nested, 'hidden', {
      value: 'x'.repeat(DEFAULT_LIMITS.maxPropBytes + 1),
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const node: IRNode = { id: 'a', type: 'Text', props: { config: nested }, slots: {} };
    const violations = checkLimits(node, DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.prop-size',
      action: 'block',
      nodePath: '<root>.props.config',
    });
  });

  it('fails closed on arrays carrying extra own properties inside props', () => {
    const list: unknown[] = [1];
    Object.defineProperty(list, 'hidden', {
      value: 'x'.repeat(DEFAULT_LIMITS.maxPropBytes + 1),
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const named: IRNode = {
      id: 'a',
      type: 'Text',
      props: { config: { list } as never },
      slots: {},
    };
    const namedViolations = checkLimits(named, DEFAULT_LIMITS);
    expect(namedViolations).toHaveLength(1);
    expect(namedViolations[0]).toMatchObject({
      ruleId: 'limits.prop-size',
      action: 'block',
      nodePath: '<root>.props.config',
    });

    const symbolic: unknown[] = [1];
    (symbolic as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
    const symbol: IRNode = {
      id: 'b',
      type: 'Text',
      props: { config: { list: symbolic } as never },
      slots: {},
    };
    const symbolViolations = checkLimits(symbol, DEFAULT_LIMITS);
    expect(symbolViolations).toHaveLength(1);
    expect(symbolViolations[0]).toMatchObject({ ruleId: 'limits.prop-size', action: 'block' });
  });

  it('fails closed on objects carrying symbol own properties inside props', () => {
    const hidden: Record<PropertyKey, unknown> = {};
    hidden[Symbol('hidden')] = 'x'.repeat(DEFAULT_LIMITS.maxPropBytes + 1);
    const namedViolations = checkLimits(
      { id: 's1', type: 'Text', props: { config: hidden as never }, slots: {} } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(namedViolations).toHaveLength(1);
    expect(namedViolations[0]).toMatchObject({
      ruleId: 'limits.prop-size',
      action: 'block',
      nodePath: '<root>.props.config',
    });

    const small: Record<PropertyKey, unknown> = {};
    small[Symbol('meta')] = 'ok';
    const symbolViolations = checkLimits(
      { id: 's2', type: 'Text', props: { config: small as never }, slots: {} } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(symbolViolations).toHaveLength(1);
    expect(symbolViolations[0]).toMatchObject({ ruleId: 'limits.prop-size', action: 'block' });
    expect(
      checkLimits(
        { id: 's3', type: 'Text', props: { config: { list: ['a'] } as never }, slots: {} } as IRNode,
        DEFAULT_LIMITS,
      ),
    ).toEqual([]);
  });

  it('fails closed when a prop scan exceeds the budget (cyclic prop)', () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    const node = {
      id: 'a',
      type: 'Text',
      props: { bad: cyclic },
      slots: {},
    } as unknown as IRNode;
    const violations = checkLimits(node, DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ruleId: 'limits.prop-size', action: 'block' });
    expect(violations[0]!.message).toContain('scan budget');
  });

  it('fails closed on nested props that are not JSON values', () => {
    const date = { id: 'date', type: 'Text', props: { config: new Date() }, slots: {} } as unknown as IRNode;
    const map = { id: 'map', type: 'Text', props: { config: new Map([['k', 'v']]) }, slots: {} } as unknown as IRNode;
    const custom = Object.create({ inherited: true });
    custom.value = 'x';
    const customNode = { id: 'custom', type: 'Text', props: { config: custom }, slots: {} } as unknown as IRNode;
    const invalidValues: unknown[] = [undefined, () => undefined, Symbol('x'), 1n, Number.NaN, Number.POSITIVE_INFINITY];
    const invalidNodes = invalidValues.map((config, index) =>
      ({ id: `invalid-${index}`, type: 'Text', props: { config }, slots: {} }) as unknown as IRNode,
    );

    for (const ir of [date, map, customNode, ...invalidNodes]) {
      expect(checkLimits(ir, DEFAULT_LIMITS)).toEqual(
        expect.arrayContaining([expect.objectContaining({ ruleId: 'limits.prop-size', action: 'block' })]),
      );
    }
  });

  it('detects slot cycles instead of burning through maxNodes (even a huge limit terminates)', () => {
    const a = leaf('a');
    const b = leaf('b');
    a.slots = { default: [b] };
    b.slots = { default: [a] };
    const violations = checkLimits(a, { ...DEFAULT_LIMITS, maxNodes: 10 });
    expect(violations.some((v) => v.ruleId === 'limits.node-count')).toBe(false);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.tree-cycle',
      action: 'block',
      severity: 'critical',
      nodePath: '<root>/slots.default[0]/slots.default[0]',
    });
    const huge = checkLimits(a, { ...DEFAULT_LIMITS, maxNodes: Number.MAX_SAFE_INTEGER });
    expect(huge.map((v) => v.ruleId)).toEqual(['limits.tree-cycle']);
  });

  it('does not mistake a shared DAG node in sibling slots for a cycle', () => {
    const shared = leaf('shared');
    const root: IRNode = {
      id: 'root',
      type: 'Column',
      props: {},
      slots: { default: [shared, shared] },
    };
    expect(checkLimits(root, DEFAULT_LIMITS)).toEqual([]);
  });

  it('walks a 10k-deep tree without stack overflow', () => {
    const violations = checkLimits(chain(10_000), DEFAULT_LIMITS);
    const byRule = new Set(violations.map((v) => v.ruleId));
    expect(byRule.has('limits.tree-depth')).toBe(true);
    expect(byRule.has('limits.node-count')).toBe(true);
  });

  it('walks in document order for deterministic violation paths', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Column',
      props: {},
      slots: {
        header: [leaf('h1')],
        default: [leaf('d1'), leaf('d2')],
      },
    };
    const deepHeader = chain(40);
    const irWithDeep: IRNode = {
      id: 'root',
      type: 'Column',
      props: {},
      slots: {
        header: [deepHeader],
        default: [leaf('d1')],
      },
    };
    expect(checkLimits(ir, DEFAULT_LIMITS)).toEqual([]);
    const violations = checkLimits(irWithDeep, DEFAULT_LIMITS);
    expect(violations[0]!.nodePath.startsWith('<root>/slots.header[0]')).toBe(true);
  });

  it('fails closed on hostile node/prop/slot accessors and revoked proxies without running getters', () => {
    let reads = 0;
    const hostileNode = { id: 'a', type: 'Text', slots: {} } as unknown as Record<string, unknown>;
    Object.defineProperty(hostileNode, 'props', {
      enumerable: true,
      get() {
        reads += 1;
        return { content: 'ok' };
      },
    });
    const nodeViolations = checkLimits(hostileNode as unknown as IRNode, DEFAULT_LIMITS);
    expect(nodeViolations.some((v) => v.action === 'block')).toBe(true);
    expect(reads).toBe(0);

    const hostileProp: Record<string, unknown> = {};
    Object.defineProperty(hostileProp, 'content', {
      enumerable: true,
      get() {
        reads += 1;
        return 'x';
      },
    });
    const propViolations = checkLimits(
      { id: 'b', type: 'Text', props: hostileProp, slots: {} } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(propViolations.some((v) => v.ruleId === 'limits.prop-size' && v.action === 'block')).toBe(true);
    expect(reads).toBe(0);

    const hostileSlots: Record<string, IRNode[]> = {};
    Object.defineProperty(hostileSlots, 'default', {
      enumerable: true,
      get() {
        reads += 1;
        return [leaf('c')];
      },
    });
    const slotViolations = checkLimits(
      { id: 'c', type: 'Column', props: {}, slots: hostileSlots } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(slotViolations.some((v) => v.action === 'block')).toBe(true);
    expect(reads).toBe(0);

    const hostileChildren: IRNode[] = [];
    Object.defineProperty(hostileChildren, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return leaf('c');
      },
    });
    hostileChildren.length = 1;
    const childrenViolations = checkLimits(
      { id: 'd', type: 'Column', props: {}, slots: { default: hostileChildren } } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(childrenViolations.some((v) => v.action === 'block')).toBe(true);
    expect(reads).toBe(0);

    const revoked = Proxy.revocable(leaf('e'), {});
    revoked.revoke();
    const revokedViolations = checkLimits(revoked.proxy, DEFAULT_LIMITS);
    expect(revokedViolations.some((v) => v.action === 'block')).toBe(true);
  });

  it('fails closed on slot children arrays carrying extra own properties', () => {
    const extraNamed: IRNode[] = [leaf('a')];
    Object.defineProperty(extraNamed, 'extra', { value: 'hidden', enumerable: false });
    const namedViolations = checkLimits(
      { id: 'e1', type: 'Column', props: {}, slots: { default: extraNamed } } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(namedViolations.some((v) => v.action === 'block' && /extra/.test(v.message))).toBe(true);

    const extraSymbol = [leaf('b')] as unknown as Record<PropertyKey, unknown>;
    extraSymbol[Symbol('extra')] = true;
    const symbolViolations = checkLimits(
      { id: 'e2', type: 'Column', props: {}, slots: { default: extraSymbol as unknown as IRNode[] } } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(symbolViolations.some((v) => v.action === 'block' && /extra/.test(v.message))).toBe(true);
    expect(checkLimits(wide(1), DEFAULT_LIMITS)).toEqual([]);
  });

  it('rejects invalid or accessor limit values before traversing nodes', () => {
    const ir = wide(65);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, '10', undefined]) {
      expect(() => checkLimits(ir, { ...DEFAULT_LIMITS, maxNodes: bad } as never)).toThrow(RangeError);
      expect(() => checkLimits(ir, { ...DEFAULT_LIMITS, maxDepth: bad } as never)).toThrow(RangeError);
      expect(() => checkLimits(ir, { ...DEFAULT_LIMITS, maxPropBytes: bad } as never)).toThrow(RangeError);
      expect(() => checkLimits(ir, { ...DEFAULT_LIMITS, maxChildrenPerNode: bad } as never)).toThrow(RangeError);
    }
    expect(() => checkLimits(ir, null as never)).toThrow(RangeError);
    expect(() => checkLimits(ir, { maxDepth: 32, maxNodes: 10, maxChildrenPerNode: 64 } as never)).toThrow(RangeError);

    let reads = 0;
    const hostile: Record<string, unknown> = { ...DEFAULT_LIMITS };
    Object.defineProperty(hostile, 'maxNodes', {
      enumerable: true,
      get() {
        reads += 1;
        return 10;
      },
    });
    expect(() => checkLimits(ir, hostile as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects unknown keys and array limits instead of silently ignoring typos', () => {
    const ir = wide(65);
    expect(() => checkLimits(ir, { ...DEFAULT_LIMITS, maxNode: 1 } as never)).toThrow(
      /unknown key "maxNode"/,
    );
    expect(() => checkLimits(ir, Object.assign([], DEFAULT_LIMITS) as never)).toThrow(RangeError);
  });

  it('rejects non-enumerable unknown limit keys', () => {
    const ir = wide(65);
    const limits: Record<string, unknown> = { ...DEFAULT_LIMITS };
    Object.defineProperty(limits, 'maxNode', { value: 1, enumerable: false });
    expect(() => checkLimits(ir, limits as never)).toThrow(/unknown key "maxNode"/);
  });

  it('rejects symbol own limit keys', () => {
    const limits: Record<PropertyKey, unknown> = { ...DEFAULT_LIMITS };
    limits[Symbol('extra')] = 1;
    expect(() => checkLimits(wide(65), limits as never)).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('checks non-enumerable prop and slot names against limits', () => {
    const props: Record<string, JsonValue> = {};
    Object.defineProperty(props, 'big', {
      value: 'x'.repeat(DEFAULT_LIMITS.maxPropBytes + 1),
      enumerable: false,
    });
    const propIr = { id: 'root', type: 'Text', props, slots: {} } as IRNode;
    const propViolations = checkLimits(propIr, DEFAULT_LIMITS);
    expect(
      propViolations.some((v) => v.ruleId === 'limits.prop-size' && v.nodePath === '<root>.props.big'),
    ).toBe(true);

    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: Array.from({ length: 65 }, (_, i) => leaf(`h${i}`)),
      enumerable: false,
    });
    const slotIr = { id: 'root', type: 'Row', props: {}, slots } as IRNode;
    const slotViolations = checkLimits(slotIr, DEFAULT_LIMITS);
    expect(slotViolations.some((v) => v.ruleId === 'limits.children-count')).toBe(true);
  });

  it('fails closed on symbol prop and slot keys', () => {
    const props: Record<PropertyKey, JsonValue> = {};
    props[Symbol('extra')] = 'x'.repeat(DEFAULT_LIMITS.maxPropBytes + 1);
    const propViolations = checkLimits(
      { id: 'root', type: 'Text', props: props as unknown as Record<string, JsonValue>, slots: {} } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(
      propViolations.some(
        (v) =>
          v.ruleId === 'limits.prop-size' &&
          v.action === 'block' &&
          v.nodePath === '<root>.props.Symbol(extra)',
      ),
    ).toBe(true);

    const slots: Record<PropertyKey, IRNode[]> = { default: [leaf('child')] };
    slots[Symbol('extra')] = [leaf('hidden')];
    const slotViolations = checkLimits(
      { id: 'root', type: 'Row', props: {}, slots: slots as unknown as Record<string, IRNode[]> } as IRNode,
      DEFAULT_LIMITS,
    );
    expect(
      slotViolations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.Symbol(extra)',
      ),
    ).toBe(true);
  });
});

describe('checkLimits non-plain node guard', () => {
  it('rejects array-shaped and class-instance nodes', () => {
    const arrayNode = Object.assign([], { id: 'root', type: 'Text', props: {}, slots: {} });
    const arrayViolations = checkLimits(arrayNode as unknown as IRNode, DEFAULT_LIMITS);
    expect(arrayViolations).toHaveLength(1);
    expect(arrayViolations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
      nodePath: '<root>',
    });
    expect(arrayViolations[0]!.message).toContain('not a plain object');

    class NodeInstance {
      id = 'root';
      type = 'Text';
      props = {};
      slots = {};
    }
    const instanceViolations = checkLimits(new NodeInstance() as unknown as IRNode, DEFAULT_LIMITS);
    expect(instanceViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(
      true,
    );
  });
});

describe('checkLimits sparse prop array guard', () => {
  it('rejects a sparse prop array proxy without scanning indices', () => {
    const target = new Array(100_000);
    let descriptorCalls = 0;
    const fakeArray = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value: 'a', writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    const root: IRNode = { id: 'r', type: 'Row', props: { data: fakeArray } as never, slots: {} };
    const violations = checkLimits(root, DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ruleId: 'limits.prop-size', action: 'block' });
    expect(descriptorCalls).toBe(0);
  });

  it('rejects an oversized ownKeys object without reading any property descriptors', () => {
    const keys = Array.from({ length: 100_001 }, (_, i) => `k${i}`);
    let descriptorCalls = 0;
    const fakeObject = new Proxy({} as Record<string, unknown>, {
      ownKeys() {
        return keys;
      },
      getOwnPropertyDescriptor() {
        descriptorCalls += 1;
        return { value: 1, writable: true, enumerable: true, configurable: true };
      },
    });
    const root: IRNode = { id: 'r', type: 'Row', props: { data: fakeObject } as never, slots: {} };
    const violations = checkLimits(root, DEFAULT_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ruleId: 'limits.prop-size', action: 'block' });
    expect(descriptorCalls).toBe(0);
  });

  it('scans prop and slot array keys once so a stateful ownKeys proxy is not misclassified', () => {
    let totalOwnKeysCalls = 0;
    const factory = <T extends unknown[]>(target: T): T => {
      let calls = 0;
      return new Proxy(target, {
        ownKeys(t) {
          calls += 1;
          totalOwnKeysCalls += 1;
          if (calls > 1) throw new Error('stateful ownKeys trap');
          return Reflect.ownKeys(t);
        },
        getOwnPropertyDescriptor(t, key) {
          return Reflect.getOwnPropertyDescriptor(t, key);
        },
      });
    };
    const child = { id: 'child', type: 'Text', props: {}, slots: {} } as IRNode;
    const root = {
      id: 'root',
      type: 'Row',
      props: { data: factory(['a']) },
      slots: { default: factory([child]) },
    } as unknown as IRNode;
    expect(checkLimits(root, DEFAULT_LIMITS)).toEqual([]);
    expect(totalOwnKeysCalls).toBe(2);
  });

  it('rejects fractional and unsafe integer limits instead of truncating them (KAN-507)', () => {
    const ir = leaf('root');
    for (const bad of [0.5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const key of ['maxDepth', 'maxNodes', 'maxChildrenPerNode', 'maxPropBytes'] as const) {
        expect(() => checkLimits(ir, { ...DEFAULT_LIMITS, [key]: bad } as never)).toThrow(/safe integer/);
      }
    }
  });

  it('rejects non-plain limits records (KAN-532)', () => {
    const ir = leaf('root');
    const dateLimits = Object.assign(new Date(), { ...DEFAULT_LIMITS });
    class CustomLimits {
      maxDepth = DEFAULT_LIMITS.maxDepth;
      maxNodes = DEFAULT_LIMITS.maxNodes;
      maxChildrenPerNode = DEFAULT_LIMITS.maxChildrenPerNode;
      maxPropBytes = DEFAULT_LIMITS.maxPropBytes;
    }
    for (const limits of [dateLimits, new CustomLimits()]) {
      expect(() => checkLimits(ir, limits as never)).toThrow(/limits must be a plain object/);
    }
    const nullProto = Object.assign(Object.create(null), DEFAULT_LIMITS);
    expect(checkLimits(ir, nullProto as never)).toEqual([]);
  });
});

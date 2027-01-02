import type { IRNode, JsonValue } from '@genui/ir';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { aggregate, gate, type GateOptions } from '../src/gate';
import type { Budgets } from '../src/budget';
import { DEFAULT_LIMITS } from '../src/limits';
import type { Limits } from '../src/limits';
import type { TraceEntry } from '../src/types';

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

function treeArbitrary(maxDepth: number): fc.Arbitrary<IRNode> {
  const makeNode = (slotsArb: fc.Arbitrary<Record<string, IRNode[]>>): fc.Arbitrary<IRNode> =>
    fc.record({
      id: fc.nat({ max: 999999 }).map((n) => `n${n}`),
      type: fc.constantFrom('Text', 'Row', 'Button'),
      props: fc.constant({}),
      slots: slotsArb,
    });
  if (maxDepth <= 0) {
    return makeNode(fc.constant({}));
  }
  const childArb = treeArbitrary(maxDepth - 1);
  return makeNode(
    fc
      .array(childArb, { maxLength: 2 })
      .map((children): Record<string, IRNode[]> =>
        children.length === 0 ? {} : { default: children },
      ),
  );
}

function sampleTree(): IRNode {
  return {
    id: 'root',
    type: 'Column',
    props: { gap: 8 },
    slots: {
      default: [
        { id: 'n1', type: 'Text', props: { content: 'hello' }, slots: {} },
        {
          id: 'n2',
          type: 'Button',
          props: { label: '确定' },
          slots: { default: [leaf('n3')] },
        },
      ],
    },
  };
}

describe('gate', () => {
  it('passes a valid tree untouched', () => {
    const ir = sampleTree();
    const result = gate(ir);
    expect(result.verdict).toBe('pass');
    expect(result.trace).toEqual([]);
    expect(result.ir).toBe(ir);
  });

  it('blocks on limit violations', () => {
    const result = gate(chain(40));
    expect(result.verdict).toBe('block');
    expect(result.trace.length).toBeGreaterThan(0);
    expect(result.trace.every((entry) => entry.action === 'block')).toBe(true);
  });

  it('respects custom limits', () => {
    expect(gate(chain(5), { limits: { maxDepth: 3 } }).verdict).toBe('block');
    expect(gate(chain(5), { limits: { maxDepth: 8 } }).verdict).toBe('pass');
  });

  it('falls back to default limits/budgets when an override key is explicitly undefined', () => {
    const deep = gate(chain(40), { limits: { maxDepth: undefined } as unknown as Partial<Limits> });
    expect(deep.verdict).toBe('block');
    expect(deep.trace.some((entry) => entry.ruleId === 'limits.tree-depth')).toBe(true);

    const longText: IRNode = { id: 't', type: 'Text', props: { content: 'x'.repeat(15_000) }, slots: {} };
    const text = gate(longText, { budget: { maxTextLength: undefined } as unknown as Partial<Budgets> });
    expect(text.verdict).toBe('block');
    expect(text.trace.some((entry) => entry.ruleId === 'budget.text-length')).toBe(true);

    const longList: IRNode = { id: 'l', type: 'List', props: { items: Array.from({ length: 200 }, () => 'x') }, slots: {} };
    const list = gate(longList, { budget: { maxListLength: undefined } as unknown as Partial<Budgets> });
    expect(list.verdict).toBe('block');
    expect(list.trace.some((entry) => entry.ruleId === 'budget.list-length')).toBe(true);
  });

  it('keeps inline budget findings in the trace when limits already block (KAN-506)', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Text',
      props: { content: 'x'.repeat(20) },
      slots: { default: [leaf('child')] },
    };
    const result = gate(ir, { limits: { maxDepth: 1 }, budget: { maxTextLength: 5 } });
    expect(result.verdict).toBe('block');
    expect(result.trace.some((entry) => entry.ruleId === 'limits.tree-depth')).toBe(true);
    expect(result.trace.some((entry) => entry.ruleId === 'budget.text-length')).toBe(true);
  });

  it('rejects non-finite or negative limit/budget overrides fail-loud instead of disabling checks', () => {
    const ir = sampleTree();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, '10', null]) {
      expect(() => gate(ir, { limits: { maxDepth: bad } as unknown as Partial<Limits> })).toThrow(RangeError);
      expect(() => gate(ir, { limits: { maxNodes: bad } as unknown as Partial<Limits> })).toThrow(RangeError);
      expect(() => gate(ir, { budget: { maxTextLength: bad } as unknown as Partial<Budgets> })).toThrow(
        RangeError,
      );
      expect(() => gate(ir, { budget: { maxListLength: bad } as unknown as Partial<Budgets> })).toThrow(RangeError);
    }
    expect(gate(ir, { limits: { maxDepth: 0 } }).verdict).toBe('block');
    expect(gate(ir, { limits: { maxDepth: 32 }, budget: { maxTextLength: 100 } }).verdict).toBe('pass');
  });

  it('rejects unknown limit/budget override keys instead of silently ignoring the tightening', () => {
    const ir = chain(5);
    // A typo in a limit key (maxNode vs maxNodes) previously merged as a no-op:
    // the host believed it had tightened the gate while the default applied.
    expect(() =>
      gate(ir, { limits: { maxNode: 1 } as unknown as Partial<Limits> }),
    ).toThrow(/unknown key "maxNode"/);
    expect(() =>
      gate(ir, { budget: { maxTextLenght: 1 } as unknown as Partial<Budgets> }),
    ).toThrow(/unknown key "maxTextLenght"/);
    // Known keys (even explicitly undefined) keep merging as before.
    expect(gate(chain(5), { limits: { maxDepth: 8 } as Partial<Limits> }).verdict).toBe('pass');
    expect(
      gate(chain(40), { limits: { maxDepth: undefined } as unknown as Partial<Limits> }).verdict,
    ).toBe('block');
  });

  it('rejects unknown top-level gate option keys instead of dropping the stage they name', () => {
    const ir = chain(5);
    // `catalg` (or `policiy`) used to be ignored: the host believed the
    // whitelist/policy stage ran while gate() only ran limits (fail-open by typo).
    expect(() =>
      gate(ir, { catalg: {} } as unknown as GateOptions),
    ).toThrow(/options has unknown key "catalg"/);
    expect(() =>
      gate(ir, { policiy: () => ({ entries: [], fixRequests: [] }) } as unknown as GateOptions),
    ).toThrow(/options has unknown key "policiy"/);
    // Known keys keep their behavior.
    expect(gate(ir, { catalog: {} as never }).verdict).toBe('block');
  });

  it('rejects gate option keys listed in ownKeys whose descriptors vanish instead of dropping stages', () => {
    const ir = chain(5);
    for (const key of ['limits', 'budget', 'catalog', 'policy', 'fixers'] as const) {
      const vanishing = new Proxy(
        {},
        {
          ownKeys: () => [key],
          getOwnPropertyDescriptor: () => undefined,
        },
      );
      expect(() => gate(ir, vanishing as never), key).toThrow(
        new RegExp(`gate options\\.${key} must be an own data property`),
      );
    }
    expect(gate(ir, { catalog: {} as never }).verdict).toBe('block');
    expect(gate(sampleTree()).verdict).toBe('pass');
  });

  it('rejects nested limit/budget override keys listed in ownKeys whose descriptors vanish', () => {
    const ir = chain(5);
    const vanishingLimits = new Proxy(
      {},
      {
        ownKeys: () => ['maxDepth'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(() => gate(ir, { limits: vanishingLimits as never })).toThrow(
      /gate options\.limits\.maxDepth must be an own data property/,
    );
    const vanishingBudget = new Proxy(
      {},
      {
        ownKeys: () => ['maxTextLength'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(() => gate(ir, { budget: vanishingBudget as never })).toThrow(
      /gate options\.budget\.maxTextLength must be an own data property/,
    );
    expect(gate(ir, { limits: { maxDepth: 1 } }).verdict).toBe('block');
    expect(gate(ir, { limits: { maxDepth: undefined } as never }).verdict).toBe('pass');
  });

  it('rejects non-enumerable unknown gate option, limit, and budget keys', () => {
    const ir = chain(5);
    const hiddenOptions: Record<string, unknown> = {};
    Object.defineProperty(hiddenOptions, 'catalg', { value: {}, enumerable: false });
    expect(() => gate(ir, hiddenOptions as unknown as GateOptions)).toThrow(/options has unknown key "catalg"/);
    const hiddenLimits: Record<string, unknown> = {};
    Object.defineProperty(hiddenLimits, 'maxNode', { value: 1, enumerable: false });
    expect(() => gate(ir, { limits: hiddenLimits as unknown as Partial<Limits> })).toThrow(/limits has unknown key "maxNode"/);
    const hiddenBudget: Record<string, unknown> = {};
    Object.defineProperty(hiddenBudget, 'maxTextLenght', { value: 1, enumerable: false });
    expect(() => gate(ir, { budget: hiddenBudget as unknown as Partial<Budgets> })).toThrow(
      /budget has unknown key "maxTextLenght"/,
    );
  });

  it('rejects symbol own keys on gate options and limit/budget overrides', () => {
    const ir = chain(5);
    const symbolicOptions: Record<PropertyKey, unknown> = {};
    symbolicOptions[Symbol('extra')] = true;
    expect(() => gate(ir, symbolicOptions as unknown as GateOptions)).toThrow(
      /options has unknown key "Symbol\(extra\)"/,
    );
    const symbolicLimits: Record<PropertyKey, unknown> = { maxDepth: 8 };
    symbolicLimits[Symbol('extra')] = 1;
    expect(() => gate(ir, { limits: symbolicLimits as unknown as Partial<Limits> })).toThrow(
      /limits has unknown key "Symbol\(extra\)"/,
    );
    const symbolicBudget: Record<PropertyKey, unknown> = { maxTextLength: 10 };
    symbolicBudget[Symbol('extra')] = 1;
    expect(() => gate(ir, { budget: symbolicBudget as unknown as Partial<Budgets> })).toThrow(
      /budget has unknown key "Symbol\(extra\)"/,
    );
  });

  it('reads gate options and limit/budget overrides via own data descriptors without running getters', () => {
    let reads = 0;
    for (const key of ['limits', 'budget', 'catalog', 'policy', 'fixers'] as const) {
      const hostileOptions: Record<string, unknown> = {};
      Object.defineProperty(hostileOptions, key, {
        enumerable: true,
        get() {
          reads += 1;
          return undefined;
        },
      });
      expect(() => gate(sampleTree(), hostileOptions as GateOptions)).toThrow(RangeError);
    }
    const limitsOverrides: Record<string, unknown> = {};
    Object.defineProperty(limitsOverrides, 'maxDepth', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    expect(() =>
      gate(sampleTree(), { limits: limitsOverrides as unknown as Partial<Limits> }),
    ).toThrow(RangeError);
    const budgetOverrides: Record<string, unknown> = {};
    Object.defineProperty(budgetOverrides, 'maxTextLength', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    expect(() =>
      gate(sampleTree(), { budget: budgetOverrides as unknown as Partial<Budgets> }),
    ).toThrow(RangeError);
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => gate(sampleTree(), revoked as GateOptions)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(gate(sampleTree(), { limits: { maxDepth: 32 }, budget: { maxTextLength: 100 } }).verdict).toBe('pass');
  });

  it('validates policy and fixers option types before running stages', () => {
    for (const policy of [null, 123, 'policy', {}]) {
      expect(() => gate(sampleTree(), { policy: policy as never })).toThrow(RangeError);
    }
    for (const fixers of [null, 123, 'fixers', true]) {
      expect(() => gate(sampleTree(), { fixers: fixers as never })).toThrow(RangeError);
    }
    expect(
      gate(sampleTree(), {
        policy: () => ({ entries: [], fixRequests: [] }),
        fixers: {},
      }).verdict,
    ).toBe('pass');
  });

  it('rejects array options and non-plain limits, budget, and fixers records', () => {
    expect(() => gate(sampleTree(), [] as unknown as GateOptions)).toThrow(RangeError);
    expect(() => gate(sampleTree(), new Date() as unknown as GateOptions)).toThrow(RangeError);
    expect(() => gate(sampleTree(), { limits: [] as unknown as Partial<Limits> })).toThrow(RangeError);
    expect(() => gate(sampleTree(), { budget: new Date() as unknown as Partial<Budgets> })).toThrow(RangeError);
    expect(() => gate(sampleTree(), { fixers: [] as unknown as GateOptions['fixers'] })).toThrow(RangeError);
    expect(gate(sampleTree(), Object.create(null) as GateOptions).verdict).toBe('pass');
  });

  it('is deterministic for identical input', () => {
    const ir = sampleTree();
    const first = gate(ir);
    const second = gate(ir);
    expect(first.verdict).toBe(second.verdict);
    expect(first.trace).toEqual(second.trace);
  });
});

describe('aggregate', () => {
  it('returns pass for an empty trace', () => {
    expect(aggregate([])).toBe('pass');
  });

  it('keeps the strictest action', () => {
    const entries: TraceEntry[] = [
      { ruleId: 'a', severity: 'info', action: 'transform', nodePath: '', message: '' },
      { ruleId: 'b', severity: 'error', action: 'block', nodePath: '', message: '' },
      { ruleId: 'c', severity: 'info', action: 'pass', nodePath: '', message: '' },
    ];
    expect(aggregate(entries)).toBe('block');
    expect(aggregate([entries[0]!, entries[2]!])).toBe('transform');
    expect(aggregate([entries[2]!])).toBe('pass');
  });

  it('fails closed to block on accessor or revoked-proxy trace entries without running getters', () => {
    let reads = 0;
    const accessorEntry = { ruleId: 'a', severity: 'info', nodePath: '', message: '' } as TraceEntry;
    Object.defineProperty(accessorEntry, 'action', {
      enumerable: true,
      get() {
        reads += 1;
        return 'pass';
      },
    });
    expect(aggregate([accessorEntry])).toBe('block');

    const revokedTrace = Proxy.revocable([], {});
    revokedTrace.revoke();
    expect(aggregate(revokedTrace.proxy as unknown as TraceEntry[])).toBe('block');

    const revokedEntry = Proxy.revocable(
      { ruleId: 'b', severity: 'info', action: 'pass', nodePath: '', message: '' },
      {},
    );
    revokedEntry.revoke();
    expect(aggregate([revokedEntry.proxy as unknown as TraceEntry])).toBe('block');
    expect(reads).toBe(0);
  });

  it('rejects a sparse trace proxy without scanning index descriptors', () => {
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: { action: 'pass' } };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(aggregate(forged as unknown as TraceEntry[])).toBe('block');
    expect(reads).toBe(0);
  });
});

describe('gate hostile IR descriptors', () => {
  it('blocks hostile slots/children descriptors before traversal without running getters', () => {
    let reads = 0;

    const slotsGetter: Record<string, unknown> = { id: 'r', type: 'Text', props: {} };
    Object.defineProperty(slotsGetter, 'slots', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    const slotsResult = gate(slotsGetter as unknown as IRNode);
    expect(slotsResult.verdict).toBe('block');
    expect(slotsResult.trace.some((t) => t.ruleId === 'limits.unreadable-node' && t.action === 'block')).toBe(true);

    const children: unknown[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return leaf('child');
      },
    });
    const childGetter: IRNode = {
      id: 'r2',
      type: 'Text',
      props: {},
      slots: { default: children as IRNode[] },
    };
    const childResult = gate(childGetter);
    expect(childResult.verdict).toBe('block');
    expect(
      childResult.trace.some(
        (t) => t.ruleId === 'limits.unreadable-node' && t.nodePath === '<root>/slots.default[0]',
      ),
    ).toBe(true);

    const slotGroupGetter: Record<string, unknown> = { id: 'r3', type: 'Text', props: {}, slots: {} };
    Object.defineProperty(slotGroupGetter.slots as Record<string, unknown>, 'default', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    const slotGroupResult = gate(slotGroupGetter as unknown as IRNode);
    expect(slotGroupResult.verdict).toBe('block');
    expect(
      slotGroupResult.trace.some(
        (t) => t.ruleId === 'limits.unreadable-node' && t.nodePath === '<root>/slots.default',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedResult = gate(revoked as unknown as IRNode);
    expect(revokedResult.verdict).toBe('block');
    expect(revokedResult.trace.some((t) => t.ruleId === 'limits.unreadable-node')).toBe(true);
    expect(reads).toBe(0);
  });

  it('blocks array-shaped and non-plain node objects at the root and in slots', () => {
    const arrayRoot = Object.assign([], { id: 'root', type: 'Text', props: {}, slots: {} });
    const rootResult = gate(arrayRoot as unknown as IRNode);
    expect(rootResult.verdict).toBe('block');
    expect(rootResult.trace).toContainEqual(
      expect.objectContaining({ ruleId: 'limits.unreadable-node', action: 'block', nodePath: '<root>' }),
    );

    class NodeInstance {
      id = 'root';
      type = 'Text';
      props = {};
      slots = {};
    }
    expect(gate(new NodeInstance() as unknown as IRNode).verdict).toBe('block');

    const arrayChild = Object.assign([], { id: 'child', type: 'Text', props: {}, slots: {} });
    const nested = gate({
      id: 'root',
      type: 'Column',
      props: {},
      slots: { default: [arrayChild as unknown as IRNode] },
    } as IRNode);
    expect(nested.verdict).toBe('block');
    expect(nested.trace).toContainEqual(
      expect.objectContaining({
        ruleId: 'limits.unreadable-node',
        action: 'block',
        nodePath: '<root>/slots.default[0]',
      }),
    );
  });

  it('blocks slot children arrays carrying extra own properties at the cycle gate', () => {
    const named = [leaf('child')];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedResult = gate({ id: 'r', type: 'Column', props: {}, slots: { default: named } } as IRNode);
    expect(namedResult.verdict).toBe('block');
    expect(namedResult.trace).toHaveLength(1);
    expect(namedResult.trace[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
      nodePath: '<root>/slots.default',
    });
    expect(namedResult.trace[0]!.message).toContain('slot children carry extra properties');

    const symbolic = [leaf('child')] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    const symbolResult = gate({
      id: 'r2',
      type: 'Column',
      props: {},
      slots: { default: symbolic as unknown as IRNode[] },
    } as IRNode);
    expect(symbolResult.verdict).toBe('block');
    expect(symbolResult.trace).toHaveLength(1);
    expect(symbolResult.trace[0]!.message).toContain('slot children carry extra properties');
  });

  it('bounds gate traversal on shared DAGs by maxNodes', () => {
    let slotReads = 0;
    const countNode = (value: Record<string, unknown>): IRNode =>
      new Proxy(value, {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'slots') slotReads += 1;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }) as unknown as IRNode;

    let shared = countNode({ id: 'leaf', type: 'Text', props: {}, slots: {} });
    for (let depth = 0; depth < 16; depth++) {
      shared = countNode({
        id: `n${depth}`,
        type: 'Column',
        props: {},
        slots: { default: [shared, shared] },
      });
    }
    const rawRoot: Record<string, unknown> = {
      id: 'root',
      type: 'Column',
      props: {},
      slots: { default: [shared, shared] },
    };
    let policyCalled = false;

    const result = gate(countNode(rawRoot), {
      limits: { ...DEFAULT_LIMITS, maxNodes: 8 },
      policy: () => {
        policyCalled = true;
        return { entries: [], fixRequests: [] };
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.trace[0]).toMatchObject({
      ruleId: 'limits.node-count',
      severity: 'critical',
      action: 'block',
    });
    expect(slotReads).toBeLessThanOrEqual(9);
    expect(policyCalled).toBe(false);
  });

  it('enforces maxChildrenPerNode before enumerating child indexes', () => {
    let ownKeysReads = 0;
    const target = Array.from({ length: DEFAULT_LIMITS.maxChildrenPerNode + 1 }, (_, i) => leaf(`child-${i}`));
    const children = new Proxy(target, {
      ownKeys(array) {
        ownKeysReads += 1;
        return Reflect.ownKeys(array);
      },
    });
    const root: IRNode = { id: 'root', type: 'Row', props: {}, slots: { default: children } };

    const result = gate(root);

    expect(result.verdict).toBe('block');
    expect(result.trace[0]).toMatchObject({
      ruleId: 'limits.children-count',
      severity: 'critical',
      action: 'block',
    });
    expect(ownKeysReads).toBe(0);
  });
});

describe('gate property tests', () => {
  it('passes every generated tree within limits', () => {
    fc.assert(
      fc.property(treeArbitrary(3), (ir) => {
        const result = gate(ir);
        expect(result.verdict).toBe('pass');
        expect(result.trace).toEqual([]);
      }),
      { numRuns: 100 },
    );
  });

  it('never throws and stays deterministic for any generated tree', () => {
    fc.assert(
      fc.property(treeArbitrary(3), (ir) => {
        const first = gate(ir);
        const second = gate(ir);
        expect(first.verdict).toBe(second.verdict);
        expect(JSON.stringify(first.trace)).toBe(JSON.stringify(second.trace));
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it('treats JsonValue props consistently', () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ maxLength: 6 }), fc.integer({ min: -1000, max: 1000 })),
        (props) => {
          const ir: IRNode = {
            id: 'root',
            type: 'Text',
            props: props as Record<string, JsonValue>,
            slots: {},
          };
          const result = gate(ir);
          expect(result.verdict).toBe('pass');
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('gate option integer validation (KAN-507)', () => {
  it('rejects fractional and unsafe integer limits and budgets before evaluation', () => {
    const ir = leaf('root');
    const badValues = [0.5, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const bad of badValues) {
      expect(() => gate(ir, { limits: { ...DEFAULT_LIMITS, maxDepth: bad } as Limits })).toThrow(/safe integer/);
      expect(() => gate(ir, { budget: { maxListLength: bad, maxTextLength: 100 } as Budgets })).toThrow(/safe integer/);
    }
  });
});

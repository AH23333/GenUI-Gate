import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { DEFAULT_BUDGETS, checkBudget, createBudgetPropVisitor } from '../src/budget';
import { aggregate, gate, isValidVerdictCombo, projectVerdict } from '../src/gate';
import { DEFAULT_LIMITS, checkLimits } from '../src/limits';
import type { Severity, TraceEntry, VerdictAction } from '../src/types';

function node(id: string, props: JsonObject, slots: Record<string, IRNode[]> = {}): IRNode {
  return { id, type: 'Text', props, slots };
}

describe('DEFAULT_BUDGETS (ARCHITECTURE §5.3 budget defaults)', () => {
  // budget.test only references DEFAULT_BUDGETS.maxTextLength +/- k (self-reference),
  // so a silent drift of the documented absolute values would go uncaught.
  it('matches the documented absolute defaults (10 000 code points / 100 list)', () => {
    expect(DEFAULT_BUDGETS).toEqual({ maxTextLength: 10_000, maxListLength: 100 });
  });
});

describe('checkBudget', () => {
  it('passes small text and list props', () => {
    const ir = node('n1', { content: 'hello', tags: ['a', 'b'] });
    expect(checkBudget(ir, DEFAULT_BUDGETS)).toEqual([]);
  });

  it('flags text over the code-point budget at the exact path', () => {
    const ir = node('n1', { content: 'a'.repeat(DEFAULT_BUDGETS.maxTextLength + 1) });
    const violations = checkBudget(ir, DEFAULT_BUDGETS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'budget.text-length',
      severity: 'error',
      action: 'block',
      nodePath: '<root>.props.content',
    });
  });

  it('counts surrogate pairs as single code points for the text budget', () => {
    const ir = node('n1', { content: '😀'.repeat(DEFAULT_BUDGETS.maxTextLength + 1) });
    expect(checkBudget(ir, DEFAULT_BUDGETS)).toHaveLength(1);
    const exact = node('n1', { content: '😀'.repeat(DEFAULT_BUDGETS.maxTextLength) });
    expect(checkBudget(exact, DEFAULT_BUDGETS)).toEqual([]);
  });

  it('flags lists over the item budget', () => {
    const ir = node('n1', { tags: Array.from({ length: DEFAULT_BUDGETS.maxListLength + 1 }, (_, i) => `t${i}`) });
    const violations = checkBudget(ir, DEFAULT_BUDGETS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ruleId: 'budget.list-length', nodePath: '<root>.props.tags' });
  });

  it('scans text and lists nested inside object props', () => {
    const ir = node('n1', {
      config: { greeting: 'b'.repeat(DEFAULT_BUDGETS.maxTextLength + 1), items: new Array(DEFAULT_BUDGETS.maxListLength + 2).fill('x') },
    });
    const violations = checkBudget(ir, DEFAULT_BUDGETS);
    expect(violations).toHaveLength(2);
    expect(violations[0]).toMatchObject({ ruleId: 'budget.text-length', nodePath: '<root>.props.config.greeting' });
    expect(violations[1]).toMatchObject({ ruleId: 'budget.list-length', nodePath: '<root>.props.config.items' });
  });

  it('walks slots and flags deep nodes', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Column',
      props: {},
      slots: { default: [node('deep', { content: 'c'.repeat(DEFAULT_BUDGETS.maxTextLength * 2) })] },
    };
    expect(checkBudget(ir, DEFAULT_BUDGETS)[0]).toMatchObject({
      nodePath: '<root>/slots.default[0].props.content',
    });
  });

  it('honors custom budgets', () => {
    const ir = node('n1', { content: 'hello world' });
    expect(checkBudget(ir, { maxTextLength: 5, maxListLength: 100 })).toHaveLength(1);
    expect(checkBudget(ir, { maxTextLength: 11, maxListLength: 100 })).toEqual([]);
  });

  it('fails closed when a prop exceeds the property scan budget', () => {
    const config: JsonObject = {};
    for (let i = 0; i < 100_000; i += 1) config[`k${i}`] = 'ok';
    config['k99999'] = 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1);
    const violations = checkBudget(node('n1', { config }), DEFAULT_BUDGETS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'budget.scan-budget',
      severity: 'critical',
      action: 'block',
      nodePath: '<root>.props.config',
    });
  });

  it('does not flag a prop that exactly fits the scan budget', () => {
    const config: JsonObject = {};
    for (let i = 0; i < 99_999; i += 1) config[`k${i}`] = 'ok';
    expect(checkBudget(node('n1', { config }), DEFAULT_BUDGETS)).toEqual([]);
  });

  it('fails closed on oversized or accessor prop arrays without iterating or running getters', () => {
    let reads = 0;
    const huge = [] as JsonValue[];
    huge.length = 100_001;
    Object.defineProperty(huge, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return 'x';
      },
    });
    const ir = node('n1', { huge });
    const budgetViolations = checkBudget(ir, DEFAULT_BUDGETS);
    expect(budgetViolations.some((v) => v.ruleId === 'budget.scan-budget')).toBe(true);
    const limitViolations = checkLimits(ir, DEFAULT_LIMITS);
    expect(limitViolations.some((v) => v.ruleId === 'limits.prop-size')).toBe(true);
    expect(reads).toBe(0);
  });

  it('rejects invalid or accessor budget values before traversing nodes', () => {
    const ir = node('n1', { content: 'x'.repeat(200), tags: Array.from({ length: 200 }, () => 'tag') });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, '10', undefined]) {
      expect(() => checkBudget(ir, { ...DEFAULT_BUDGETS, maxTextLength: bad } as never)).toThrow(RangeError);
      expect(() => checkBudget(ir, { ...DEFAULT_BUDGETS, maxListLength: bad } as never)).toThrow(RangeError);
    }
    expect(() => checkBudget(ir, null as never)).toThrow(RangeError);
    expect(() => checkBudget(ir, { maxTextLength: 10 } as never)).toThrow(RangeError);

    let reads = 0;
    const hostile: Record<string, unknown> = { ...DEFAULT_BUDGETS };
    Object.defineProperty(hostile, 'maxTextLength', {
      enumerable: true,
      get() {
        reads += 1;
        return 5;
      },
    });
    expect(() => checkBudget(ir, hostile as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('checks non-enumerable prop and slot names against budgets', () => {
    const props: Record<string, unknown> = {};
    Object.defineProperty(props, 'hiddenText', {
      value: 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1),
      enumerable: false,
    });
    const propViolations = checkBudget(node('n1', props as never), DEFAULT_BUDGETS);
    expect(
      propViolations.some(
        (v) => v.ruleId === 'budget.text-length' && v.nodePath === '<root>.props.hiddenText',
      ),
    ).toBe(true);

    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: [node('deep', { content: 'c'.repeat(DEFAULT_BUDGETS.maxTextLength * 2) })],
      enumerable: false,
    });
    const slotIr = { id: 'root', type: 'Row', props: {}, slots } as IRNode;
    const slotViolations = checkBudget(slotIr, DEFAULT_BUDGETS);
    expect(
      slotViolations.some(
        (v) =>
          v.ruleId === 'budget.text-length' &&
          v.nodePath === '<root>/slots.hidden[0].props.content',
      ),
    ).toBe(true);
  });

  it('rejects unknown keys and array budgets instead of silently ignoring typos', () => {
    const ir = node('n1', { text: 'ok' });
    expect(() => checkBudget(ir, { ...DEFAULT_BUDGETS, maxTextLenght: 1 } as never)).toThrow(
      /unknown key "maxTextLenght"/,
    );
    expect(() => checkBudget(ir, Object.assign([], DEFAULT_BUDGETS) as never)).toThrow(RangeError);
  });

  it('rejects non-enumerable unknown budget keys', () => {
    const ir = node('n1', { text: 'ok' });
    const budgets: Record<string, unknown> = { ...DEFAULT_BUDGETS };
    Object.defineProperty(budgets, 'maxTextLenght', { value: 1, enumerable: false });
    expect(() => checkBudget(ir, budgets as never)).toThrow(/unknown key "maxTextLenght"/);
  });

  it('rejects symbol own budget keys', () => {
    const ir = node('n1', { text: 'ok' });
    const budgets: Record<PropertyKey, unknown> = { ...DEFAULT_BUDGETS };
    budgets[Symbol('extra')] = 1;
    expect(() => checkBudget(ir, budgets as never)).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('scans non-enumerable keys inside nested object props', () => {
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, 'hidden', {
      value: 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1),
      enumerable: false,
    });
    const ir = node('n1', { config: nested as never });
    const violations = checkBudget(ir, DEFAULT_BUDGETS);
    expect(
      violations.some(
        (v) => v.ruleId === 'budget.text-length' && v.nodePath === '<root>.props.config.hidden',
      ),
    ).toBe(true);
  });
it('fails closed on arrays carrying extra own properties inside props', () => {
    const list: unknown[] = ['a'];
    Object.defineProperty(list, 'hidden', {
      value: 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1),
      enumerable: false,
    });
    const named = node('n1', { config: { list } as never });
    expect(
      checkBudget(named, DEFAULT_BUDGETS).some(
        (v) =>
          v.ruleId === 'budget.scan-budget' &&
          v.action === 'block' &&
          v.nodePath === '<root>.props.config',
      ),
    ).toBe(true);

    const symbolic: unknown[] = ['a'];
    (symbolic as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
    const symbol = node('n2', { config: { list: symbolic } as never });
    expect(
      checkBudget(symbol, DEFAULT_BUDGETS).some(
        (v) => v.ruleId === 'budget.scan-budget' && v.action === 'block',
      ),
    ).toBe(true);
    expect(checkBudget(node('n3', { config: { list: ['a'] } as never }), DEFAULT_BUDGETS)).toEqual([]);
  });

  it('fails closed on objects carrying symbol own properties inside props', () => {
    const hidden: Record<PropertyKey, unknown> = {};
    hidden[Symbol('hidden')] = 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1);
    expect(
      checkBudget(node('s1', { config: hidden as never }), DEFAULT_BUDGETS).some(
        (v) =>
          v.ruleId === 'budget.scan-budget' &&
          v.action === 'block' &&
          v.nodePath === '<root>.props.config',
      ),
    ).toBe(true);

    const small: Record<PropertyKey, unknown> = {};
    small[Symbol('meta')] = 'ok';
    expect(
      checkBudget(node('s2', { config: small as never }), DEFAULT_BUDGETS).some(
        (v) => v.ruleId === 'budget.scan-budget' && v.action === 'block',
      ),
    ).toBe(true);
    expect(checkBudget(node('s3', { config: { list: ['a'] } as never }), DEFAULT_BUDGETS)).toEqual([]);
  });
});

describe('aggregate (verdict projection, all four actions)', () => {
  function entry(action: VerdictAction, severity: Severity): TraceEntry {
    return { ruleId: `test.${action}`, severity, action, nodePath: '<root>', message: 'synthetic' };
  }

  it('returns pass for empty trace', () => {
    expect(aggregate([])).toBe('pass');
  });

  it('ranks requireApproval above transform', () => {
    expect(aggregate([entry('transform', 'warn'), entry('requireApproval', 'warn')])).toBe('requireApproval');
    expect(aggregate([entry('requireApproval', 'error'), entry('transform', 'error')])).toBe('requireApproval');
  });

  it('ranks block above requireApproval', () => {
    expect(aggregate([entry('requireApproval', 'warn'), entry('block', 'critical')])).toBe('block');
  });

  it('keeps the strictest action regardless of trace order', () => {
    const orders: VerdictAction[][] = [
      ['pass', 'transform', 'requireApproval', 'block'],
      ['block', 'requireApproval', 'transform', 'pass'],
      ['transform', 'block', 'pass', 'requireApproval'],
    ];
    for (const order of orders) {
      const trace = order.map((action) => entry(action, action === 'block' ? 'critical' : 'warn'));
      expect(aggregate(trace)).toBe('block');
    }
  });

  it('transform beats pass even with many pass entries', () => {
    const trace = Array.from({ length: 50 }, () => entry('pass', 'info'));
    trace.push(entry('transform', 'warn'));
    expect(aggregate(trace)).toBe('transform');
  });

  it('fails closed to block on unknown or prototype-chain action names', () => {
    expect(aggregate([entry('pass', 'info'), { ...entry('pass', 'info'), action: 'toString' as VerdictAction }])).toBe('block');
    expect(aggregate([entry('pass', 'info'), { ...entry('pass', 'info'), action: 'bogus' as VerdictAction }])).toBe('block');
    expect(aggregate([entry('pass', 'info'), { ...entry('pass', 'info'), action: 42 as unknown as VerdictAction }])).toBe('block');
  });
});

describe('isValidVerdictCombo (severity x action legality matrix, v2 §6.2)', () => {
  it('accepts every legal combination', () => {
    const legal: [Severity, VerdictAction][] = [
      ['info', 'pass'],
      ['warn', 'pass'],
      ['warn', 'transform'],
      ['warn', 'requireApproval'],
      ['error', 'transform'],
      ['error', 'requireApproval'],
      ['error', 'block'],
      ['critical', 'block'],
    ];
    for (const [severity, action] of legal) {
      expect(isValidVerdictCombo(severity, action)).toBe(true);
    }
  });

  it('rejects every illegal combination', () => {
    const illegal: [Severity, VerdictAction][] = [
      ['info', 'transform'],
      ['info', 'requireApproval'],
      ['info', 'block'],
      ['warn', 'block'],
      ['error', 'pass'],
      ['critical', 'pass'],
      ['critical', 'transform'],
      ['critical', 'requireApproval'],
    ];
    for (const [severity, action] of illegal) {
      expect(isValidVerdictCombo(severity, action)).toBe(false);
    }
  });

  it('returns false for unknown or prototype-chain severities without throwing', () => {
    for (const severity of ['toString', 'constructor', '__proto__', 'bogus']) {
      expect(isValidVerdictCombo(severity as Severity, 'pass')).toBe(false);
      expect(isValidVerdictCombo(severity as Severity, 'block')).toBe(false);
    }
  });
});

describe('projectVerdict (idempotency projection, v2 §15.0)', () => {
  it('maps transform to pass and keeps the rest fixed', () => {
    expect(projectVerdict('pass')).toBe('pass');
    expect(projectVerdict('transform')).toBe('pass');
    expect(projectVerdict('requireApproval')).toBe('requireApproval');
    expect(projectVerdict('block')).toBe('block');
  });
});

describe('gate pipeline with budget stage', () => {
  it('runs budget after whitelist in fixed stage order', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Spinner',
      props: { content: 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1) },
      slots: {},
    };
    const result = gate(ir, {
      catalog: { Spinner: { propsSchema: { type: 'object' } } },
    });
    expect(result.verdict).toBe('block');
    expect(result.trace.map((entry) => entry.ruleId)).toEqual([
      'budget.text-length',
    ]);
  });

  it('budget violations block through the default pipeline (no catalog)', () => {
    const ir = node('n1', { tags: new Array(DEFAULT_BUDGETS.maxListLength + 1).fill('x') });
    const result = gate(ir);
    expect(result.verdict).toBe('block');
    expect(result.trace[0]!.ruleId).toBe('budget.list-length');
  });

  it('reuses the limits walk for budget checks and preserves slot traversal order', () => {
    const tooLong = 'x'.repeat(DEFAULT_BUDGETS.maxTextLength + 1);
    const ir = node('root', {}, {
      first: [node('a', { content: tooLong })],
      second: [node('b', { content: tooLong })],
    });

    const expected = checkBudget(ir, DEFAULT_BUDGETS);
    const result = gate(ir);

    expect(result.trace).toEqual(expected);
    expect(result.trace.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.first[0].props.content',
      '<root>/slots.second[0].props.content',
    ]);
  });

  it('terminates on cyclic slots and fails closed instead of hanging', () => {
    const a = node('a', {});
    const b = node('b', {}, { default: [a] });
    a.slots = { default: [b] };
    const violations = checkBudget(a, DEFAULT_BUDGETS);
    expect(violations.some((v) => v.ruleId === 'budget.tree-cycle' && v.action === 'block')).toBe(true);
    const result = gate(a);
    expect(result.verdict).toBe('block');
    expect(result.trace.some((e) => e.ruleId === 'limits.tree-cycle')).toBe(true);
  });

  it('gate rejects cyclic IR before catalog/policy traversals can loop forever', () => {
    const a = node('a', {});
    const b = node('b', {}, { default: [a] });
    a.slots = { default: [b] };
    let policyCalls = 0;
    const result = gate(a, {
      catalog: { Text: { propsSchema: { type: 'object' } } },
      policy: () => {
        policyCalls += 1;
        return { entries: [], fixRequests: [] };
      },
    });
    expect(result.verdict).toBe('block');
    expect(policyCalls).toBe(0);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]).toMatchObject({ ruleId: 'limits.tree-cycle', action: 'block' });
  });

  it('gate rejects cyclic hidden non-enumerable slots before policy traversal', () => {
    const a = node('a', {});
    const hiddenSlots: Record<string, IRNode[]> = {};
    Object.defineProperty(hiddenSlots, 'hidden', {
      value: [a],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    a.slots = hiddenSlots;
    let policyCalls = 0;
    const result = gate(a, {
      catalog: { Text: { propsSchema: { type: 'object' } } },
      policy: () => {
        policyCalls += 1;
        return { entries: [], fixRequests: [] };
      },
    });
    expect(result.verdict).toBe('block');
    expect(policyCalls).toBe(0);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]).toMatchObject({ ruleId: 'limits.tree-cycle', action: 'block' });
  });

  it('budgets are configurable through gate options', () => {
    const ir = node('n1', { content: 'hello' });
    expect(gate(ir, { budget: { maxTextLength: 3 } }).verdict).toBe('block');
    expect(gate(ir, { budget: { maxTextLength: 5 } }).verdict).toBe('pass');
  });

  it('fails closed on slot children arrays carrying extra own properties', () => {
    const named = [node('c', {})] as IRNode[];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedViolations = checkBudget(node('n1', {}, { default: named }), DEFAULT_BUDGETS);
    expect(
      namedViolations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.default' &&
          /extra/.test(v.message),
      ),
    ).toBe(true);

    const symbolic = [node('c', {})] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    const symbolViolations = checkBudget(
      node('n2', {}, { default: symbolic as unknown as IRNode[] }),
      DEFAULT_BUDGETS,
    );
    expect(
      symbolViolations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.default' &&
          /extra/.test(v.message),
      ),
    ).toBe(true);
    expect(checkBudget(node('n3', {}, { default: [node('c', {})] }), DEFAULT_BUDGETS)).toEqual([]);
  });

  it('fails closed on hostile node, prop, and slot descriptors without running getters', () => {
    let reads = 0;
    const propFieldGetter: JsonObject = {};
    Object.defineProperty(propFieldGetter, 'content', {
      enumerable: true,
      get() {
        reads += 1;
        return 'x';
      },
    });
    const propViolations = checkBudget(node('n1', propFieldGetter), DEFAULT_BUDGETS);
    expect(propViolations.some((v) => v.action === 'block' && v.nodePath === '<root>.props.content')).toBe(true);

    const propsGetter: Record<string, unknown> = { id: 'n2', type: 'Text', slots: {} };
    Object.defineProperty(propsGetter, 'props', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    const propsViolations = checkBudget(propsGetter as unknown as IRNode, DEFAULT_BUDGETS);
    expect(
      propsViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block'),
    ).toBe(true);

    const gateResult = gate(propsGetter as unknown as IRNode);
    expect(gateResult.verdict).toBe('block');
    expect(gateResult.trace.some((t) => t.ruleId === 'limits.unreadable-node' && t.action === 'block')).toBe(true);

    const children: unknown[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return node('c', {});
      },
    });
    const slotIr: IRNode = {
      id: 'n3',
      type: 'Text',
      props: {},
      slots: { default: children as IRNode[] },
    };
    const slotViolations = checkBudget(slotIr, DEFAULT_BUDGETS);
    expect(
      slotViolations.some(
        (v) => v.ruleId === 'limits.unreadable-node' && v.nodePath === '<root>/slots.default[0]',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedViolations = checkBudget(revoked as unknown as IRNode, DEFAULT_BUDGETS);
    expect(
      revokedViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block'),
    ).toBe(true);
    expect(reads).toBe(0);
  });

  it('fails closed on non-plain props and slots records', () => {
    const dateProps = node('n1', {});
    dateProps.props = new Date() as unknown as JsonObject;
    expect(
      checkBudget(dateProps, DEFAULT_BUDGETS).some(
        (v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block' && v.nodePath === '<root>',
      ),
    ).toBe(true);

    const mapSlots = node('n2', {});
    mapSlots.slots = new Map() as unknown as Record<string, IRNode[]>;
    expect(
      checkBudget(mapSlots, DEFAULT_BUDGETS).some(
        (v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block' && v.nodePath === '<root>',
      ),
    ).toBe(true);

    const customProps = Object.create({ inherited: 'x' }) as JsonObject;
    const customNode = node('n3', {});
    customNode.props = customProps;
    expect(
      checkBudget(customNode, DEFAULT_BUDGETS).some(
        (v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block' && v.nodePath === '<root>',
      ),
    ).toBe(true);

    const nullProtoProps = Object.create(null) as JsonObject;
    nullProtoProps.content = 'ok';
    expect(checkBudget(node('n4', nullProtoProps), DEFAULT_BUDGETS)).toEqual([]);
  });

  it('fails closed on non-plain nested prop containers', () => {
    const date = node('n1', { config: new Date() as never });
    const map = node('n2', { config: new Map([['k', 'v']]) as never });
    const custom = Object.create({ inherited: true }) as Record<string, unknown>;
    custom.value = 'x';
    const customNode = node('n3', { config: custom as never });

    for (const ir of [date, map, customNode]) {
      expect(checkBudget(ir, DEFAULT_BUDGETS)).toEqual(
        expect.arrayContaining([expect.objectContaining({ ruleId: 'budget.scan-budget', action: 'block' })]),
      );
    }
  });

  it('fails closed on non-JSON scalar prop leaves', () => {
    const badLeaves: unknown[] = [
      undefined,
      () => 'callback',
      Symbol('x'),
      1n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const bad of badLeaves) {
      expect(
        checkBudget(node('n1', { bad: bad as never }), DEFAULT_BUDGETS),
        String(typeof bad),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ruleId: 'budget.scan-budget',
            action: 'block',
            nodePath: '<root>.props.bad',
          }),
        ]),
      );
      expect(
        checkBudget(node('n2', { nested: { list: [bad as never] } }), DEFAULT_BUDGETS),
        `nested ${String(typeof bad)}`,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ruleId: 'budget.scan-budget',
            action: 'block',
            nodePath: '<root>.props.nested',
          }),
        ]),
      );
    }
    expect(checkBudget(node('ok', { a: null, b: true, c: 1, d: 'ok' }), DEFAULT_BUDGETS)).toEqual([]);
  });

  it('fails closed on symbol prop and slot keys', () => {
    const props: Record<PropertyKey, unknown> = {};
    props[Symbol('extra')] = 'x';
    const propViolations = checkBudget(
      node('n1', props as unknown as JsonObject),
      DEFAULT_BUDGETS,
    );
    expect(
      propViolations.some(
        (v) =>
          v.ruleId === 'budget.scan-budget' &&
          v.action === 'block' &&
          v.nodePath === '<root>.props.Symbol(extra)',
      ),
    ).toBe(true);

    const slots: Record<PropertyKey, IRNode[]> = { default: [node('child', {})] };
    slots[Symbol('extra')] = [node('hidden', {})];
    const slotViolations = checkBudget(
      node('n2', {}, slots as unknown as Record<string, IRNode[]>),
      DEFAULT_BUDGETS,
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

describe('checkBudget non-plain node guard', () => {
  it('rejects array-shaped root nodes instead of traversing their named fields', () => {
    const arrayNode = Object.assign([], { id: 'root', type: 'Text', props: {}, slots: {} });
    const violations = checkBudget(arrayNode as unknown as IRNode, DEFAULT_BUDGETS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
      nodePath: '<root>',
    });
    expect(violations[0]!.message).toContain('plain object');
  });
});

describe('checkBudget sparse slot children guard', () => {
  it('rejects sparse slot children without materializing per-index violations', () => {
    const slots: Record<string, IRNode[]> = { default: new Array(100_000) };
    const rootNode = node('root', {}, slots);
    const violations = checkBudget(rootNode, DEFAULT_BUDGETS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
      nodePath: '<root>/slots.default',
    });
    expect(violations[0]!.message).toMatch(/sparse/);
  });

  it('scans slot child and prop array keys once so a stateful ownKeys proxy is not misclassified', () => {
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
    const child = node('child', {});
    const slots = { default: factory([child]) };
    const violations = checkBudget(node('root', { tags: factory(['a']) }, slots), DEFAULT_BUDGETS);
    expect(violations).toEqual([]);
    expect(totalOwnKeysCalls).toBe(2);
  });

  it('rejects fractional and unsafe integer budgets in checkBudget and the gate visitor (KAN-507)', () => {
    const ir = node('root', {});
    for (const bad of [0.5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const key of ['maxTextLength', 'maxListLength'] as const) {
        const budgets = { ...DEFAULT_BUDGETS, [key]: bad } as never;
        expect(() => checkBudget(ir, budgets)).toThrow(/safe integer/);
        expect(() => createBudgetPropVisitor(budgets, [])).toThrow(/safe integer/);
      }
    }
  });

  it('rejects non-plain budget records (KAN-532)', () => {
    const ir = node('root', {});
    const dateBudgets = Object.assign(new Date(), { ...DEFAULT_BUDGETS });
    class CustomBudgets {
      maxTextLength = DEFAULT_BUDGETS.maxTextLength;
      maxListLength = DEFAULT_BUDGETS.maxListLength;
    }
    for (const budgets of [dateBudgets, new CustomBudgets()]) {
      expect(() => checkBudget(ir, budgets as never)).toThrow(/budgets must be a plain object/);
      expect(() => createBudgetPropVisitor(budgets as never, [])).toThrow(/budgets must be a plain object/);
    }
    const nullProto = Object.assign(Object.create(null), DEFAULT_BUDGETS);
    expect(checkBudget(ir, nullProto as never)).toEqual([]);
  });
});

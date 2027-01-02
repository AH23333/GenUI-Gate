import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { beforeEach, describe, expect, it } from 'vitest';
import { compilePolicy, computeTreeContext, evaluatePolicy } from '../src/index';
import type { PolicyDocument } from '../src/index';

function makeNode(id: string, type: string, props: JsonObject, slots: Record<string, IRNode[]>): IRNode {
  return { id, type, props, slots };
}

let root: IRNode;

beforeEach(() => {
  root = makeNode('r', 'Column', { title: 'menu' }, {
    content: [
      makeNode('t1', 'Text', { text: 'hello' }, {}),
      makeNode('b1', 'Button', {}, {
        icon: [makeNode('i1', 'Icon', { name: 'star' }, {})],
      }),
      makeNode('b2', 'Button', { label: 'ok' }, {}),
    ],
  });
});

describe('evaluatePolicy', () => {
  it('matches rules by component type via buckets', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'button-no-label', match: { component: 'Button', props: { absent: ['label'] } }, severity: 'warn', action: 'requireApproval', message: 'unlabeled button' }],
    };
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toEqual([
      {
        ruleId: 'button-no-label',
        severity: 'warn',
        action: 'requireApproval',
        nodePath: '<root>/slots.content[1]',
        message: 'unlabeled button',
      },
    ]);
    expect(result.fixRequests).toEqual([]);
  });

  it('matches global rules (no component) against every node', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'any-node', severity: 'info', action: 'pass', message: 'saw a node' }],
    };
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(5);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>',
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
      '<root>/slots.content[1]/slots.icon[0]',
      '<root>/slots.content[2]',
    ]);
  });

  it('traverses non-enumerable slot names', () => {
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: [makeNode('h', 'Button', {}, {})],
      enumerable: false,
    });
    const ir = makeNode('r', 'Column', {}, slots);
    const doc: PolicyDocument = {
      baseline: [
        {
          id: 'button',
          match: { component: 'Button' },
          severity: 'warn',
          action: 'requireApproval',
          message: 'button',
        },
      ],
    };
    const result = evaluatePolicy(compilePolicy(doc), ir);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      ruleId: 'button',
      nodePath: '<root>/slots.hidden[0]',
    });
  });

  it('honors present/absent prop conditions', () => {
    const doc: PolicyDocument = {
      baseline: [
        { id: 'has-label', match: { component: 'Button', props: { present: ['label'] } }, severity: 'info', action: 'pass', message: 'labeled' },
        { id: 'no-text', match: { component: 'Text', props: { absent: ['text'] } }, severity: 'warn', action: 'requireApproval', message: 'text without content' },
      ],
    };
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.ruleId).toBe('has-label');
    expect(result.entries[0]!.nodePath).toBe('<root>/slots.content[2]');
  });

  it('skips off rules entirely', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'off-rule', mode: 'off', severity: 'critical', action: 'block', message: 'never fires' }],
    };
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toEqual([]);
    expect(result.fixRequests).toEqual([]);
  });

  it('records shadow rules as pass entries with shadowAction and no fix requests', () => {
    const doc: PolicyDocument = {
      baseline: [
        { id: 'shadow-transform', mode: 'shadow', match: { component: 'Button', props: { absent: ['label'] } }, severity: 'warn', action: 'transform', fixer: 'labelFromContent', message: 'would fix' },
      ],
    };
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toEqual([
      {
        ruleId: 'shadow-transform',
        severity: 'warn',
        action: 'pass',
        shadowAction: 'transform',
        nodePath: '<root>/slots.content[1]',
        message: '[shadow] would fix',
      },
    ]);
    expect(result.fixRequests).toEqual([]);
  });

  it('emits entry plus fix request for enforce transform rules', () => {
    const doc: PolicyDocument = {
      baseline: [
        { id: 'fix-it', match: { component: 'Button', props: { absent: ['label'] } }, severity: 'warn', action: 'transform', fixer: 'labelFromContent', message: 'auto-fix label' },
      ],
    };
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.action).toBe('transform');
    expect(result.fixRequests).toEqual([
      {
        ruleId: 'fix-it',
        severity: 'warn',
        nodePath: '<root>/slots.content[1]',
        fixer: 'labelFromContent',
        message: 'auto-fix label',
      },
    ]);
  });

  it('passes node and path to host-registered checks', () => {
    const seen: Array<[string, string]> = [];
    const doc: PolicyDocument = {
      baseline: [{ id: 'probe', check: 'probeCheck', match: { component: 'Text' }, severity: 'info', action: 'pass', message: 'probe' }],
    };
    const compiled = compilePolicy(doc, {
      checks: {
        probeCheck: (node, path): boolean => {
          seen.push([node.id, path]);
          return false;
        },
      },
    });
    const result = evaluatePolicy(compiled, root);
    expect(result.entries).toEqual([]);
    expect(seen).toEqual([['t1', '<root>/slots.content[0]']]);
  });

  it('rejects hostile node/slot descriptors with RangeError without invoking getters', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'all', severity: 'info', action: 'pass', message: 'seen' }],
    };
    const compiled = compilePolicy(doc);
    let reads = 0;

    const nodeGetter = makeNode('r', 'Column', {}, {});
    Object.defineProperty(nodeGetter, 'slots', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    expect(() => evaluatePolicy(compiled, nodeGetter)).toThrow(RangeError);
    expect(() => computeTreeContext(nodeGetter)).toThrow(RangeError);
    expect(reads).toBe(0);

    const slotGetter: Record<string, IRNode[]> = {};
    Object.defineProperty(slotGetter, 'default', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    const rootWithSlotGetter = makeNode('r', 'Column', {}, slotGetter);
    expect(() => evaluatePolicy(compiled, rootWithSlotGetter)).toThrow(RangeError);
    expect(reads).toBe(0);

    const children: IRNode[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return makeNode('c', 'Text', {}, {});
      },
    });
    children.length = 1;
    const rootWithArrayGetter = makeNode('r', 'Column', {}, { default: children });
    expect(() => evaluatePolicy(compiled, rootWithArrayGetter)).toThrow(RangeError);
    expect(() => computeTreeContext(rootWithArrayGetter)).toThrow(RangeError);
    expect(reads).toBe(0);

    const revoked = Proxy.revocable(makeNode('r', 'Text', {}, {}), {});
    revoked.revoke();
    expect(() => evaluatePolicy(compiled, revoked.proxy)).toThrow(RangeError);
    expect(() => computeTreeContext(revoked.proxy)).toThrow(RangeError);
  });

  it('rejects slot children arrays carrying extra own properties', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'all', severity: 'info', action: 'pass', message: 'seen' }],
    };
    const compiled = compilePolicy(doc);

    const named = [makeNode('c', 'Text', {}, {})];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedRoot = makeNode('r', 'Column', {}, { default: named });
    expect(() => evaluatePolicy(compiled, namedRoot)).toThrow(RangeError);
    expect(() => computeTreeContext(namedRoot)).toThrow(RangeError);

    const symbolic = [makeNode('c', 'Text', {}, {})] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    const symbolRoot = makeNode('r', 'Column', {}, { default: symbolic as unknown as IRNode[] });
    expect(() => evaluatePolicy(compiled, symbolRoot)).toThrow(RangeError);
    expect(() => computeTreeContext(symbolRoot)).toThrow(RangeError);
    expect(evaluatePolicy(compiled, makeNode('ok', 'Text', {}, {})).entries).toHaveLength(1);
  });

  it('rejects array-shaped and class-instance nodes at the root and in slots', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'all', severity: 'info', action: 'pass', message: 'seen' }],
    };
    const compiled = compilePolicy(doc);

    const arrayRoot = Object.assign([], { id: 'r', type: 'Text', props: { text: 'hi' }, slots: {} });
    expect(() => evaluatePolicy(compiled, arrayRoot as unknown as IRNode)).toThrow(RangeError);
    expect(() => computeTreeContext(arrayRoot as unknown as IRNode)).toThrow(RangeError);

    class NodeInstance {
      id = 'r';
      type = 'Text';
      props = {};
      slots = {};
    }
    expect(() => evaluatePolicy(compiled, new NodeInstance() as unknown as IRNode)).toThrow(RangeError);
    expect(() => computeTreeContext(new NodeInstance() as unknown as IRNode)).toThrow(RangeError);

    const arrayChild = Object.assign([], { id: 'c', type: 'Text', props: {}, slots: {} });
    const nested = makeNode('r', 'Column', {}, { default: [arrayChild as unknown as IRNode] });
    expect(() => evaluatePolicy(compiled, nested)).toThrow(RangeError);
    expect(() => computeTreeContext(nested)).toThrow(RangeError);
  });

  it('rejects slots carrying symbol own keys', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'all', severity: 'info', action: 'pass', message: 'seen' }],
    };
    const compiled = compilePolicy(doc);
    const slots: Record<PropertyKey, IRNode[]> = { default: [makeNode('c', 'Text', {}, {})] };
    slots[Symbol('extra')] = [makeNode('hidden', 'Button', {}, {})];
    const root = makeNode('r', 'Column', {}, slots as unknown as Record<string, IRNode[]>);
    expect(() => evaluatePolicy(compiled, root)).toThrow(RangeError);
    expect(() => evaluatePolicy(compiled, root)).toThrow(/symbol/);
    expect(() => computeTreeContext(root)).toThrow(RangeError);
  });

  it('does not trigger Proxy get traps while traversing or matching node type/props', () => {
    const doc: PolicyDocument = {
      baseline: [
        { id: 'has-text', match: { component: 'Column', props: { present: ['text'] } }, severity: 'warn', action: 'requireApproval', message: 'text present' },
      ],
    };
    const compiled = compilePolicy(doc);
    let reads = 0;
    const target = makeNode('r', 'Column', { text: '# Heading', accessibility: { role: 'main' } }, {});
    const hostile = new Proxy(target, {
      get() {
        reads += 1;
        throw new Error('get trap must not run');
      },
    }) as unknown as IRNode;

    const ctx = computeTreeContext(hostile);
    expect(ctx.mains).toBe(1);
    expect(ctx.headingPrev.get('<root>')).toBeNull();
    const result = evaluatePolicy(compiled, hostile);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ruleId: 'has-text', nodePath: '<root>' });
    expect(reads).toBe(0);
  });

  it('escapes slot path delimiters so exotic slot names cannot corrupt context maps', () => {
    const button = makeNode('btn', 'Button', { action: { name: 'submit' } }, {});
    const ir = makeNode('root', 'Column', {}, {
      a: [makeNode('col', 'Column', {}, { b: [button] })],
      'a[0]/slots.b': [makeNode('label', 'Text', { text: 'Visible label' }, {})],
    });
    const ctx = computeTreeContext(ir);
    expect(ctx.subtreeHasText?.get('<root>/slots.a[0]/slots.b[0]')).toBe(false);
    expect(ctx.subtreeHasText?.get('<root>/slots.a%5B0%5D%2Fslots.b[0]')).toBe(true);

    const doc: PolicyDocument = {
      baseline: [
        {
          id: 'needs-name',
          match: { props: { present: ['action'] } },
          check: 'interactive-name',
          severity: 'warn',
          action: 'requireApproval',
          message: 'missing name',
        },
      ],
    };
    const result = evaluatePolicy(compilePolicy(doc), ir);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      ruleId: 'needs-name',
      nodePath: '<root>/slots.a[0]/slots.b[0]',
    });
  });

  it('is deterministic across repeated evaluations', () => {
    const doc: PolicyDocument = {
      baseline: [
        { id: 'a', match: { component: 'Button' }, severity: 'warn', action: 'requireApproval', message: 'a' },
        { id: 'b', severity: 'info', action: 'pass', message: 'b' },
      ],
    };
    const compiled = compilePolicy(doc);
    const first = evaluatePolicy(compiled, root);
    const second = evaluatePolicy(compiled, root);
    expect(second.entries).toEqual(first.entries);
    expect(second.fixRequests).toEqual(first.fixRequests);
  });

  it('fails loud on cyclic IR instead of looping, while still expanding shared DAG nodes', () => {
    const cyclic = makeNode('c', 'Column', {}, {});
    cyclic.slots['children'] = [cyclic];
    const doc: PolicyDocument = {
      baseline: [{ id: 'all', severity: 'info', action: 'pass', message: 'seen' }],
    };
    expect(() => computeTreeContext(cyclic)).toThrow(RangeError);
    expect(() => evaluatePolicy(compilePolicy(doc), cyclic)).toThrow(/cycle detected/);

    const shared = makeNode('s', 'Text', { text: 'hi' }, {});
    const dag = makeNode('d', 'Column', {}, { a: [shared], b: [shared] });
    const result = evaluatePolicy(compilePolicy(doc), dag);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>',
      '<root>/slots.a[0]',
      '<root>/slots.b[0]',
    ]);
  });
});

describe('evaluatePolicy sparse slot array guard', () => {
  it('rejects a sparse slot children proxy without scanning indices', () => {
    const target = new Array(20_000);
    let descriptorCalls = 0;
    const child = makeNode('c', 'Text', {}, {});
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
    const sparseRoot = makeNode('r', 'Row', {}, { content: fakeChildren as unknown as IRNode[] });
    expect(() => evaluatePolicy(compilePolicy({}), sparseRoot)).toThrow(/must not be sparse/);
    expect(descriptorCalls).toBe(0);
  });

  it('scans slot child keys once so a stateful ownKeys proxy is not misclassified as sparse', () => {
    let ownKeysCalls = 0;
    const child = makeNode('c', 'Text', {}, {});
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
    const statefulRoot = makeNode('r', 'Text', {}, { default: children });
    expect(() => computeTreeContext(statefulRoot)).not.toThrow();
    expect(ownKeysCalls).toBe(1);
  });
});

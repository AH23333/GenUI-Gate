import type { IRNode } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { gate } from '../src/gate';
import { parseNodePath } from '../src/fix';
import type { Catalog } from '../src/schema';
import { checkWhitelist } from '../src/whitelist';

function leaf(id: string, type: string): IRNode {
  return { id, type, props: {}, slots: {} };
}

const catalog: Catalog = {
  Row: { propsSchema: { type: 'object' } },
  Text: { propsSchema: { type: 'object' } },
};

describe('checkWhitelist', () => {
  it('passes when every component type is in the catalog', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: { default: [leaf('t1', 'Text'), leaf('t2', 'Text')] },
    };
    expect(checkWhitelist(ir, catalog)).toEqual([]);
  });

  it('walks multiple slots and children in document order for deterministic whitelist trace', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: {
        alpha: [leaf('a0', 'UnknownA0'), leaf('a1', 'UnknownA1')],
        beta: [leaf('b0', 'UnknownB0')],
      },
    };
    expect(checkWhitelist(ir, catalog).map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.alpha[0]',
      '<root>/slots.alpha[1]',
      '<root>/slots.beta[0]',
    ]);
  });

  it('encodes slot path delimiters so colliding exotic slot names remain distinct and decodable', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: {
        a: [
          {
            id: 'mid',
            type: 'Row',
            props: {},
            slots: { b: [leaf('nestedBad', 'Missing')] },
          },
        ],
        'a[0]/slots.b': [leaf('exoticBad', 'Missing')],
      },
    };
    const violations = checkWhitelist(ir, { Row: { propsSchema: { type: 'object' } } });
    const paths = violations.map((entry) => entry.nodePath);
    expect(paths).toEqual([
      '<root>/slots.a[0]/slots.b[0]',
      '<root>/slots.a%5B0%5D%2Fslots.b[0]',
    ]);
    expect(paths.map((path) => parseNodePath(path)?.map((segment) => segment.slot))).toEqual([
      ['a', 'b'],
      ['a[0]/slots.b'],
    ]);
  });

  it('resolves a component whose type and catalog entry are an own "__proto__" key', () => {
    // Own "__proto__" keys come from JSON.parse (object literals set the prototype).
    const hostileCatalog = JSON.parse(
      '{"__proto__":{"propsSchema":{"type":"object"}}}',
    ) as Catalog;
    expect(Object.hasOwn(hostileCatalog, '__proto__')).toBe(true);
    expect(checkWhitelist(leaf('root', '__proto__'), hostileCatalog)).toEqual([]);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('blocks an unknown top-level component type as critical', () => {
    const violations = checkWhitelist(leaf('x', 'Spinner'), catalog);
    expect(violations).toEqual([
      {
        ruleId: 'whitelist.unknown-component',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
        message: 'component type "Spinner" is not in the catalog whitelist',
      },
    ]);
  });

  it('finds unknown types deep in slots at the exact path', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: {
        default: [
          {
            id: 'mid',
            type: 'Row',
            props: {},
            slots: { footer: [leaf('bad', 'Marquee')] },
          },
        ],
      },
    };
    const violations = checkWhitelist(ir, catalog);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      nodePath: '<root>/slots.default[0]/slots.footer[0]',
      severity: 'critical',
      action: 'block',
    });
  });

  it('checks non-enumerable slot names for unknown components', () => {
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', { value: [leaf('bad', 'Marquee')], enumerable: false });
    const ir = { id: 'root', type: 'Row', props: {}, slots } as IRNode;
    const violations = checkWhitelist(ir, catalog);
    expect(
      violations.some(
        (v) => v.ruleId === 'whitelist.unknown-component' && v.nodePath === '<root>/slots.hidden[0]',
      ),
    ).toBe(true);
  });

  it('flags every unknown node independently', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: { default: [leaf('a', 'Spinner'), leaf('b', 'Spinner')] },
    };
    expect(checkWhitelist(ir, catalog)).toHaveLength(2);
  });

  it('treats an empty catalog as rejecting everything', () => {
    expect(checkWhitelist(leaf('x', 'Text'), {})).toHaveLength(1);
  });

  it('detects slot cycles instead of looping forever and does not flag shared DAG nodes', () => {
    const a = leaf('a', 'Row');
    a.slots = { default: [a] };
    const cyclic = checkWhitelist(a, catalog);
    expect(cyclic).toHaveLength(1);
    expect(cyclic[0]).toMatchObject({
      ruleId: 'limits.tree-cycle',
      severity: 'critical',
      action: 'block',
      nodePath: '<root>/slots.default[0]',
    });
    const shared = leaf('shared', 'Text');
    const dag: IRNode = { id: 'root', type: 'Row', props: {}, slots: { default: [shared, shared] } };
    expect(checkWhitelist(dag, catalog)).toEqual([]);
  });

  it('fails closed on hostile node and slot descriptors without running getters', () => {
    let reads = 0;
    const typeGetter: Record<string, unknown> = { id: 'r', props: {}, slots: {} };
    Object.defineProperty(typeGetter, 'type', {
      enumerable: true,
      get() {
        reads += 1;
        return 'Text';
      },
    });
    const typeViolations = checkWhitelist(typeGetter as unknown as IRNode, catalog);
    expect(typeViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(true);

    const slotsGetter: Record<string, unknown> = { id: 'r2', type: 'Text', props: {} };
    Object.defineProperty(slotsGetter, 'slots', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    const slotsViolations = checkWhitelist(slotsGetter as unknown as IRNode, catalog);
    expect(slotsViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(true);

    const children: unknown[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return leaf('child', 'Text');
      },
    });
    const childGetter: IRNode = {
      id: 'r3',
      type: 'Text',
      props: {},
      slots: { default: children as IRNode[] },
    };
    const childViolations = checkWhitelist(childGetter, catalog);
    expect(
      childViolations.some(
        (v) => v.ruleId === 'limits.unreadable-node' && v.nodePath === '<root>/slots.default[0]',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedViolations = checkWhitelist(revoked as unknown as IRNode, catalog);
    expect(revokedViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(true);
    expect(reads).toBe(0);
  });

  it('fails closed on slot children arrays carrying extra own properties', () => {
    const named: IRNode[] = [leaf('child', 'Text')];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedViolations = checkWhitelist(
      { id: 'r1', type: 'Text', props: {}, slots: { default: named } } as IRNode,
      catalog,
    );
    expect(
      namedViolations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.default' &&
          /extra/.test(v.message),
      ),
    ).toBe(true);

    const symbolic = [leaf('child', 'Text')] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    const symbolViolations = checkWhitelist(
      { id: 'r2', type: 'Text', props: {}, slots: { default: symbolic as unknown as IRNode[] } } as IRNode,
      catalog,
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
    expect(
      checkWhitelist(
        { id: 'r3', type: 'Text', props: {}, slots: { default: [leaf('child', 'Text')] } } as IRNode,
        catalog,
      ),
    ).toEqual([]);
  });

  it('fails closed on slots carrying symbol own keys', () => {
    const slots: Record<PropertyKey, IRNode[]> = { default: [leaf('child', 'Text')] };
    slots[Symbol('extra')] = [leaf('hidden', 'Spinner')];
    const violations = checkWhitelist(
      { id: 'root', type: 'Text', props: {}, slots: slots as unknown as Record<string, IRNode[]> } as IRNode,
      catalog,
    );
    expect(
      violations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.Symbol(extra)' &&
          /symbol/.test(v.message),
      ),
    ).toBe(true);
  });

  it('rejects array and non-plain slots records as unreadable instead of whitelisting', () => {
    class SlotsRecord {
      default = [leaf('t', 'Text')];
    }
    for (const slots of [[], [leaf('t', 'Text')], new Date(0), new Map(), new Set(), new SlotsRecord()]) {
      const node = { id: 'root', type: 'Text', props: {}, slots } as unknown as IRNode;
      const violations = checkWhitelist(node, catalog);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        ruleId: 'limits.unreadable-node',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
      });
    }
    const nullProto = Object.create(null) as Record<string, IRNode[]>;
    nullProto['default'] = [leaf('t', 'Text')];
    expect(checkWhitelist({ id: 'root', type: 'Text', props: {}, slots: nullProto }, catalog)).toEqual([]);
  });

  it('fails closed on hostile catalog lookup descriptors without running getters', () => {
    let reads = 0;
    const hostileCatalog: Record<string, unknown> = {};
    Object.defineProperty(hostileCatalog, 'Text', {
      enumerable: true,
      get() {
        reads += 1;
        return { propsSchema: { type: 'object' } };
      },
    });
    const lookupViolations = checkWhitelist(leaf('x', 'Text'), hostileCatalog as unknown as Catalog);
    expect(
      lookupViolations.some(
        (v) =>
          v.ruleId === 'whitelist.unreadable-catalog' &&
          v.severity === 'critical' &&
          v.action === 'block' &&
          v.nodePath === '<root>',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedViolations = checkWhitelist(leaf('y', 'Text'), revoked as unknown as Catalog);
    expect(
      revokedViolations.some(
        (v) => v.ruleId === 'whitelist.unreadable-catalog' && v.severity === 'critical' && v.action === 'block',
      ),
    ).toBe(true);
    expect(reads).toBe(0);
  });

  it('fails closed on present but structurally invalid catalog entries', () => {
    let reads = 0;
    const accessorEntry: Record<string, unknown> = {};
    Object.defineProperty(accessorEntry, 'propsSchema', {
      enumerable: true,
      get() {
        reads += 1;
        return { type: 'object' };
      },
    });
    const invalidEntries: unknown[] = [
      undefined,
      null,
      42,
      'Text',
      [],
      {},
      { propsSchema: undefined },
      { propsSchema: null },
      { propsSchema: [] },
      accessorEntry,
      Object.assign(Object.create({}), { propsSchema: { type: 'object' } }),
      Object.assign(new Date(), { propsSchema: { type: 'object' } }),
      { propsSchema: new Date() },
      { propsSchema: Object.assign(Object.create({}), { type: 'object' }) },
    ];
    for (const entry of invalidEntries) {
      const violations = checkWhitelist(leaf('x', 'Text'), { Text: entry } as unknown as Catalog);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        ruleId: 'whitelist.unreadable-catalog',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
      });
    }
    expect(reads).toBe(0);
  });
});

describe('checkWhitelist non-plain node guard', () => {
  it('rejects array-shaped root nodes', () => {
    const arrayNode = Object.assign([], { id: 'root', type: 'Text', props: {}, slots: {} });
    const violations = checkWhitelist(arrayNode as unknown as IRNode, catalog);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
      nodePath: '<root>',
    });
    expect(violations[0]!.message).toContain('plain object');
  });
});

describe('sparse slot children DoS guard', () => {
  it('rejects huge sparse child arrays with one violation instead of per-index allocation', () => {
    const ir = {
      id: 'root',
      type: 'Text',
      props: {},
      slots: { default: new Array(100_000) },
    } as unknown as IRNode;
    const started = performance.now();
    const violations = checkWhitelist(ir, catalog);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      severity: 'critical',
      action: 'block',
      nodePath: '<root>/slots.default',
    });
    expect(violations[0]!.message).toContain('sparse');
  });

  it('scans slot child keys once so a stateful ownKeys proxy is not misclassified as sparse', () => {
    let ownKeysCalls = 0;
    const child = { id: 'child', type: 'Text', props: {}, slots: {} } as unknown as IRNode;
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
    const ir = {
      id: 'root',
      type: 'Text',
      props: {},
      slots: { default: children },
    } as unknown as IRNode;
    expect(checkWhitelist(ir, catalog)).toEqual([]);
    expect(ownKeysCalls).toBe(1);
  });
});

describe('gate integration (whitelist stage)', () => {
  it('blocks unknown component types end-to-end', () => {
    const result = gate(
      { id: 'root', type: 'Row', props: {}, slots: { default: [leaf('bad', 'Spinner')] } },
      { catalog },
    );
    expect(result.verdict).toBe('block');
    expect(result.trace.at(-1)).toMatchObject({ ruleId: 'whitelist.unknown-component', severity: 'critical' });
  });
});

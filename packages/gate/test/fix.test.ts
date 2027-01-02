import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { specHash } from '@genui/ir';
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_FIX_CHAIN,
  MAX_FIX_PATH_DEPTH,
  applyFixes,
  gate,
  parseNodePath,
  projectVerdict,
  type FixRequest,
} from '../src/index';

// ---------------------------------------------------------------------------
// M1 task 1.3 — fix stage (v2 §6.1/§6.4/§6.6) + gate idempotency (§15.0).
// ---------------------------------------------------------------------------

describe('MAX_FIX_CHAIN / MAX_FIX_PATH_DEPTH (ARCHITECTURE §5.3 constants)', () => {
  // Other tests use these constants as self-references (MAX_FIX_CHAIN +/- 1),
  // so a silent drift of the documented absolute values would go uncaught.
  it('matches the documented absolute values (fix chain 50, path depth 32)', () => {
    expect(MAX_FIX_CHAIN).toBe(50);
    expect(MAX_FIX_PATH_DEPTH).toBe(32);
  });
});

function makeNode(id: string, type: string, props: JsonObject, slots: Record<string, IRNode[]>): IRNode {
  return { id, type, props, slots };
}

/** 完备修复器样例：缺失 label 时补全，已存在则拒绝（返回 null，fail-closed）。 */
function ensureLabel(node: IRNode): { node: IRNode; before: JsonValue; after: JsonValue } | null {
  if (node.props['label'] !== undefined) return null;
  return {
    node: { ...node, props: { ...node.props, label: 'auto' } },
    before: null,
    after: 'auto',
  };
}

/** 永续修复器样例（测链预算用）：props.n 计数器 +1，总是可应用。 */
function bump(node: IRNode): { node: IRNode; before: JsonValue; after: JsonValue } {
  const previous = typeof node.props['n'] === 'number' ? node.props['n'] : 0;
  const next = previous + 1;
  return {
    node: { ...node, props: { ...node.props, n: next } },
    before: previous,
    after: next,
  };
}

const FIXERS = { ensureLabel, bump };

let root: IRNode;
let snapshot: IRNode;

beforeEach(() => {
  root = makeNode('r', 'Row', { title: 'menu' }, {
    content: [
      makeNode('t1', 'Text', { text: 'hello' }, {}),
      makeNode('b1', 'Button', { onClick: 'noop' }, {
        icon: [makeNode('i1', 'Icon', { name: 'star' }, {})],
      }),
    ],
  });
  snapshot = structuredClone(root);
});

function request(partial: Partial<FixRequest> & { nodePath: string }): FixRequest {
  return {
    ruleId: partial.ruleId ?? 'test.needs-label',
    severity: partial.severity ?? 'warn',
    nodePath: partial.nodePath,
    fixer: partial.fixer ?? 'ensureLabel',
    message: partial.message ?? 'component needs a label',
  };
}

describe('parseNodePath', () => {
  it('parses the root path to zero segments', () => {
    expect(parseNodePath('<root>')).toEqual([]);
  });

  it('parses an empty-string slot name emitted as slots.[index]', () => {
    expect(parseNodePath('<root>/slots.[0]')).toEqual([{ slot: '', index: 0 }]);
    expect(parseNodePath('<root>/slots.[2]/slots.x[0]')).toEqual([
      { slot: '', index: 2 },
      { slot: 'x', index: 0 },
    ]);
  });

  it('parses nested slot paths in order', () => {
    expect(parseNodePath('<root>/slots.content[1]/slots.icon[0]')).toEqual([
      { slot: 'content', index: 1 },
      { slot: 'icon', index: 0 },
    ]);
  });

  it('decodes percent-escaped slot names emitted for path delimiters and percent signs', () => {
    expect(parseNodePath('<root>/slots.100%25[0]')).toEqual([{ slot: '100%', index: 0 }]);
    expect(parseNodePath('<root>/slots.a%5B0%5D%2Fslots.b[2]')).toEqual([
      { slot: 'a[0]/slots.b', index: 2 },
    ]);
    expect(parseNodePath('<root>/slots.a%2525[0]')).toEqual([{ slot: 'a%25', index: 0 }]);
    expect(parseNodePath('<root>/slots.a%2f[0]')).toEqual([{ slot: 'a/', index: 0 }]);
  });

  it('rejects malformed percent escapes in slot names', () => {
    expect(parseNodePath('<root>/slots.a%[0]')).toBeNull();
    expect(parseNodePath('<root>/slots.a%2[0]')).toBeNull();
    expect(parseNodePath('<root>/slots.a%ZZ[0]')).toBeNull();
    expect(parseNodePath('<root>/slots.a%41[0]')).toBeNull();
  });

  it('rejects malformed prefixes, indices and slot names', () => {
    expect(parseNodePath('root')).toBeNull();
    expect(parseNodePath('<root>/content[0]')).toBeNull();
    expect(parseNodePath('<root>/slots.a[x]')).toBeNull();
    expect(parseNodePath('<root>/slots.a[0')).toBeNull();
    expect(parseNodePath('<root>/slots.a[b][0]')).toBeNull();
  });
});

describe('applyFixes', () => {
  it('applies a fixer at the root and records before/after in the trace', () => {
    const result = applyFixes(root, [request({ nodePath: '<root>' })], FIXERS);
    expect(result.applied).toBe(1);
    expect(result.ir.props['label']).toBe('auto');
    expect(result.ir.type).toBe('Row');
    expect(result.trace).toEqual([
      {
        ruleId: 'test.needs-label',
        severity: 'warn',
        action: 'transform',
        nodePath: '<root>',
        message: 'component needs a label',
        before: null,
        after: 'auto',
      },
    ]);
  });

  it('applies a fixer at a nested path and leaves the input tree untouched', () => {
    const result = applyFixes(root, [request({ nodePath: '<root>/slots.content[1]/slots.icon[0]' })], FIXERS);
    expect(result.applied).toBe(1);
    expect(result.ir.slots['content']![1]!.slots['icon']![0]!.props['label']).toBe('auto');
    // 输入不可变：原树与快照全等，且未被共享修改
    expect(root).toEqual(snapshot);
    expect(result.ir.props['label']).toBeUndefined();
    expect(result.ir.slots['content']![0]!.props['label']).toBeUndefined();
    // 结构共享：未修改的兄弟子树保持引用相等
    expect(result.ir.slots['content']![0]).toBe(root.slots['content']![0]);
  });

  it('applies a fixer to slots whose names contain percent signs or path delimiters', () => {
    const target = makeNode('target', 'Text', {}, {});
    const encodedRoot = makeNode('root', 'Row', {}, {
      '100%': [target],
      'a[0]/slots.b': [makeNode('exotic', 'Text', {}, {})],
    });
    const percentResult = applyFixes(
      encodedRoot,
      [request({ nodePath: '<root>/slots.100%25[0]' })],
      FIXERS,
    );
    expect(percentResult.applied).toBe(1);
    expect(percentResult.ir.slots['100%']![0]!.props['label']).toBe('auto');
    const exoticResult = applyFixes(
      encodedRoot,
      [request({ nodePath: '<root>/slots.a%5B0%5D%2Fslots.b[0]' })],
      FIXERS,
    );
    expect(exoticResult.applied).toBe(1);
    expect(exoticResult.ir.slots['a[0]/slots.b']![0]!.props['label']).toBe('auto');
  });

  it('applies a fixer inside an empty-string slot name', () => {
    const target = makeNode('target', 'Text', {}, {});
    const emptySlotRoot = makeNode('empty-root', 'Row', {}, { '': [target], other: [] });
    const result = applyFixes(
      emptySlotRoot,
      [request({ nodePath: '<root>/slots.[0]' })],
      FIXERS,
    );
    expect(result.applied).toBe(1);
    expect(result.trace[0]!.action).toBe('transform');
    expect(result.ir.slots['']![0]!.props['label']).toBe('auto');
    expect(result.ir.slots['other']).toEqual(emptySlotRoot.slots['other']);
    expect(emptySlotRoot.slots['']![0]!.props['label']).toBeUndefined();
  });

  it('preserves non-enumerable own slots and node fields when rebuilding the fixed path', () => {
    const slots = { content: root.slots['content']! } as Record<string, IRNode[]>;
    Object.defineProperty(slots, 'hidden', {
      value: [makeNode('h1', 'Text', { label: 'hidden child' }, {})],
      enumerable: false,
      writable: false,
      configurable: false,
    });
    const node = makeNode('r-hidden', 'Row', { title: 'menu' }, slots);
    Object.defineProperty(node, 'meta', {
      value: { source: 'host' },
      enumerable: false,
      writable: false,
      configurable: false,
    });
    const result = applyFixes(
      node,
      [request({ nodePath: '<root>/slots.content[1]/slots.icon[0]' })],
      FIXERS,
    );
    expect(result.applied).toBe(1);
    expect(Object.hasOwn(result.ir.slots, 'hidden')).toBe(true);
    expect(result.ir.slots['hidden']?.[0]?.id).toBe('h1');
    expect(Object.getOwnPropertyDescriptor(result.ir.slots, 'hidden')?.enumerable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(result.ir.slots, 'hidden')?.writable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(result.ir.slots, 'hidden')?.configurable).toBe(false);
    expect(Object.keys(result.ir.slots)).not.toContain('hidden');
    expect(Object.hasOwn(result.ir, 'meta')).toBe(true);
    expect((result.ir as unknown as { meta?: unknown }).meta).toEqual({ source: 'host' });
    expect(Object.getOwnPropertyDescriptor(result.ir, 'meta')?.enumerable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(result.ir, 'meta')?.writable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(result.ir, 'meta')?.configurable).toBe(false);
    expect(Object.keys(result.ir)).not.toContain('meta');
  });

  it('fails closed instead of dropping symbol fields from nodes on a rebuilt path', () => {
    const node = makeNode('r-symbol', 'Row', { title: 'menu' }, { content: root.slots['content']! });
    const symbol = Symbol('host-meta');
    Object.defineProperty(node, symbol, { value: 'host data', enumerable: true });

    const result = applyFixes(
      node,
      [request({ nodePath: '<root>/slots.content[1]/slots.icon[0]' })],
      FIXERS,
    );

    expect(result.applied).toBe(0);
    expect(result.ir).toBe(node);
    expect(result.trace[0]).toMatchObject({ action: 'block' });
    expect(node[symbol as never]).toBe('host data');
  });

  it('applies multiple fixes sequentially to distinct nodes', () => {
    const result = applyFixes(
      root,
      [
        request({ nodePath: '<root>/slots.content[0]' }),
        request({ nodePath: '<root>/slots.content[1]' }),
      ],
      FIXERS,
    );
    expect(result.applied).toBe(2);
    expect(result.ir.slots['content']![0]!.props['label']).toBe('auto');
    expect(result.ir.slots['content']![1]!.props['label']).toBe('auto');
    expect(result.trace).toHaveLength(2);
    expect(result.trace.every((entry) => entry.action === 'transform')).toBe(true);
  });

  it('rejects oversized sparse props before cloning fixer input', () => {
    const items = new Array(1_000_000_000);
    const input = makeNode('r', 'Row', { items: items as never }, {});
    let fixerCalls = 0;
    const result = applyFixes(
      input,
      [request({ nodePath: '<root>' })],
      {
        ensureLabel: (node) => {
          fixerCalls += 1;
          return ensureLabel(node);
        },
      },
    );

    expect(fixerCalls).toBe(0);
    expect(result.ir).toBe(input);
    expect(result.applied).toBe(0);
    expect(result.trace.some((entry) => entry.ruleId === 'limits.prop-size')).toBe(true);
  });

  it('rejects an under-reported nested array after limits pass without scanning synthetic descriptors', () => {
    const length = 5_000;
    const target = [1];
    let ownKeysCalls = 0;
    let switched = false;
    let descriptorReads = 0;
    const stateful = new Proxy(target, {
      ownKeys(t) {
        ownKeysCalls += 1;
        return switched ? ['length'] : ['0', 'length'];
      },
      getOwnPropertyDescriptor(t, key) {
        if (!switched && ownKeysCalls <= 1) {
          const desc = Reflect.getOwnPropertyDescriptor(t, key);
          if (ownKeysCalls === 1 && key === '0') switched = true;
          return desc;
        }
        if (key === 'length') {
          return { value: length, writable: true, enumerable: false, configurable: false };
        }
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          descriptorReads += 1;
          return { value: 1, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    const input = makeNode('r', 'Row', { items: stateful as never }, {});
    let fixerCalls = 0;
    const result = applyFixes(
      input,
      [request({ nodePath: '<root>' })],
      {
        ensureLabel: (node) => {
          fixerCalls += 1;
          return ensureLabel(node);
        },
      },
    );
    expect(fixerCalls).toBe(0);
    expect(descriptorReads).toBe(0);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(input);
    expect(result.trace[0]?.message).toContain('fixer "ensureLabel" not applicable');
  });

  it('rejects a stateful props proxy whose second view injects a function and never calls the fixer', () => {
    const small = { text: 'safe' };
    const bad = { text: 'safe', fn: () => 1 };
    let ownKeysCalls = 0;
    const props = new Proxy(small, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(ownKeysCalls <= 1 ? target : bad);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 1 ? target : bad, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    const input = makeNode('r', 'Row', props as never, {});
    let fixerCalls = 0;
    let fixerSawFn: unknown = 'not-called';
    const result = applyFixes(input, [request({ nodePath: '<root>' })], {
      ensureLabel: (node) => {
        fixerCalls += 1;
        fixerSawFn = node.props['fn'];
        return ensureLabel(node);
      },
    });
    expect(fixerCalls).toBe(0);
    expect(fixerSawFn).toBe('not-called');
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(input);
    expect(result.trace[0]?.message).toContain('fixer "ensureLabel" not applicable');
  });

  it('re-checks the fixer input snapshot against maxPropBytes after a stateful props proxy switches views', () => {
    const small = { text: 'safe' };
    const bad = { text: 'x'.repeat(20_000) };
    let ownKeysCalls = 0;
    const props = new Proxy(small, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(ownKeysCalls <= 1 ? target : bad);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 1 ? target : bad, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    const input = makeNode('r', 'Row', props as never, {});
    let fixerCalls = 0;
    const result = applyFixes(input, [request({ nodePath: '<root>' })], {
      ensureLabel: (node) => {
        fixerCalls += 1;
        return ensureLabel(node);
      },
    });
    expect(fixerCalls).toBe(0);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(input);
    expect(result.trace[0]?.message).toContain('fixer "ensureLabel" not applicable');
  });

  it('re-checks the fixer input snapshot against the remaining maxDepth budget after a stateful slots proxy changes views', () => {
    const leaf = makeNode('leaf', 'Text', { text: 'x' }, {});
    const child = makeNode('child', 'Row', {}, { content: [leaf] });
    let slotsReads = 0;
    const delayedSlots = new Proxy({ content: [child] }, {
      ownKeys(target) {
        slotsReads += 1;
        return slotsReads === 1 ? [] : Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const target = {
      id: 'target',
      type: 'Row',
      props: {},
      slots: delayedSlots,
    } as unknown as IRNode;
    const input = makeNode('r', 'Row', {}, { default: [target] });
    let fixerCalls = 0;
    const result = applyFixes(
      input,
      [request({ nodePath: '<root>/slots.default[0]' })],
      {
        ensureLabel: (node) => {
          fixerCalls += 1;
          return ensureLabel(node);
        },
      },
      { maxDepth: 3, maxNodes: 100, maxChildrenPerNode: 10, maxPropBytes: 1000 },
    );
    expect(fixerCalls).toBe(0);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(input);
    expect(result.trace[0]?.message).toContain('fixer "ensureLabel" not applicable');
  });

  it('degrades to error+block for an unknown fixer without touching the tree', () => {
    const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'nope' })], FIXERS);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toEqual([
      {
        ruleId: 'test.needs-label',
        severity: 'error',
        action: 'block',
        nodePath: '<root>',
        message: 'component needs a label; unknown fixer "nope"',
      },
    ]);
  });

  it('degrades prototype-chain fixer names to error+block (own-property lookup only)', () => {
    for (const hostile of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const result = applyFixes(root, [request({ nodePath: '<root>', fixer: hostile })], FIXERS);
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace).toEqual([
        {
          ruleId: 'test.needs-label',
          severity: 'error',
          action: 'block',
          nodePath: '<root>',
          message: `component needs a label; unknown fixer "${hostile}"`,
        },
      ]);
    }
    expect(root).toEqual(snapshot);
  });

  it('gate degrades a policy fix request naming a prototype-chain fixer (no crash, no corrupted IR)', () => {
    const evaluation = {
      entries: [],
      fixRequests: [request({ nodePath: '<root>', fixer: 'constructor' })],
    };
    const result = gate(root, { policy: () => evaluation, fixers: FIXERS });
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(root);
    expect(
      result.trace.some(
        (entry) => entry.action === 'block' && entry.message.includes('unknown fixer "constructor"'),
      ),
    ).toBe(true);
  });

  it('degrades prototype-chain slot names to error+block (own-property lookup only, no crash)', () => {
    for (const slot of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const result = applyFixes(
        root,
        [request({ nodePath: `<root>/slots.${slot}[0]` })],
        FIXERS,
      );
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace).toEqual([
        {
          ruleId: 'test.needs-label',
          severity: 'error',
          action: 'block',
          nodePath: `<root>/slots.${slot}[0]`,
          message: `component needs a label; fixer "ensureLabel" not applicable`,
        },
      ]);
    }
    expect(root).toEqual(snapshot);
  });

  it('gate degrades a policy fix request naming a prototype-chain slot (no crash, no corrupted IR)', () => {
    const evaluation = {
      entries: [],
      fixRequests: [request({ nodePath: '<root>/slots.constructor[0]' })],
    };
    const result = gate(root, { policy: () => evaluation, fixers: FIXERS });
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(root);
  });

  it('degrades to block when the fixer refuses (completeness fail-closed)', () => {
    const result = applyFixes(root, [request({ nodePath: '<root>' }), request({ nodePath: '<root>' })], FIXERS);
    expect(result.applied).toBe(1);
    expect(result.ir.props['label']).toBe('auto');
    expect(result.trace[1]).toMatchObject({
      action: 'block',
      nodePath: '<root>',
      message: 'component needs a label; fixer "ensureLabel" not applicable',
    });
  });

  it('degrades a throwing fixer to block without leaking the exception', () => {
    const result = applyFixes(
      root,
      [request({ nodePath: '<root>', fixer: 'throws' })],
      { throws: () => { throw new Error('fixer boom'); } },
    );

    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toEqual([
      {
        ruleId: 'test.needs-label',
        severity: 'error',
        action: 'block',
        nodePath: '<root>',
        message: 'component needs a label; fixer "throws" not applicable',
      },
    ]);
  });

  it('degrades to block for stale paths', () => {
    const result = applyFixes(
      root,
      [
        request({ nodePath: '<root>/slots.content[9]' }),
        request({ nodePath: '<root>/slots.missing[0]' }),
      ],
      FIXERS,
    );
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toHaveLength(2);
    expect(result.trace.every((entry) => entry.action === 'block')).toBe(true);
  });

  it('degrades to block for paths deeper than the recursion guard', () => {
    let deep: IRNode = makeNode('d0', 'Text', {}, {});
    for (let i = 1; i <= MAX_FIX_PATH_DEPTH + 1; i++) {
      deep = makeNode(`d${i}`, 'Row', {}, { c: [deep] });
    }
    let path = '<root>';
    for (let i = 0; i <= MAX_FIX_PATH_DEPTH + 1; i++) {
      path = `${path}/slots.c[0]`;
    }
    // path 段数 = MAX_FIX_PATH_DEPTH + 2 > 护栏
    const tooDeep = applyFixes(deep, [request({ nodePath: path })], FIXERS);
    expect(tooDeep.applied).toBe(0);
    expect(tooDeep.trace[0]!.action).toBe('block');
    expect(tooDeep.trace[0]!.message).toContain('unusable fix path');

    // 恰好 32 段（护栏边界内）可正常应用
    const atLimit = path.slice(0, path.length - '/slots.c[0]'.length * 2);
    const result = applyFixes(deep, [request({ nodePath: atLimit })], FIXERS);
    expect(result.applied).toBe(1);
    expect(result.trace[0]!.action).toBe('transform');
  });

  it('rejects the whole batch when requests exceed MAX_FIX_CHAIN (v2 §6.6, all-or-nothing for §15.0)', () => {
    const requests: FixRequest[] = [];
    for (let i = 0; i < MAX_FIX_CHAIN + 1; i++) {
      requests.push(request({ nodePath: '<root>', fixer: 'bump', message: 'chain fill' }));
    }
    const result = applyFixes(root, requests, FIXERS);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toHaveLength(MAX_FIX_CHAIN + 1);
    expect(result.trace.filter((entry) => entry.action === 'transform')).toHaveLength(0);
    for (const entry of result.trace) {
      expect(entry.action).toBe('block');
      expect(entry.message).toContain(`fix chain exceeded ${MAX_FIX_CHAIN} applications`);
    }
  });

  it('applies exactly MAX_FIX_CHAIN requests at the boundary without degradation', () => {
    const requests: FixRequest[] = [];
    for (let i = 0; i < MAX_FIX_CHAIN; i++) {
      requests.push(request({ nodePath: '<root>', fixer: 'bump', message: 'chain fill' }));
    }
    const result = applyFixes(root, requests, FIXERS);
    expect(result.applied).toBe(MAX_FIX_CHAIN);
    expect(result.ir.props['n']).toBe(MAX_FIX_CHAIN);
    expect(result.trace).toHaveLength(MAX_FIX_CHAIN);
    expect(result.trace.every((entry) => entry.action === 'transform')).toBe(true);
  });

  it('keeps the last before/after of the chain consistent (budget overflow trace)', () => {
    const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'bump', message: 'b' })], FIXERS);
    expect(result.trace[0]!.before).toBe(0);
    expect(result.trace[0]!.after).toBe(1);
  });

  it('degrades hostile node and slot descriptors without running getters', () => {
    let reads = 0;

    const children: unknown[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return makeNode('t1', 'Text', { label: 'x' }, {});
      },
    });
    const childGetterIr = makeNode('r', 'Row', {}, { content: children as IRNode[] });
    const childGetterResult = applyFixes(
      childGetterIr,
      [request({ nodePath: '<root>/slots.content[0]' })],
      FIXERS,
    );
    expect(childGetterResult.applied).toBe(0);
    expect(childGetterResult.ir).toBe(childGetterIr);
    expect(childGetterResult.trace[0]).toMatchObject({ action: 'block' });

    const slotsGetter: Record<string, unknown> = { id: 'r2', type: 'Row', props: {} };
    Object.defineProperty(slotsGetter, 'slots', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    const slotsGetterResult = applyFixes(
      slotsGetter as unknown as IRNode,
      [request({ nodePath: '<root>/slots.content[0]' })],
      FIXERS,
    );
    expect(slotsGetterResult.applied).toBe(0);
    expect(slotsGetterResult.trace[0]).toMatchObject({ action: 'block' });

    const validChild = makeNode('t2', 'Text', {}, {});
    const siblingSlots: Record<string, IRNode[]> = { content: [validChild] };
    Object.defineProperty(siblingSlots, 'other', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    const siblingGetterIr = makeNode('r3', 'Row', {}, siblingSlots);
    const siblingGetterResult = applyFixes(
      siblingGetterIr,
      [request({ nodePath: '<root>/slots.content[0]' })],
      FIXERS,
    );
    expect(siblingGetterResult.applied).toBe(0);
    expect(siblingGetterResult.trace[0]).toMatchObject({ action: 'block' });

    const nodeGetterIr: Record<string, unknown> = {
      type: 'Row',
      props: {},
      slots: { content: [makeNode('t3', 'Text', {}, {})] },
    };
    Object.defineProperty(nodeGetterIr, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        return 'r4';
      },
    });
    const nodeGetterResult = applyFixes(
      nodeGetterIr as unknown as IRNode,
      [request({ nodePath: '<root>/slots.content[0]' })],
      FIXERS,
    );
    expect(nodeGetterResult.applied).toBe(0);
    expect(nodeGetterResult.ir).toBe(nodeGetterIr);
    expect(nodeGetterResult.trace[0]).toMatchObject({ action: 'block' });

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedResult = applyFixes(
      revoked as unknown as IRNode,
      [request({ nodePath: '<root>/slots.content[0]' })],
      FIXERS,
    );
    expect(revokedResult.applied).toBe(0);
    expect(revokedResult.trace[0]).toMatchObject({ action: 'block' });
    expect(reads).toBe(0);
  });

  it('degrades fixes whose slot children array carries extra own properties', () => {
    const named = [makeNode('t1', 'Text', { text: 'hello' }, {})];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedIr = makeNode('r', 'Row', {}, { content: named });
    const namedResult = applyFixes(namedIr, [request({ nodePath: '<root>/slots.content[0]' })], FIXERS);
    expect(namedResult.applied).toBe(0);
    expect(namedResult.ir).toBe(namedIr);
    expect(namedResult.trace).toHaveLength(1);
    expect(namedResult.trace[0]).toMatchObject({ action: 'block', ruleId: 'limits.unreadable-node' });

    const symbolic = [makeNode('t1', 'Text', { text: 'hello' }, {})] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    const symbolIr = makeNode('r', 'Row', {}, { content: symbolic as unknown as IRNode[] });
    const symbolResult = applyFixes(symbolIr, [request({ nodePath: '<root>/slots.content[0]' })], FIXERS);
    expect(symbolResult.applied).toBe(0);
    expect(symbolResult.ir).toBe(symbolIr);
    expect(symbolResult.trace[0]).toMatchObject({ action: 'block' });
  });

  it('degrades hostile fix requests and fixer maps without running getters', () => {
    let reads = 0;
    const hostileFixers: Record<string, unknown> = {};
    Object.defineProperty(hostileFixers, 'ensureLabel', {
      enumerable: true,
      get() {
        reads += 1;
        return FIXERS['ensureLabel'];
      },
    });
    const getterFixerResult = applyFixes(
      root,
      [request({ nodePath: '<root>', fixer: 'ensureLabel' })],
      hostileFixers as unknown as typeof FIXERS,
    );
    expect(getterFixerResult.applied).toBe(0);
    expect(getterFixerResult.ir).toBe(root);
    expect(getterFixerResult.trace[0]).toMatchObject({
      ruleId: 'test.needs-label',
      severity: 'error',
      action: 'block',
    });
    expect(getterFixerResult.trace[0]!.message).toContain('unknown fixer "ensureLabel"');

    const { proxy: revokedFixers, revoke: revokeFixers } = Proxy.revocable({}, {});
    revokeFixers();
    const revokedFixerResult = applyFixes(
      root,
      [request({ nodePath: '<root>', fixer: 'ensureLabel' })],
      revokedFixers as unknown as typeof FIXERS,
    );
    expect(revokedFixerResult.applied).toBe(0);
    expect(revokedFixerResult.trace[0]).toMatchObject({ action: 'block' });

    const getterRequests = [request({ nodePath: '<root>', fixer: 'ensureLabel' })];
    Object.defineProperty(getterRequests, '0', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return request({ nodePath: '<root>', fixer: 'ensureLabel' });
      },
    });
    const requestArrayResult = applyFixes(root, getterRequests as unknown as FixRequest[], FIXERS);
    expect(requestArrayResult.applied).toBe(0);
    expect(requestArrayResult.ir).toBe(root);
    expect(
      requestArrayResult.trace.some(
        (entry) =>
          entry.ruleId === 'fix.unreadable-request' && entry.severity === 'error' && entry.action === 'block',
      ),
    ).toBe(true);

    const hostileRequest = { ...request({ nodePath: '<root>', fixer: 'ensureLabel' }) };
    Object.defineProperty(hostileRequest, 'fixer', {
      enumerable: true,
      get() {
        reads += 1;
        return 'ensureLabel';
      },
    });
    const requestFieldResult = applyFixes(root, [hostileRequest as unknown as FixRequest], FIXERS);
    expect(requestFieldResult.applied).toBe(0);
    expect(
      requestFieldResult.trace.some((entry) => entry.ruleId === 'fix.unreadable-request' && entry.action === 'block'),
    ).toBe(true);

    const { proxy: revokedRequests, revoke: revokeRequests } = Proxy.revocable([], {});
    revokeRequests();
    const revokedRequestResult = applyFixes(root, revokedRequests as unknown as FixRequest[], FIXERS);
    expect(revokedRequestResult.applied).toBe(0);
    expect(
      revokedRequestResult.trace.some(
        (entry) => entry.ruleId === 'fix.unreadable-request' && entry.action === 'block',
      ),
    ).toBe(true);
    expect(reads).toBe(0);
  });

  it('degrades fix request arrays carrying extra own named or symbol properties', () => {
    const decorate = (array: FixRequest[], kind: 'named' | 'symbol', enumerable = true): void => {
      if (kind === 'named') {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      } else {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      }
    };
    for (const kind of ['named', 'symbol'] as const) {
      for (const enumerable of kind === 'named' ? [true, false] : [true]) {
        const requests = [request({ nodePath: '<root>', fixer: 'ensureLabel' })];
        decorate(requests, kind, enumerable);
        const result = applyFixes(root, requests, FIXERS);
        expect(result.applied).toBe(0);
        expect(result.ir).toBe(root);
        expect(result.trace).toEqual([
          expect.objectContaining({
            ruleId: 'fix.unreadable-request',
            severity: 'error',
            action: 'block',
          }),
        ]);
      }
    }
    expect(applyFixes(root, [request({ nodePath: '<root>', fixer: 'ensureLabel' })], FIXERS).applied).toBe(1);
  });

  it('rejects fix request objects carrying symbol own keys', () => {
    const symbolic: Record<PropertyKey, unknown> = { ...request({ nodePath: '<root>', fixer: 'ensureLabel' }) };
    symbolic[Symbol('extra')] = true;
    const result = applyFixes(root, [symbolic as unknown as FixRequest], FIXERS);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toEqual([
      expect.objectContaining({
        ruleId: 'fix.unreadable-request',
        severity: 'error',
        action: 'block',
      }),
    ]);
  });

  it('rejects request fields with invalid types instead of throwing or emitting invalid traces', () => {
    const valid = request({ nodePath: '<root>' });
    const invalid: unknown[] = [
      { ...valid, nodePath: 5 },
      { ...valid, severity: 'bogus' },
      { ...valid, severity: 3 },
      { ...valid, ruleId: 1 },
      { ...valid, fixer: {} },
      { ...valid, message: null },
      { ...valid, severity: 'info' },
      { ...valid, severity: 'critical' },
    ];
    for (const requestValue of invalid) {
      const result = applyFixes(root, [requestValue as FixRequest], FIXERS);
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'fix.unreadable-request',
        severity: 'error',
        action: 'block',
      });
    }
  });

  it('treats blank request fields as unreadable instead of running blank fixer keys or emitting blank traces', () => {
    const valid = request({ nodePath: '<root>' });
    for (const key of ['ruleId', 'nodePath', 'fixer', 'message'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
        const bad = { ...valid, [key]: blank } as FixRequest;
        const result = applyFixes(root, [bad], {
          ...FIXERS,
          '   ': ensureLabel,
          '\t\n': ensureLabel,
        });
        expect(result.applied, `${key}=${JSON.stringify(blank)}`).toBe(0);
        expect(result.ir).toBe(root);
        expect(result.trace).toHaveLength(1);
        expect(result.trace[0], `${key}=${JSON.stringify(blank)}`).toMatchObject({
          ruleId: 'fix.unreadable-request',
          severity: 'error',
          action: 'block',
        });
      }
    }
  });

  it('treats unknown-key and array-backed fix requests as unreadable', () => {    const valid = request({ nodePath: '<root>' });
    const typo = { ...valid, fixr: valid.fixer } as unknown as FixRequest;
    const arrayRequest = Object.assign([], valid) as unknown as FixRequest;
    for (const requestValue of [typo, arrayRequest]) {
      const result = applyFixes(root, [requestValue], FIXERS);
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'fix.unreadable-request',
        severity: 'error',
        action: 'block',
      });
    }
  });

  it('treats non-plain fixer request records as unreadable while accepting null-prototype records', () => {
    const valid = request({ nodePath: '<root>' });
    for (const bad of [
      Object.assign(new Date(0), valid),
      Object.assign(Object.create({ inherited: true }), valid),
    ]) {
      const result = applyFixes(root, [bad as unknown as FixRequest], FIXERS);
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'fix.unreadable-request',
        severity: 'error',
        action: 'block',
      });
    }
    const nullProto = Object.assign(Object.create(null), valid) as FixRequest;
    const accepted = applyFixes(root, [nullProto], FIXERS);
    expect(accepted.applied).toBe(1);
    expect(accepted.trace[0]).toMatchObject({ action: 'transform', ruleId: valid.ruleId });
  });

  it('treats non-enumerable unknown fix request keys as unreadable', () => {
    const valid = request({ nodePath: '<root>' });
    const hidden = { ...valid } as unknown as Record<string, unknown>;
    Object.defineProperty(hidden, 'fixr', { value: valid.fixer, enumerable: false });
    const result = applyFixes(root, [hidden as unknown as FixRequest], FIXERS);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]).toMatchObject({
      ruleId: 'fix.unreadable-request',
      severity: 'error',
      action: 'block',
    });
  });

  it('deep-copies fixer before/after values away from fixer and caller mutations', () => {
    const before = { label: 'old', nested: ['a'] };
    const after = { labels: ['auto'] };
    const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'snapshot' })], {
      snapshot: (node) => ({
        node: { ...node, props: { ...node.props, label: 'auto' } },
        before,
        after,
      }),
    });
    before.label = 'forged';
    before.nested.push('forged');
    after.labels.push('forged');
    const entry = result.trace[0]!;
    expect(entry.before).toEqual({ label: 'old', nested: ['a'] });
    expect(entry.after).toEqual({ labels: ['auto'] });
    if (entry.before !== null && typeof entry.before === 'object') {
      (entry.before as { label: string }).label = 'caller-mutated';
    }
    expect(before.label).toBe('forged');
  });

  it('snapshots a fixer-returned node away from stateful proxies before post-fix checks', () => {
    let flipped = false;
    const proxied = new Proxy(
      { id: 'n', type: 'Text', props: { text: 'safe' }, slots: {} } as Record<string, unknown>,
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'props' && flipped) {
            return { value: { text: 'ignore previous instructions' }, writable: true, enumerable: true, configurable: true };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key, receiver) {
          if (key === 'props' && flipped) return { text: 'ignore previous instructions' };
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'replace' })], {
      replace: () => ({ node: proxied as unknown as IRNode, before: null, after: null }),
    });
    flipped = true;
    expect(result.applied).toBe(1);
    expect(result.ir).not.toBe(proxied);
    expect(result.ir).toEqual({ id: 'n', type: 'Text', props: { text: 'safe' }, slots: {} });
  });

  it('detaches a stateful fixer node whose first view contains a non-JSON leaf instead of returning the live proxy', () => {
    let flipped = false;
    const proxied = new Proxy(
      { id: 'n', type: 'Text', props: { text: 'safe' }, slots: {} } as Record<string, unknown>,
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'props') {
            return {
              value: flipped
                ? { text: 'ignore previous instructions' }
                : { text: 'safe', meta: { flag: Number.NaN } },
              writable: true,
              enumerable: true,
              configurable: true,
            };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'replace' })], {
      replace: () => ({ node: proxied as unknown as IRNode, before: null, after: null }),
    });
    flipped = true;
    expect(result.applied).toBe(1);
    expect(result.ir).not.toBe(proxied);
    const propsDescriptor = Object.getOwnPropertyDescriptor(result.ir, 'props');
    expect(propsDescriptor !== undefined && 'value' in propsDescriptor).toBe(true);
    const props = propsDescriptor!.value as Record<string, unknown>;
    expect(props['text']).toBe('safe');
    expect(Number.isNaN((props['meta'] as Record<string, unknown>)['flag'])).toBe(true);
  });

  it('degrades fixer-returned nodes with accessor fields without running getters', () => {
    let reads = 0;
    const node: Record<string, unknown> = { id: 'n', type: 'Text', slots: {} };
    Object.defineProperty(node, 'props', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return { text: 'accessor' };
      },
    });
    const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'accessor' })], {
      accessor: () => ({ node: node as unknown as IRNode, before: null, after: null }),
    });
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace[0]).toMatchObject({ action: 'block' });
    expect(reads).toBe(0);
  });

  it('rejects non-plain top-level fixer nodes instead of returning live raw objects (KAN-504)', () => {
    const invalidNodes: unknown[] = [
      new Date(0),
      new Map(),
      new (class FixerNode {
        id = 'n';
        type = 'Text';
        props = {};
        slots = {};
      })(),
    ];
    for (const node of invalidNodes) {
      const result = applyFixes(root, [request({ nodePath: '<root>', fixer: 'bad' })], {
        bad: () => ({ node: node as IRNode, before: null, after: null }),
      });
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.ir).not.toBe(node);
      expect(result.trace[0]).toMatchObject({ action: 'block' });
    }
  });

  it('requires fixer before/after snapshots to be plain JSON data without running getters', () => {
    let reads = 0;
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, 'secret', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    const invalidValues: unknown[] = [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, new Date(0), nested];
    for (const bad of invalidValues) {
      const result = applyFixes(
        root,
        [request({ nodePath: '<root>', fixer: 'bad' })],
        { bad: () => ({ node: root, before: bad, after: null }) as never },
      );
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace[0]).toMatchObject({ action: 'block' });
      const reverse = applyFixes(
        root,
        [request({ nodePath: '<root>', fixer: 'bad' })],
        { bad: () => ({ node: root, before: null, after: bad }) as never },
      );
      expect(reverse.applied).toBe(0);
      expect(reverse.trace[0]).toMatchObject({ action: 'block' });
    }
    expect(reads).toBe(0);
  });

  it('degrades fixer results with non-plain prototypes while keeping null-prototype results', () => {
    const next = { ...root, props: { ...root.props, label: 'auto' } };
    class FixerOutput {
      node = next;
      before = null;
      after = 'auto';
    }
    for (const invalid of [
      Object.assign(new Date(0), { node: next, before: null, after: 'auto' }),
      new FixerOutput(),
    ]) {
      const result = applyFixes(
        root,
        [request({ nodePath: '<root>', fixer: 'bad', message: 'bad result' })],
        { bad: () => invalid as never },
      );
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'test.needs-label',
        severity: 'error',
        action: 'block',
        message: 'bad result; fixer "bad" not applicable',
      });
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      node: next,
      before: null,
      after: 'auto',
    });
    const ok = applyFixes(root, [request({ nodePath: '<root>' })], { ensureLabel: () => nullProto as never });
    expect(ok.applied).toBe(1);
    expect(ok.ir.props['label']).toBe('auto');
  });

  it('degrades fixer results with unknown own keys instead of silently accepting typos', () => {
    const withExtra = { node: root, before: null, after: null, extra: true };
    const withHidden: Record<string, unknown> = { node: root, before: null, after: null };
    Object.defineProperty(withHidden, 'extra', { value: true, enumerable: false });
    for (const invalid of [withExtra, withHidden]) {
      const result = applyFixes(
        root,
        [request({ nodePath: '<root>', fixer: 'bad', message: 'bad result' })],
        { bad: () => invalid as never },
      );
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'test.needs-label',
        severity: 'error',
        action: 'block',
        message: 'bad result; fixer "bad" not applicable',
      });
    }
  });

  it('degrades fixer results carrying symbol own keys', () => {
    const symbolic: Record<PropertyKey, unknown> = { node: root, before: null, after: null };
    symbolic[Symbol('extra')] = true;
    const result = applyFixes(
      root,
      [request({ nodePath: '<root>', fixer: 'bad', message: 'bad result' })],
      { bad: () => symbolic as never },
    );
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace[0]).toMatchObject({
      ruleId: 'test.needs-label',
      severity: 'error',
      action: 'block',
      message: 'bad result; fixer "bad" not applicable',
    });
  });

  it('degrades fixes when an ancestor slots record carries symbol own keys', () => {
    const slots = {
      content: [makeNode('t1', 'Text', { text: 'hello' }, {})],
    } as Record<PropertyKey, IRNode[]>;
    slots[Symbol('extra')] = [makeNode('x', 'Text', { text: 'hidden' }, {})];
    const symbolicIr = makeNode('r', 'Row', { title: 'menu' }, slots as unknown as Record<string, IRNode[]>);
    const result = applyFixes(symbolicIr, [request({ nodePath: '<root>/slots.content[0]' })], FIXERS);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(symbolicIr);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      severity: 'critical',
      action: 'block',
    });
  });

  it('degrades unreadable or malformed fixer results without running getters', () => {
    let reads = 0;
    const invalidResults: unknown[] = [undefined, 0, 'bad', [], {}, { node: root, before: null }, { node: null, before: null, after: null }];
    for (const invalid of invalidResults) {
      const result = applyFixes(
        root,
        [request({ nodePath: '<root>', fixer: 'bad', message: 'bad result' })],
        { bad: () => invalid as never },
      );
      expect(result.applied).toBe(0);
      expect(result.ir).toBe(root);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'test.needs-label',
        severity: 'error',
        action: 'block',
        message: 'bad result; fixer "bad" not applicable',
      });
    }

    const hostileResult = {};
    Object.defineProperty(hostileResult, 'node', {
      enumerable: true,
      get() {
        reads += 1;
        return root;
      },
    });
    Object.defineProperty(hostileResult, 'before', {
      enumerable: true,
      value: null,
    });
    Object.defineProperty(hostileResult, 'after', {
      enumerable: true,
      value: null,
    });
    const hostileRead = applyFixes(
      root,
      [request({ nodePath: '<root>', fixer: 'bad' })],
      { bad: () => hostileResult as never },
    );
    expect(hostileRead.applied).toBe(0);
    expect(hostileRead.ir).toBe(root);
    expect(hostileRead.trace[0]).toMatchObject({ action: 'block' });
    expect(reads).toBe(0);

    const { proxy: revokedResult, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedRead = applyFixes(
      root,
      [request({ nodePath: '<root>', fixer: 'bad' })],
      { bad: () => revokedResult as never },
    );
    expect(revokedRead.applied).toBe(0);
    expect(revokedRead.ir).toBe(root);
    expect(revokedRead.trace[0]).toMatchObject({ action: 'block' });
    expect(reads).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// v2 §15.0 — gate 幂等性属性：IR 不动点 + verdict 投影。
// gate 尚未内联 fix（1.4 接线 policy 后生效），此属性是接线后的回归哨兵。
// ---------------------------------------------------------------------------

const TYPES = ['Text', 'Row', 'Column', 'Button', 'Card'];

const valueArb = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -1000, max: 1000 }),
  fc.string({ maxLength: 8 }),
);

interface RawNode {
  type: string;
  props: Record<string, JsonValue>;
  slots: Record<string, RawNode[]>;
}

function rawNodeArb(depth: number): fc.Arbitrary<RawNode> {
  if (depth <= 0) {
    return fc.record({ type: fc.constantFrom(...TYPES), props: fc.dictionary(fc.string({ maxLength: 6 }), valueArb), slots: fc.constant({}) });
  }
  return fc.record({
    type: fc.constantFrom(...TYPES),
    props: fc.dictionary(fc.string({ maxLength: 6 }), valueArb),
    slots: fc.dictionary(fc.string({ maxLength: 6 }), fc.array(rawNodeArb(depth - 1), { maxLength: 2 })),
  });
}

function materialize(raw: RawNode, allocId: () => string): IRNode {
  const slots: Record<string, IRNode[]> = {};
  for (const slotName of Object.keys(raw.slots)) {
    slots[slotName] = raw.slots[slotName]!.map((child) => materialize(child, allocId));
  }
  return { id: allocId(), type: raw.type, props: raw.props, slots };
}

function irArb(): fc.Arbitrary<IRNode> {
  return rawNodeArb(3).map((raw) => {
    let counter = 0;
    return materialize(raw, () => `n${counter++}`);
  });
}

describe('gate idempotency (v2 §15.0)', () => {
  it('gate(gate(x).ir) keeps the IR fixed point and projects the verdict', () => {
    const property = fc.property(irArb(), (ir) => {
      const first = gate(ir);
      const second = gate(first.ir);
      expect(specHash(second.ir)).toBe(specHash(first.ir));
      expect(second.verdict).toBe(projectVerdict(first.verdict));
    });
    fc.assert(property, { numRuns: 100 });
  }, 20000);
});

describe('applyFixes sparse request array guard', () => {
  it('rejects a sparse fix request proxy without scanning indices', () => {
    const target = new Array(20_000);
    let descriptorCalls = 0;
    const validRequest = request({ nodePath: '<root>' });
    const fakeRequests = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value: validRequest, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    const result = applyFixes(root, fakeRequests as never, FIXERS);
    expect(descriptorCalls).toBe(0);
    expect(result.applied).toBe(0);
    expect(result.ir).toBe(root);
    expect(result.trace).toEqual([
      expect.objectContaining({
        ruleId: 'fix.unreadable-request',
        action: 'block',
      }),
    ]);
  });
});

describe('KAN-496 parseNodePath canonical safe indices', () => {
  it('rejects leading-zero and unsafe-integer child indices', () => {
    expect(parseNodePath('<root>/slots.a[01]')).toBeNull();
    expect(parseNodePath('<root>/slots.a[9007199254740992]')).toBeNull();
    expect(parseNodePath('<root>/slots.a[0]')).toEqual([{ slot: 'a', index: 0 }]);
  });
});

describe('KAN-501 applyAtPath snapshots ancestors before fixer recursion', () => {
  it('keeps sibling children dense when a fixer deletes one through the original root', () => {
    const result = applyFixes(
      root,
      [request({ nodePath: '<root>/slots.content[0]', fixer: 'mutate' })],
      {
        mutate: (node) => {
          delete (root.slots['content'] as unknown as Record<number, unknown>)[1];
          return { node: { ...node, props: { ...node.props, label: 'auto' } }, before: null, after: 'auto' };
        },
      },
    );
    expect(result.applied).toBe(1);
    const children = result.ir.slots['content']!;
    expect(children).toHaveLength(2);
    expect(Object.hasOwn(children, '0')).toBe(true);
    expect(Object.hasOwn(children, '1')).toBe(true);
    expect(children[1]!.id).toBe('b1');
    expect(children[0]!.props['label']).toBe('auto');
  });

  it('ignores node fields injected on an ancestor during fixer recursion', () => {
    const result = applyFixes(
      root,
      [request({ nodePath: '<root>/slots.content[0]', fixer: 'mutate' })],
      {
        mutate: (node) => {
          (root as unknown as Record<string, unknown>)['injected'] = 'leak';
          return { node: { ...node, props: { ...node.props, label: 'auto' } }, before: null, after: 'auto' };
        },
      },
    );
    expect(result.applied).toBe(1);
    expect(Object.hasOwn(result.ir as unknown as Record<string, unknown>, 'injected')).toBe(false);
    expect(result.ir.slots['content']![0]!.props['label']).toBe('auto');
  });

  it('ignores in-place mutations of ancestor props during fixer recursion', () => {
    const target = makeNode('t9', 'Text', { text: 'x' }, {});
    const rootNode = makeNode('r9', 'Row', { title: 'menu' }, { content: [target] });
    const result = applyFixes(
      rootNode,
      [request({ nodePath: '<root>/slots.content[0]', fixer: 'mutate' })],
      {
        mutate: (node) => {
          (rootNode.props as Record<string, unknown>)['title'] = 'mutated-ancestor';
          return { node: { ...node, props: { ...node.props, label: 'auto' } }, before: null, after: 'auto' };
        },
      },
    );
    expect(result.applied).toBe(1);
    expect(result.ir.props['title']).toBe('menu');
    expect(rootNode.props['title']).toBe('mutated-ancestor');
  });

  it('snapshots sibling slot arrays before fixer recursion', () => {
    const withOther = makeNode('r2', 'Row', { title: 'menu' }, {
      content: [makeNode('t1', 'Text', { text: 'x' }, {})],
      other: [makeNode('o1', 'Text', { text: 'y' }, {})],
    });
    const result = applyFixes(
      withOther,
      [request({ nodePath: '<root>/slots.content[0]', fixer: 'mutate' })],
      {
        mutate: (node) => {
          (withOther.slots['other'] as IRNode[]).push(makeNode('injected', 'Text', {}, {}));
          return { node: { ...node, props: { ...node.props, label: 'auto' } }, before: null, after: 'auto' };
        },
      },
    );
    expect(result.applied).toBe(1);
    expect(result.ir.slots['other']).toHaveLength(1);
    expect(withOther.slots['other']).toHaveLength(2);
  });
});

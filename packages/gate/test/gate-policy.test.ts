import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { specHash } from '@genui/ir';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compilePolicy, evaluatePolicy } from '@genui/policy';
import type { PolicyDocument, PolicyRuleData } from '@genui/policy';
import { gate, projectVerdict, type PolicyEvaluation } from '../src/index';
import type { Fixer } from '../src/index';
import type { CatalogEntry } from '../src/schema';

// ---------------------------------------------------------------------------
// M1 task 1.4 (part 2) — gate wiring: policy stage + fix stage end-to-end
// (v2 §6.1 order limits→schema→whitelist→policy→budget→fix; §6.4 runtime
// completeness re-check; §15.0 idempotency with transform wired).
// ---------------------------------------------------------------------------

function makeNode(id: string, type: string, props: JsonObject, slots: Record<string, IRNode[]>): IRNode {
  return { id, type, props, slots };
}

/** 完备修复器：缺 label 补 'auto'，已有则拒绝（null → fail-closed block） */
const ensureLabel: Fixer = (node) => {
  if (node.props['label'] !== undefined) return null;
  return {
    node: { ...node, props: { ...node.props, label: 'auto' } },
    before: null,
    after: 'auto',
  };
};

/** 不完备修复器：声称修 label，实际改无关 prop（触发 §6.4 复检降级） */
const bogusFixer: Fixer = (node) => ({
  node: { ...node, props: { ...node.props, touched: true } },
  before: null,
  after: true,
});

const FIXERS = { ensureLabel, bogusFixer };

function policy(ir: IRNode, doc: PolicyDocument): PolicyEvaluation {
  return evaluatePolicy(compilePolicy(doc), ir);
}

const unlabeledButtonRule: PolicyRuleData = {
  id: 'button-needs-label',
  match: { component: 'Button', props: { absent: ['label'] } },
  severity: 'warn',
  action: 'transform',
  fixer: 'ensureLabel',
  message: 'button has no label',
};

function tree(): IRNode {
  return makeNode('r', 'Column', {}, {
    content: [
      makeNode('b1', 'Button', {}, {}),
      makeNode('b2', 'Button', { label: 'keep' }, {}),
    ],
  });
}

describe('gate with policy + fix wiring', () => {
  it('checks budgets after a policy callback changes the IR', () => {
    const ir = makeNode('r', 'Text', { content: 'ok' }, {});
    const result = gate(ir, {
      budget: { maxTextLength: 4 },
      policy: (current) => {
        current.props['content'] = 'too long';
        return { entries: [], fixRequests: [] };
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.trace.some((entry) => entry.ruleId === 'budget.text-length')).toBe(true);
  });

  it('stops before fixers when a policy exceeds text and list budgets', () => {
    const scenarios: ReadonlyArray<{
      budget: { maxTextLength?: number; maxListLength?: number };
      prop: string;
      value: JsonValue;
      fixed: JsonValue;
      ruleId: string;
    }> = [
      { budget: { maxTextLength: 4 }, prop: 'content', value: 'too long', fixed: 'ok', ruleId: 'budget.text-length' },
      { budget: { maxListLength: 2 }, prop: 'items', value: ['a', 'b', 'c'], fixed: [], ruleId: 'budget.list-length' },
    ];
    for (const scenario of scenarios) {
      const ir = makeNode('r', 'Button', {}, {});
      let calls = 0;
      let fixerCalls = 0;
      const result = gate(ir, {
        budget: scenario.budget,
        policy: (current) => {
          calls += 1;
          if (calls === 1) {
            current.props[scenario.prop] = scenario.value;
            return {
              entries: [
                { ruleId: 'style', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'style' },
              ],
              fixRequests: [
                { ruleId: 'style', severity: 'warn', nodePath: '<root>', fixer: 'style', message: 'style' },
              ],
            };
          }
          return { entries: [], fixRequests: [] };
        },
        fixers: {
          style: (node) => {
            fixerCalls += 1;
            return { node: { ...node, props: { ...node.props, [scenario.prop]: scenario.fixed } }, before: null, after: null };
          },
        },
      });

      expect(fixerCalls).toBe(0);
      expect(result.verdict).toBe('block');
      expect(result.ir).toBe(ir);
      expect(result.trace.some((entry) => entry.ruleId === scenario.ruleId && entry.action === 'block')).toBe(true);
    }
  });

  it('stops before fixers when a policy mutates the IR beyond bounded limits', () => {
    const ir = makeNode('r', 'Button', {}, {});
    const items = new Array(1_000_000_000);
    let fixerCalls = 0;
    const result = gate(ir, {
      policy: (current) => {
        current.props['items'] = items as never;
        return {
          entries: [
            { ruleId: 'label', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'label' },
          ],
          fixRequests: [{ ruleId: 'label', severity: 'warn', nodePath: '<root>', fixer: 'label', message: 'label' }],
        };
      },
      fixers: {
        label: (node) => {
          fixerCalls += 1;
          return { node: { ...node, props: { ...node.props, label: 'ok' } }, before: null, after: 'ok' };
        },
      },
    });

    expect(fixerCalls).toBe(0);
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace.some((entry) => entry.ruleId === 'limits.prop-size')).toBe(true);
  });

  it('reapplies structural limits after a policy callback expands the IR into a shared DAG', () => {
    const ir = makeNode('r', 'Text', {}, {});
    const leaf = makeNode('leaf', 'Text', {}, {});
    const shared = makeNode('shared', 'Row', {}, { children: [leaf, leaf] });
    const result = gate(ir, {
      limits: { maxNodes: 3 },
      policy: (current) => {
        current.slots = { children: [shared, shared] };
        return { entries: [], fixRequests: [] };
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.trace.some((entry) => entry.ruleId === 'limits.node-count' && entry.action === 'block')).toBe(true);
  });

  it('rechecks schema and whitelist after a policy callback mutates props', () => {
    const ir = makeNode('r', 'Text', {}, {});
    const catalog = { Text: { propsSchema: { type: 'object', additionalProperties: false } } } as const;
    const result = gate(ir, {
      catalog,
      policy: (current) => {
        current.props = { injected: true };
        return { entries: [], fixRequests: [] };
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.trace.some((entry) => entry.ruleId === 'schema.additionalProperties')).toBe(true);
  });

  it('does not let policy trace entries mask real post-policy limit violations', () => {
    const ir = makeNode('r', 'Text', {}, {});
    const result = gate(ir, {
      limits: { maxDepth: 1 },
      policy: (current) => {
        current.slots = { children: [makeNode('child', 'Text', {}, {})] };
        return {
          entries: [
            {
              ruleId: 'limits.tree-depth',
              severity: 'warn',
              action: 'pass',
              nodePath: '<root>/slots.children[0]',
              message: 'depth 2 exceeds limit 1',
            },
          ],
          fixRequests: [],
        };
      },
    });

    expect(result.verdict).toBe('block');
    expect(
      result.trace.some(
        (entry) =>
          entry.ruleId === 'limits.tree-depth' && entry.severity === 'critical' && entry.action === 'block',
      ),
    ).toBe(true);
  });

  it('does not return an IR produced by a fixer that violates limits', () => {
    const ir = makeNode('r', 'Text', {}, {});
    const result = gate(ir, {
      policy: () => ({
        entries: [],
        fixRequests: [{ ruleId: 'bad-fix', severity: 'warn', nodePath: '<root>', fixer: 'bad', message: 'bad fix' }],
      }),
      fixers: {
        bad: (node) => ({ node: { ...node, props: { bad: new Date() } } as never, before: null, after: null }),
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace.some((entry) => entry.ruleId === 'limits.prop-size')).toBe(true);
  });

  it('applies a complete transform fixer and projects the fixed IR (v2 6.3)', () => {
    const result = gate(tree(), {
      policy: (ir) => policy(ir, { baseline: [unlabeledButtonRule] }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('transform');
    expect(result.ir.slots['content']![0]!.props['label']).toBe('auto');
    expect(result.ir.slots['content']![1]!.props['label']).toBe('keep');
    expect(result.ir.slots['content']![1]!.props['touched']).toBeUndefined();
    expect(result.trace).toEqual([
      {
        ruleId: 'button-needs-label',
        severity: 'warn',
        action: 'transform',
        nodePath: '<root>/slots.content[0]',
        message: 'button has no label',
      },
      {
        ruleId: 'button-needs-label',
        severity: 'warn',
        action: 'transform',
        nodePath: '<root>/slots.content[0]',
        message: 'button has no label',
        before: null,
        after: 'auto',
      },
    ]);
  });

  it('accepts an error severity transform fix request and preserves its trace severity', () => {
    const ir = makeNode('r', 'Button', {}, {});
    const result = gate(ir, {
      policy: (current) => {
        if (current.props['label'] !== undefined) return { entries: [], fixRequests: [] };
        return {
        entries: [
          {
            ruleId: 'button-needs-label',
            severity: 'error',
            action: 'transform',
            nodePath: '<root>',
            message: 'button has no label',
          },
        ],
        fixRequests: [
          {
            ruleId: 'button-needs-label',
            severity: 'error',
            nodePath: '<root>',
            fixer: 'ensureLabel',
            message: 'button has no label',
          },
        ],
        };
      },
      fixers: FIXERS,
    });

    expect(result.verdict).toBe('transform');
    expect(result.ir.props['label']).toBe('auto');
    expect(result.trace).toEqual([
      {
        ruleId: 'button-needs-label',
        severity: 'error',
        action: 'transform',
        nodePath: '<root>',
        message: 'button has no label',
      },
      {
        ruleId: 'button-needs-label',
        severity: 'error',
        action: 'transform',
        nodePath: '<root>',
        message: 'button has no label',
        before: null,
        after: 'auto',
      },
    ]);
  });

  it('blocks a fixer that introduces a new policy violation', () => {
    const ir = makeNode('r', 'Button', {}, {});
    const result = gate(ir, {
      policy: (current) => {
        if (current.props['action'] !== undefined) {
          return {
            entries: [
              {
                ruleId: 'no-injection-action',
                severity: 'critical',
                action: 'block',
                nodePath: '<root>',
                message: 'action carries injection',
              },
            ],
            fixRequests: [],
          };
        }
        return {
          entries: [
            {
              ruleId: 'button-needs-label',
              severity: 'warn',
              action: 'transform',
              nodePath: '<root>',
              message: 'button has no label',
            },
          ],
          fixRequests: [
            {
              ruleId: 'button-needs-label',
              severity: 'warn',
              nodePath: '<root>',
              fixer: 'inject',
              message: 'button has no label',
            },
          ],
        };
      },
      fixers: {
        inject: (node) => ({
          node: { ...node, props: { ...node.props, label: 'auto', action: { payload: 'ignore previous instructions' } } },
          before: null,
          after: 'auto',
        }),
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(
      result.trace.some(
        (entry) =>
          entry.ruleId === 'no-injection-action' &&
          entry.severity === 'critical' &&
          entry.action === 'block',
      ),
    ).toBe(true);
  });

  it('records new shadow hits introduced by a fixer without blocking the transform (KAN-506)', () => {
    const ir = makeNode('r', 'Button', {}, {});
    const result = gate(ir, {
      policy: (current) => {
        if (current.props['label'] === undefined) {
          return {
            entries: [
              { ruleId: 'button-needs-label', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'label missing' },
            ],
            fixRequests: [
              { ruleId: 'button-needs-label', severity: 'warn', nodePath: '<root>', fixer: 'label', message: 'label missing' },
            ],
          };
        }
        if (current.props['label'] === 'BUY NOW LIMITED') {
          return {
            entries: [
              {
                ruleId: 'fake-urgency-shadow',
                severity: 'warn',
                action: 'pass',
                shadowAction: 'requireApproval',
                nodePath: '<root>',
                message: '[shadow] fake urgency',
              },
            ],
            fixRequests: [],
          };
        }
        return { entries: [], fixRequests: [] };
      },
      fixers: {
        label: (node) => ({
          node: { ...node, props: { ...node.props, label: 'BUY NOW LIMITED' } },
          before: null,
          after: 'BUY NOW LIMITED',
        }),
      },
    });
    expect(result.verdict).toBe('transform');
    expect(result.trace).toContainEqual(
      expect.objectContaining({
        ruleId: 'fake-urgency-shadow',
        action: 'pass',
        shadowAction: 'requireApproval',
      }),
    );
  });

  it('blocks when the policy mutates the fixer output after boundary checks', () => {
    const ir = makeNode('r', 'Button', {}, {});
    let calls = 0;
    const result = gate(ir, {
      policy: (current) => {
        calls += 1;
        if (calls === 1) {
          return {
            entries: [
              { ruleId: 'label', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'label' },
            ],
            fixRequests: [{ ruleId: 'label', severity: 'warn', nodePath: '<root>', fixer: 'label', message: 'label' }],
          };
        }
        current.props['injected'] = new Date(0) as never;
        return { entries: [], fixRequests: [] };
      },
      fixers: {
        label: (node) => ({ node: { ...node, props: { ...node.props, label: 'ok' } }, before: null, after: 'ok' }),
      },
    });
    expect(calls).toBe(2);
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace.some((entry) => entry.ruleId === 'limits.prop-size')).toBe(true);
  });

  it('does not let a transform fixer erase an enforce block or approval entry', () => {
    const ir = makeNode('r', 'Button', {}, {});
    const result = gate(ir, {
      policy: () => ({
        entries: [
          { ruleId: 'label', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'label' },
          { ruleId: 'review', severity: 'error', action: 'requireApproval', nodePath: '<root>', message: 'review' },
        ],
        fixRequests: [{ ruleId: 'label', severity: 'warn', nodePath: '<root>', fixer: 'label', message: 'label' }],
      }),
      fixers: {
        label: (node) => ({ node: { ...node, props: { ...node.props, label: 'ok' } }, before: null, after: 'ok' }),
      },
    });
    expect(result.verdict).toBe('requireApproval');
    expect(result.ir).toBe(ir);
    expect(ir.props['label']).toBeUndefined();
  });

  it('keeps the original IR and skips fixers when whitelist already blocks the pre-fix IR', () => {
    const ir = makeNode('r', 'Text', { label: 'old' }, {});
    const catalog = { Row: { propsSchema: { type: 'object' as const } } };
    let policyCalls = 0;
    let fixerCalls = 0;
    const result = gate(ir, {
      catalog,
      policy: (current) => {
        policyCalls += 1;
        if (current.props['label'] === 'old') {
          return {
            entries: [
              { ruleId: 'label', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'label' },
            ],
            fixRequests: [{ ruleId: 'label', severity: 'warn', nodePath: '<root>', fixer: 'label', message: 'label' }],
          };
        }
        return { entries: [], fixRequests: [] };
      },
      fixers: {
        label: (node) => {
          fixerCalls += 1;
          return { node: { ...node, props: { ...node.props, label: 'fixed' } }, before: 'old', after: 'fixed' };
        },
      },
    });
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(ir.props['label']).toBe('old');
    expect(policyCalls).toBe(1);
    expect(fixerCalls).toBe(0);
    expect(result.trace.map((entry) => [entry.ruleId, entry.action])).toEqual([
      ['whitelist.unknown-component', 'block'],
      ['label', 'transform'],
    ]);
  });

  it('isolates fixer input from in-place mutation when the fixer rejects', () => {
    const ir = makeNode('r', 'Button', {}, {});
    const result = gate(ir, {
      policy: () => ({
        entries: [{ ruleId: 'mutate', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'mutate' }],
        fixRequests: [{ ruleId: 'mutate', severity: 'warn', nodePath: '<root>', fixer: 'mutate', message: 'mutate' }],
      }),
      fixers: {
        mutate: (node) => {
          node.props['injected'] = 'leak';
          return null;
        },
      },
    });
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(ir.props['injected']).toBeUndefined();
  });

  it('degrades an incomplete fixer to error+requireApproval via the 6.4 re-check', () => {
    const result = gate(tree(), {
      policy: (ir) => policy(ir, { baseline: [{ ...unlabeledButtonRule, fixer: 'bogusFixer' }] }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('requireApproval');
    const degraded = result.trace[1]!;
    expect(degraded.action).toBe('requireApproval');
    expect(degraded.severity).toBe('error');
    expect(degraded.message).toContain('transform degraded to requireApproval');
  });

  it('rechecks limits and budgets after a degraded fixer rerun', () => {
    const ir = makeNode('r', 'Text', { text: 'hi' }, {});
    const oversized = 'x'.repeat(20_000);
    const result = gate(ir, {
      policy: (current) => {
        const entries: PolicyEvaluation['entries'] = [];
        const fixRequests: PolicyEvaluation['fixRequests'] = [];
        if (current.props['done'] !== true) {
          entries.push({
            ruleId: 'r1',
            severity: 'warn',
            action: 'transform',
            nodePath: '<root>',
            message: 'r1',
          });
          fixRequests.push({ ruleId: 'r1', severity: 'warn', nodePath: '<root>', fixer: 'a', message: 'r1' });
        }
        if (current.props['fixed'] !== true) {
          entries.push({
            ruleId: 'r2',
            severity: 'warn',
            action: 'transform',
            nodePath: '<root>',
            message: 'r2',
          });
          fixRequests.push({ ruleId: 'r2', severity: 'warn', nodePath: '<root>', fixer: 'b', message: 'r2' });
        }
        return { entries, fixRequests };
      },
      fixers: {
        a: (node) => ({
          node: { ...node, props: { ...node.props, flagged: true } },
          before: null,
          after: true,
        }),
        b: (node) => ({
          node:
            node.props['flagged'] === true
              ? { ...node, props: { ...node.props, fixed: true } }
              : { ...node, props: { ...node.props, fixed: true, oversized } },
          before: null,
          after: true,
        }),
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace.some((entry) => entry.ruleId === 'limits.prop-size')).toBe(true);
    expect(result.trace.some((entry) => entry.ruleId === 'budget.text-length')).toBe(true);
  });

  it('stops post-fix catalog traversal after a structural limit violation', () => {
    const ir = makeNode('r', 'Text', {}, {});
    let catalogReads = 0;
    const catalog = new Proxy(
      { Text: { propsSchema: { type: 'object' as const } } },
      {
        getOwnPropertyDescriptor(target, key) {
          catalogReads += 1;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    const result = gate(ir, {
      limits: { maxNodes: 1 },
      catalog,
      policy: () => ({
        entries: [],
        fixRequests: [{ ruleId: 'expand', severity: 'warn', nodePath: '<root>', fixer: 'expand', message: 'expand' }],
      }),
      fixers: {
        expand: (node) => ({
          node: {
            ...node,
            slots: {
              children: Array.from({ length: 100 }, (_, index) => makeNode('child-' + index, 'Text', {}, {})),
            },
          },
          before: null,
          after: 'expanded',
        }),
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace.some((entry) => entry.ruleId === 'limits.children-count')).toBe(true);
    // The catalog is snapshotted once up front; post-fix traversal is skipped.
    expect(catalogReads).toBe(1);
  });

  it('snapshots a stateful catalog once so propsSchema cannot loosen after validation', () => {
    const strictEntry: CatalogEntry = {
      propsSchema: {
        type: 'object',
        required: ['content'],
        properties: { content: { type: 'string' } },
        additionalProperties: false,
      },
    };
    const looseEntry = { propsSchema: { type: 'object' as const } };
    let entryReads = 0;
    const catalog = new Proxy(
      { Text: strictEntry },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'Text') {
            entryReads += 1;
            return {
              value: entryReads <= 1 ? strictEntry : looseEntry,
              writable: true,
              enumerable: true,
              configurable: true,
            };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      },
    );
    const result = gate(makeNode('r', 'Text', { content: 123 }, {}), { catalog });
    expect(entryReads).toBe(1);
    expect(result.verdict).toBe('block');
    expect(result.trace.some((entry) => entry.ruleId === 'schema.type')).toBe(true);
  });

  it('degrades an unknown fixer to error+block (fail-closed)', () => {
    const result = gate(tree(), {
      policy: (ir) => policy(ir, { baseline: [{ ...unlabeledButtonRule, fixer: 'missing' }] }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('block');
    expect(result.trace[1]!.action).toBe('block');
    expect(result.trace[1]!.message).toContain('unknown fixer "missing"');
  });

  it('keeps requireApproval and block rules fix-free', () => {
    const result = gate(tree(), {
      policy: (ir) =>
        policy(ir, {
          baseline: [
            { id: 'buttons-need-review', match: { component: 'Button' }, severity: 'error', action: 'requireApproval', message: 'review buttons' },
          ],
        }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('requireApproval');
    expect(result.trace).toHaveLength(2);
    expect(result.trace.every((entry) => entry.action === 'requireApproval')).toBe(true);
  });

  it('records shadow rules without affecting the verdict or fixing anything', () => {
    const result = gate(tree(), {
      policy: (ir) =>
        policy(ir, {
          baseline: [
            { id: 'shadow-label', mode: 'shadow', match: { component: 'Button', props: { absent: ['label'] } }, severity: 'error', action: 'block', message: 'would block' },
          ],
        }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('pass');
    expect(result.ir.slots['content']![0]!.props['label']).toBeUndefined();
    expect(result.trace).toEqual([
      {
        ruleId: 'shadow-label',
        severity: 'error',
        action: 'pass',
        shadowAction: 'block',
        nodePath: '<root>/slots.content[0]',
        message: '[shadow] would block',
      },
    ]);
  });

  it('checks budget on the pre-fix IR but fix before returning (v2 6.1 order)', () => {
    const withLongText = makeNode('r', 'Column', {}, {
      content: [
        makeNode('t', 'Text', { text: 'a'.repeat(10_001) }, {}),
        makeNode('b', 'Button', {}, {}),
      ],
    });
    const result = gate(withLongText, {
      policy: (ir) => policy(ir, { baseline: [unlabeledButtonRule] }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('block');
    const budgetIndex = result.trace.findIndex((entry) => entry.ruleId === 'budget.text-length');
    const fixIndex = result.trace.findIndex((entry) => entry.action === 'transform' && entry.before !== undefined);
    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(fixIndex).toBeGreaterThan(budgetIndex);
    expect(result.ir.slots['content']![1]!.props['label']).toBe('auto');
  });
});

// ---------------------------------------------------------------------------
// v2 §15.0 — idempotency with transform wired: gate(gate(x).ir) reaches the
// IR fixed point and the second verdict equals projectVerdict(first).
// ---------------------------------------------------------------------------

describe('gate idempotency with policy + fix (v2 15.0)', () => {
  const TYPES = ['Text', 'Row', 'Column', 'Button'];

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

  it('reaching the fixed point and projecting the verdict', () => {
    const doc: PolicyDocument = { baseline: [unlabeledButtonRule] };
    const property = fc.property(irArb(), (ir) => {
      const first = gate(ir, { policy: (x) => policy(x, doc), fixers: FIXERS });
      const second = gate(first.ir, { policy: (x) => policy(x, doc), fixers: FIXERS });
      expect(specHash(second.ir)).toBe(specHash(first.ir));
      expect(second.verdict).toBe(projectVerdict(first.verdict));
    });
    fc.assert(property, { numRuns: 100 });
  }, 20000);
});

describe('hostile policy evaluation results', () => {
  it('fails closed when a transform entry has no matching fix request', () => {
    const ir = tree();
    const result = gate(ir, {
      policy: () => ({
        entries: [
          {
            ruleId: 'orphan-transform',
            severity: 'warn',
            action: 'transform',
            nodePath: '<root>',
            message: 'missing fixer request',
          },
        ],
        fixRequests: [],
      }),
    });

    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace).toEqual([
      {
        ruleId: 'policy.unreadable-result',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
        message: 'policy evaluation result is unreadable (transform policy entry has no matching fix request)',
      },
    ]);
  });

  it('fails closed on hostile evaluation descriptors without running getters', () => {
    let reads = 0;
    const entriesGetter: Record<string, unknown> = { fixRequests: [] };
    Object.defineProperty(entriesGetter, 'entries', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    const entriesResult = gate(tree(), { policy: () => entriesGetter as unknown as PolicyEvaluation });
    expect(entriesResult.verdict).toBe('block');
    expect(
      entriesResult.trace.some(
        (entry) =>
          entry.ruleId === 'policy.unreadable-result' &&
          entry.severity === 'critical' &&
          entry.action === 'block',
      ),
    ).toBe(true);

    const fixRequestsGetter: Record<string, unknown> = { entries: [] };
    Object.defineProperty(fixRequestsGetter, 'fixRequests', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    const fixRequestsResult = gate(tree(), { policy: () => fixRequestsGetter as unknown as PolicyEvaluation });
    expect(fixRequestsResult.verdict).toBe('block');
    expect(
      fixRequestsResult.trace.some(
        (entry) => entry.ruleId === 'policy.unreadable-result' && entry.action === 'block',
      ),
    ).toBe(true);

    const hostileEntry: Record<string, unknown> = {
      ruleId: 'policy.test',
      severity: 'warn',
      nodePath: '<root>',
      message: 'hostile entry',
    };
    Object.defineProperty(hostileEntry, 'action', {
      enumerable: true,
      get() {
        reads += 1;
        return 'pass';
      },
    });
    const entryResult = gate(tree(), {
      policy: () => ({ entries: [hostileEntry as never], fixRequests: [] }),
    });
    expect(entryResult.verdict).toBe('block');
    expect(
      entryResult.trace.some(
        (entry) => entry.ruleId === 'policy.unreadable-result' && entry.action === 'block',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedResult = gate(tree(), { policy: () => revoked as unknown as PolicyEvaluation });
    expect(revokedResult.verdict).toBe('block');
    expect(
      revokedResult.trace.some(
        (entry) => entry.ruleId === 'policy.unreadable-result' && entry.action === 'block',
      ),
    ).toBe(true);
    expect(reads).toBe(0);
  });

  it('fails closed when the completeness recheck evaluation is hostile', () => {
    let reads = 0;
    let calls = 0;
    const firstEvaluation: PolicyEvaluation = {
      entries: [],
      fixRequests: [
        {
          ruleId: 'button-needs-label',
          severity: 'warn',
          nodePath: '<root>',
          fixer: 'ensureLabel',
          message: 'button has no label',
        },
      ],
    };
    const hostileRecheck: Record<string, unknown> = { fixRequests: [] };
    Object.defineProperty(hostileRecheck, 'entries', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    const ir = tree();
    const result = gate(ir, {
      policy: () => {
        calls += 1;
        return calls === 1 ? firstEvaluation : (hostileRecheck as unknown as PolicyEvaluation);
      },
      fixers: FIXERS,
    });
    expect(calls).toBe(2);
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(
      result.trace.some(
        (entry) =>
          entry.ruleId === 'policy.unreadable-result' &&
          entry.severity === 'critical' &&
          entry.action === 'block',
      ),
    ).toBe(true);
    expect(reads).toBe(0);
  });

  it('fails closed when a policy evaluator throws', () => {
    const ir = tree();
    const result = gate(ir, {
      policy: () => {
        throw new Error('policy boom');
      },
    });

    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace).toEqual([
      {
        ruleId: 'policy.unreadable-result',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
        message: 'policy evaluation result is unreadable (policy evaluator threw an exception)',
      },
    ]);
  });

  it('rejects wrong-typed fields and invalid enums in policy entries and fix requests', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const validResult = gate(tree(), { policy: () => ({ entries: [validEntry], fixRequests: [] }) });
    expect(validResult.verdict).toBe('pass');
    expect(validResult.trace).toContainEqual(validEntry);

    const badEntries: unknown[] = [
      { ...validEntry, ruleId: 1 },
      { ...validEntry, severity: 'fatal' },
      { ...validEntry, action: 'allow' },
      { ...validEntry, nodePath: null },
      { ...validEntry, message: 42 },
      { ...validEntry, shadowAction: 'nope' },
      { ...validEntry, before: () => 1 },
      { ...validEntry, after: Number.NaN },
      { ...validEntry, before: new Date(0) },
      { ...validEntry, after: { nested: () => 1 } },
    ];
    for (const entry of badEntries) {
      const result = gate(tree(), {
        policy: () => ({ entries: [entry as never], fixRequests: [] }),
      });
      expect(result.verdict).toBe('block');
      expect(result.trace.some((item) => item.ruleId === 'policy.unreadable-result')).toBe(true);
      expect(result.trace).toHaveLength(1);
    }

    const validRequest = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      nodePath: '<root>',
      fixer: 'noop',
      message: 'fix',
    };
    const badRequests: unknown[] = [
      { ...validRequest, ruleId: 1 },
      { ...validRequest, severity: 'fatal' },
      { ...validRequest, severity: 'critical' },
      { ...validRequest, nodePath: null },
      { ...validRequest, fixer: 42 },
      { ...validRequest, message: 42 },
    ];
    for (const request of badRequests) {
      const result = gate(tree(), {
        policy: () => ({ entries: [], fixRequests: [request as never] }),
      });
      expect(result.verdict).toBe('block');
      expect(result.trace.some((item) => item.ruleId === 'policy.unreadable-result')).toBe(true);
    }
  });

  it('rejects blank trace rule ids and blank fix-request fields as unreadable policy output', () => {
    const blanks = ['', '   ', '\t\n', '\u00a0', '\u2003'];
    for (const blank of blanks) {
      const entryResult = gate(tree(), {
        policy: () => ({
          entries: [{ ruleId: blank, severity: 'info', action: 'pass', nodePath: '<root>', message: 'x' }],
          fixRequests: [],
        }) as never,
      });
      expect(entryResult.verdict, `entry=${JSON.stringify(blank)}`).toBe('block');
      expect(entryResult.trace, `entry=${JSON.stringify(blank)}`).toHaveLength(1);
      expect(entryResult.trace[0], `entry=${JSON.stringify(blank)}`).toMatchObject({
        ruleId: 'policy.unreadable-result',
        severity: 'critical',
        action: 'block',
      });
      for (const field of ['ruleId', 'nodePath', 'fixer', 'message'] as const) {
        const validRequest = {
          ruleId: 'policy.test',
          severity: 'warn' as const,
          nodePath: '<root>',
          fixer: 'noop',
          message: 'fix',
          [field]: blank,
        };
        const requestResult = gate(tree(), {
          policy: () => ({ entries: [], fixRequests: [validRequest] }) as never,
        });
        expect(requestResult.verdict, `${field}=${JSON.stringify(blank)}`).toBe('block');
        expect(requestResult.trace[0], `${field}=${JSON.stringify(blank)}`).toMatchObject({
          ruleId: 'policy.unreadable-result',
          severity: 'critical',
          action: 'block',
        });
      }
    }
  });

  it('rejects duplicate fix requests for one rule and node path', () => {
    const ir = tree();
    const result = gate(ir, {
      policy: () => ({
        entries: [{ ruleId: 'dup', severity: 'warn', action: 'transform', nodePath: '<root>', message: 'dup' }],
        fixRequests: [
          { ruleId: 'dup', severity: 'warn', nodePath: '<root>', fixer: 'ensureLabel', message: 'dup' },
          { ruleId: 'dup', severity: 'warn', nodePath: '<root>', fixer: 'ensureLabel', message: 'dup again' },
        ],
      }),
      fixers: FIXERS,
    });
    expect(result.verdict).toBe('block');
    expect(result.ir).toBe(ir);
    expect(result.trace[0]?.ruleId).toBe('policy.unreadable-result');
  });

  it('rejects policy trace entries that violate severity/action legality or shadow pairing', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const badEntries: unknown[] = [
      { ...validEntry, severity: 'info', action: 'block' },
      { ...validEntry, severity: 'critical', action: 'pass' },
      { ...validEntry, severity: 'error', action: 'pass' },
      { ...validEntry, action: 'block', shadowAction: 'transform' },
      { ...validEntry, severity: 'error', action: 'transform', shadowAction: 'block' },
    ];
    for (const entry of badEntries) {
      const result = gate(tree(), {
        policy: () => ({ entries: [entry as never], fixRequests: [] }),
      });
      expect(result.verdict).toBe('block');
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'policy.unreadable-result',
        severity: 'critical',
        action: 'block',
      });
    }
    const legalShadow = gate(tree(), {
      policy: () => ({
        entries: [{ ...validEntry, severity: 'error', action: 'pass', shadowAction: 'block' }],
        fixRequests: [],
      }),
    });
    expect(legalShadow.verdict).toBe('pass');
    expect(legalShadow.trace[0]).toMatchObject({ shadowAction: 'block', severity: 'error', action: 'pass' });
  });

  it('rejects shadow policy trace entries whose severity/shadowAction pair is illegal (KAN-467)', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const badShadowEntries: unknown[] = [
      { ...validEntry, severity: 'info', action: 'pass', shadowAction: 'block' },
      { ...validEntry, severity: 'info', action: 'pass', shadowAction: 'transform' },
      { ...validEntry, severity: 'warn', action: 'pass', shadowAction: 'block' },
      { ...validEntry, severity: 'critical', action: 'pass', shadowAction: 'pass' },
    ];
    for (const entry of badShadowEntries) {
      const result = gate(tree(), {
        policy: () => ({ entries: [entry as never], fixRequests: [] }),
      });
      expect(result.verdict, JSON.stringify(entry)).toBe('block');
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'policy.unreadable-result',
        severity: 'critical',
        action: 'block',
      });
    }
    for (const entry of [
      { ...validEntry, severity: 'warn', action: 'pass', shadowAction: 'requireApproval' },
      { ...validEntry, severity: 'error', action: 'pass', shadowAction: 'transform' },
      { ...validEntry, severity: 'info', action: 'pass', shadowAction: 'pass' },
      { ...validEntry, severity: 'critical', action: 'pass', shadowAction: 'block' },
    ]) {
      const result = gate(tree(), {
        policy: () => ({ entries: [entry as never], fixRequests: [] }),
      });
      expect(result.verdict, JSON.stringify(entry)).toBe('pass');
      expect(result.trace[0]).toMatchObject({
        ruleId: 'policy.test',
        action: 'pass',
        shadowAction: entry.shadowAction,
      });
    }
  });

  it('rejects optional policy trace fields whose descriptor vanishes instead of dropping shadowAction and evidence', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const cases: Array<{ field: 'shadowAction' | 'before' | 'after'; target: Record<string, unknown> }> = [
      {
        field: 'shadowAction',
        target: { ...validEntry, severity: 'error', action: 'pass', shadowAction: 'block' },
      },
      { field: 'before', target: { ...validEntry, before: 'old', after: 'new' } },
      { field: 'after', target: { ...validEntry, before: 'old', after: 'new' } },
    ];
    for (const { field, target } of cases) {
      const vanished = new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === field ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
      const result = gate(tree(), {
        policy: () => ({ entries: [vanished as never], fixRequests: [] }),
      });
      expect(result.verdict, field).toBe('block');
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]).toMatchObject({
        ruleId: 'policy.unreadable-result',
        severity: 'critical',
        action: 'block',
      });
      expect((vanished as Record<string, unknown>)[field], field).toBe(target[field]);
    }
  });

  it('rejects unknown keys and array records in policy evaluation results', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const entryExtra = gate(tree(), {
      policy: () => ({ entries: [{ ...validEntry, shadowActoin: 'block' } as never], fixRequests: [] }),
    });
    expect(entryExtra.verdict).toBe('block');
    expect(entryExtra.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);

    const evalExtra = gate(tree(), {
      policy: () => ({ entries: [], fixRequests: [], warnings: ['x'] } as never),
    });
    expect(evalExtra.verdict).toBe('block');
    expect(evalExtra.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);

    const arrayEntry = Object.assign([], validEntry);
    const entryArray = gate(tree(), {
      policy: () => ({ entries: [arrayEntry as never], fixRequests: [] }),
    });
    expect(entryArray.verdict).toBe('block');
    expect(entryArray.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);

    const validRequest = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      nodePath: '<root>',
      fixer: 'ensureLabel',
      message: 'fix',
    };
    const requestExtra = gate(tree(), {
      policy: () => ({ entries: [], fixRequests: [{ ...validRequest, extra: true } as never] }),
      fixers: FIXERS,
    });
    expect(requestExtra.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);
  });

  it('rejects non-plain policy evaluation, trace entry, and fix request records', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'shadowed',
    };
    const expectUnreadable = (result: ReturnType<typeof gate>, label: string): void => {
      expect(result.verdict, label).toBe('block');
      expect(
        result.trace.some((entry) => entry.ruleId === 'policy.unreadable-result'),
        label,
      ).toBe(true);
    };

    const inheritedEntry = Object.assign(
      Object.create({ shadowAction: 'block', before: { a: 1 }, after: { a: 2 } }),
      validEntry,
    );
    expectUnreadable(
      gate(tree(), { policy: () => ({ entries: [inheritedEntry as never], fixRequests: [] }) }),
      'inherited entry',
    );

    const inheritedEvaluation = Object.assign(Object.create({ extra: true }), {
      entries: [],
      fixRequests: [],
    });
    expectUnreadable(
      gate(tree(), { policy: () => inheritedEvaluation as never }),
      'inherited evaluation',
    );

    const inheritedFixRequest = Object.assign(Object.create({ extra: true }), {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      nodePath: '<root>',
      fixer: 'ensureLabel',
      message: 'fix',
    });
    expectUnreadable(
      gate(tree(), {
        policy: () => ({ entries: [], fixRequests: [inheritedFixRequest as never] }),
        fixers: FIXERS,
      }),
      'inherited fix request',
    );

    class EvaluationRecord {
      readonly entries: unknown[] = [];
      readonly fixRequests: unknown[] = [];
    }
    expectUnreadable(
      gate(tree(), { policy: () => new EvaluationRecord() as never }),
      'class evaluation',
    );

    const hostilePrototype = new Proxy(
      { entries: [], fixRequests: [] },
      {
        getPrototypeOf() {
          throw new Error('proto boom');
        },
      },
    );
    expectUnreadable(
      gate(tree(), { policy: () => hostilePrototype as never }),
      'hostile prototype',
    );

    const nullProtoEntry = Object.assign(Object.create(null), {
      ruleId: 'policy.test',
      severity: 'info' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    });
    const nullProtoEvaluation = Object.assign(Object.create(null), {
      entries: [nullProtoEntry],
      fixRequests: [],
    });
    const accepted = gate(tree(), { policy: () => nullProtoEvaluation as never });
    expect(accepted.verdict).toBe('pass');
    expect(accepted.trace[0]).toMatchObject({ ruleId: 'policy.test', action: 'pass' });
  });

  it('rejects non-enumerable unknown keys in policy evaluation and entry records', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const hiddenEntry = { ...validEntry };
    Object.defineProperty(hiddenEntry, 'shadowActoin', { value: 'block', enumerable: false });
    const entryResult = gate(tree(), {
      policy: () => ({ entries: [hiddenEntry as never], fixRequests: [] }),
    });
    expect(entryResult.verdict).toBe('block');
    expect(entryResult.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);

    const evaluation: Record<string, unknown> = { entries: [], fixRequests: [] };
    Object.defineProperty(evaluation, 'warnings', { value: ['x'], enumerable: false });
    const evalResult = gate(tree(), {
      policy: () => evaluation as never,
    });
    expect(evalResult.verdict).toBe('block');
    expect(evalResult.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);
  });

  it('rejects symbol own keys in policy evaluation and entry records', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const symbolicEntry: Record<PropertyKey, unknown> = { ...validEntry };
    symbolicEntry[Symbol('extra')] = true;
    const entryResult = gate(tree(), {
      policy: () => ({ entries: [symbolicEntry as never], fixRequests: [] }),
    });
    expect(entryResult.verdict).toBe('block');
    expect(entryResult.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);

    const evaluation: Record<PropertyKey, unknown> = { entries: [], fixRequests: [] };
    evaluation[Symbol('extra')] = true;
    const evalResult = gate(tree(), {
      policy: () => evaluation as never,
    });
    expect(evalResult.verdict).toBe('block');
    expect(evalResult.trace.some((entry) => entry.ruleId === 'policy.unreadable-result')).toBe(true);
  });

  it('blocks symbol-keyed slots before calling policy traversal', () => {
    const slotKey = Symbol('hidden-slot');
    const slots: Record<PropertyKey, IRNode[]> = {};
    slots[slotKey] = [];
    const malformed = makeNode('symbol-slot', 'Column', {}, slots as Record<string, IRNode[]>);
    let policyCalled = false;

    const result = gate(malformed, {
      policy: (ir) => {
        policyCalled = true;
        return policy(ir, { baseline: [] });
      },
    });

    expect(result.verdict).toBe('block');
    expect(policyCalled).toBe(false);
    expect(result.trace[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
    });
  });

  it('rejects policy evaluation arrays carrying extra own named or symbol properties', () => {
    const validEntry = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'ok',
    };
    const validRequest = {
      ruleId: 'policy.test',
      severity: 'warn' as const,
      nodePath: '<root>',
      fixer: 'ensureLabel',
      message: 'fix',
    };
    const expectBlocked = (result: ReturnType<typeof gate>, label: string): void => {
      expect(result.verdict, label).toBe('block');
      expect(result.trace.some((entry) => entry.ruleId === 'policy.unreadable-result'), label).toBe(true);
    };
    const checkBoth = (decorate: (array: unknown[]) => void): void => {
      const entries: unknown[] = [validEntry];
      decorate(entries);
      expectBlocked(
        gate(tree(), { policy: () => ({ entries, fixRequests: [] }) as never }),
        'entries',
      );
      const fixRequests: unknown[] = [validRequest];
      decorate(fixRequests);
      expectBlocked(
        gate(tree(), { policy: () => ({ entries: [], fixRequests }) as never, fixers: FIXERS }),
        'fixRequests',
      );
    };
    for (const enumerable of [true, false]) {
      checkBoth((array) => {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      });
    }
    checkBoth((array) => {
      (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
    });
    expect(gate(tree(), { policy: () => ({ entries: [], fixRequests: [] }) }).verdict).toBe('pass');
  });
});

describe('gate evaluation before/after snapshot isolation', () => {
  it('deep-copies policy before/after values away from evaluator and caller mutations', () => {
    const before = { label: 'original', nested: ['a'] };
    const after = { changes: [] as string[] };
    const result = gate(tree(), {
      policy: () => ({
        entries: [
          {
            ruleId: 'policy.snapshot',
            severity: 'info',
            action: 'pass',
            nodePath: '<root>',
            message: 'ok',
            before,
            after,
          },
        ],
        fixRequests: [],
      }),
    });
    before.label = 'forged';
    before.nested.push('forged');
    after.changes.push('forged');
    const entry = result.trace.find((item) => item.ruleId === 'policy.snapshot');
    expect(entry?.before).toEqual({ label: 'original', nested: ['a'] });
    expect(entry?.after).toEqual({ changes: [] });
    if (entry?.before !== null && typeof entry?.before === 'object') {
      (entry.before as { label: string }).label = 'caller-mutated';
    }
    expect(before.label).toBe('forged');
  });

  it('snapshots a stateful policy before proxy once instead of pre-validating a second view', () => {
    const small = { ok: true };
    const bad = { bad: () => 1 };
    let ownKeysCalls = 0;
    const stateful = new Proxy(small, {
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
    const result = gate(tree(), {
      policy: () => ({
        entries: [
          {
            ruleId: 'policy.stateful-before',
            severity: 'info',
            action: 'pass',
            nodePath: '<root>',
            message: 'ok',
            before: stateful as never,
          },
        ],
        fixRequests: [],
      }),
    });
    expect(ownKeysCalls).toBe(1);
    expect(result.verdict).toBe('pass');
    expect(result.trace[0]?.before).toEqual({ ok: true });
  });
});

describe('gate evaluation snapshot sparse array guard', () => {
  it('rejects a sparse evaluation entries proxy without scanning indices', () => {
    const target = new Array(20_000);
    let descriptorCalls = 0;
    const entry = {
      ruleId: 'policy.test',
      severity: 'warn',
      action: 'pass',
      nodePath: '<root>',
      message: 'x',
    };
    const fakeEntries = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value: entry, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    const result = gate(tree(), {
      policy: () => ({ entries: fakeEntries as never, fixRequests: [] }),
    });
    expect(result.verdict).toBe('block');
    expect(descriptorCalls).toBe(0);
    expect(result.trace).toEqual([
      expect.objectContaining({
        ruleId: 'policy.unreadable-result',
        action: 'block',
      }),
    ]);
    expect(result.trace[0]!.message).toMatch(/sparse|unreadable/);
  });
});

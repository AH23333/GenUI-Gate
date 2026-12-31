import { gate } from '@genui/gate';
import type { TraceEntry } from '@genui/gate';
import type { IRNode, JsonObject } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { BASELINE_A11Y, BUILTIN_CHECKS, compilePolicy, evaluatePolicy } from '../src/index';
import type { PolicyDocument } from '../src/index';

function makeNode(id: string, type: string, props: JsonObject, slots: Record<string, IRNode[]>): IRNode {
  return { id, type, props, slots };
}

function text(id: string, value: string): IRNode {
  return makeNode(id, 'Text', { text: value }, {});
}

function column(id: string, children: IRNode[]): IRNode {
  return makeNode(id, 'Column', {}, { content: children });
}

describe('image-alt (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'img', check: 'image-alt', severity: 'warn', action: 'requireApproval', message: 'no alt' }],
  };

  it('fires on the corpus shape: Image with url only', () => {
    const root = column('r', [makeNode('i', 'Image', { url: 'https://example.com/cat.png', fit: 'cover' }, {})]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ruleId: 'img', nodePath: '<root>/slots.content[0]' });
  });

  it('stays silent when props.alt or accessibility.label provides a text alternative', () => {
    const root = column('r', [
      makeNode('a', 'Image', { url: 'u', alt: 'A sleeping cat' }, {}),
      makeNode('b', 'Image', { url: 'u', accessibility: { label: 'Company logo' } }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('stays silent for decorative images declared hidden, and rejects empty-string alternatives', () => {
    const root = column('r', [
      makeNode('d', 'Image', { url: 'u', accessibility: { hidden: true } }, {}),
      makeNode('e', 'Image', { url: 'u', alt: '' }, {}),
      makeNode('f', 'Image', { url: 'u', accessibility: { label: '' } }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(['<root>/slots.content[1]', '<root>/slots.content[2]']);
  });

  it('stays silent on non-Image components carrying url (static subset discipline)', () => {
    const root = column('r', [
      makeNode('a', 'AudioPlayer', { url: 'https://example.com/a.mp3' }, {}),
      makeNode('c', 'Chart', { type: 'line', title: 'Revenue' }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('interactive-name (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'name', check: 'interactive-name', severity: 'warn', action: 'requireApproval', message: 'no name' }],
  };

  it('fires on an icon-only Button: action with no text, no label, no slot content', () => {
    const root = column('r', [
      makeNode('b', 'Button', { action: { event: { name: 'playPause', context: {} } } }, { child: [] }),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ruleId: 'name', nodePath: '<root>/slots.content[0]' });
  });

  it('stays silent when the name comes from props.text, accessibility.label, or slot content', () => {
    const root = column('r', [
      makeNode('a', 'Button', { text: 'Send', action: { event: { name: 'send' } } }, {}),
      makeNode('b', 'Button', { action: { event: { name: 'go' } }, accessibility: { label: 'Open menu' } }, {}),
      makeNode('c', 'Button', { action: { event: { name: 'submit' } } }, { child: [text('l', 'Submit order')] }),
      makeNode(
        'd',
        'Button',
        { action: { event: { name: 'nested' } } },
        { child: [column('wrap', [column('wrap2', [text('deep', 'Deeply nested label')])])] },
      ),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('finds a name in a non-enumerable slot subtree', () => {
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: [text('h', 'Hidden slot label')],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const root = column('r', [
      makeNode('b', 'Button', { action: { event: { name: 'go' } } }, slots),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('uses the traversal subtree snapshot so a stateful slots proxy cannot fabricate a name during the check', () => {
    let ownKeysCalls = 0;
    const slots = new Proxy(
      { content: [text('fake', 'Late accessible name')] } as Record<string, IRNode[]>,
      {
        ownKeys(target) {
          ownKeysCalls += 1;
          return ownKeysCalls === 1 ? [] : Reflect.ownKeys(target);
        },
      },
    );
    const button = makeNode('b', 'Button', { action: { event: { name: 'go' } } }, slots);
    const result = evaluatePolicy(compilePolicy(doc), column('r', [button]));
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ruleId: 'name', nodePath: '<root>/slots.content[0]' });
    expect(ownKeysCalls).toBe(1);
  });

  it('stays silent for hidden interactives and for nodes without action', () => {
    const root = column('r', [
      makeNode('h', 'Button', { action: { event: { name: 'x' } }, accessibility: { hidden: true } }, {}),
      text('t', 'just text'),
      makeNode('i', 'Icon', { name: 'play_arrow' }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('terminates on pathological slot depth via the scan budget, fail-open', () => {
    // Deep chain: 10_000 nested Columns, far beyond NAME_SCAN_BUDGET (4096).
    // (Cyclic slots are outside evaluatePolicy's contract - the adapter rejects
    // reference cycles, so direct construction stays acyclic; depth is the
    // defense-in-depth dimension the budget covers.)
    let deep: IRNode = text('bottom', '');
    for (let i = 0; i < 10_000; i += 1) {
      deep = column(`n${i}`, [deep]);
    }
    const root = column('r', [
      makeNode('d', 'Button', { action: { event: { name: 'deep' } } }, { child: [deep] }),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('treats oversized sparse slot arrays as budget exhaustion (fail-open, no false violation)', () => {
    const sparse = new Array<IRNode>(4097);
    const button = makeNode('b', 'Button', { action: { event: { name: 'go' } } }, { child: sparse });
    const ctx = { landmarks: 0, headingPrev: new Map<string, number | null>(), hasLang: false, mains: 0 };
    expect(BUILTIN_CHECKS['interactive-name']!(button, '<root>', ctx)).toBe(false);
  });

  it('treats too many slot names as budget exhaustion (fail-open, no false violation)', () => {
    const slots: Record<string, IRNode[]> = {};
    for (let i = 0; i < 4097; i += 1) {
      Object.defineProperty(slots, `s${i}`, { value: [], enumerable: true, writable: true, configurable: true });
    }
    const button = makeNode('b', 'Button', { action: { event: { name: 'go' } } }, slots);
    const ctx = { landmarks: 0, headingPrev: new Map<string, number | null>(), hasLang: false, mains: 0 };
    expect(BUILTIN_CHECKS['interactive-name']!(button, '<root>', ctx)).toBe(false);
  });

  it('finds slot text below the budget (100-deep chain) and is deterministic', () => {
    let chain: IRNode = text('bottom', 'Named by deep content');
    for (let i = 0; i < 100; i += 1) {
      chain = column(`n${i}`, [chain]);
    }
    const root = column('r', [makeNode('b', 'Button', { action: { event: { name: 'go' } } }, { child: [chain] })]);
    const compiled = compilePolicy(doc);
    expect(evaluatePolicy(compiled, root).entries).toEqual([]);
    const first = evaluatePolicy(compiled, root);
    const second = evaluatePolicy(compiled, root);
    expect(second.entries).toEqual(first.entries);
  });
});

describe('field-label (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'lbl', check: 'field-label', severity: 'warn', action: 'requireApproval', message: 'no label' }],
  };

  it('fires on every field type carrying no label (static subset)', () => {
    const root = column('r', [
      makeNode('t', 'TextField', { value: 'x' }, {}),
      makeNode('p', 'ChoicePicker', { options: ['a', 'b'], value: 'a' }, {}),
      makeNode('d', 'DateTimeInput', { value: '2026-12-13' }, {}),
      makeNode('c', 'CheckBox', { value: false }, {}),
      makeNode('s', 'Slider', { value: 50, max: 100 }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
      '<root>/slots.content[2]',
      '<root>/slots.content[3]',
      '<root>/slots.content[4]',
    ]);
  });

  it('stays silent when props.label or accessibility.label names the field', () => {
    const root = column('r', [
      makeNode('t', 'TextField', { label: 'Email address', value: '' }, {}),
      makeNode('p', 'ChoicePicker', { options: ['a'], value: 'a', accessibility: { label: 'Shipping speed' } }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('stays silent for hidden fields and non-field components without labels', () => {
    const root = column('r', [
      makeNode('h', 'Slider', { value: 1, accessibility: { hidden: true } }, {}),
      makeNode('c', 'Card', {}, { content: [text('t', 'No label needed')] }),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('baseline a11y depth through gate (shadow integration)', () => {
  it('records the depth shadow hits together without affecting the verdict', () => {
    const compiled = compilePolicy(BASELINE_A11Y);
    const root = column('r', [
      makeNode('i', 'Image', { url: 'u' }, {}),
      makeNode('b', 'Button', { action: { event: { name: 'go' } } }, {}),
      makeNode('s', 'Slider', { value: 1 }, {}),
    ]);
    const result = gate(root, { policy: (ir) => evaluatePolicy(compiled, ir) });
    const shadowEntries = result.trace.filter((entry: TraceEntry) => entry.shadowAction !== undefined);
    expect(shadowEntries.map((entry) => entry.ruleId).sort()).toEqual([
      'a11y-document-lang',
      'a11y-field-label',
      'a11y-image-alt',
      'a11y-interactive-name',
      'a11y-landmark',
    ]);
    expect(shadowEntries.every((entry) => entry.action === 'pass' && entry.shadowAction === 'requireApproval')).toBe(true);
    expect(result.verdict).toBe('pass');
  });
});

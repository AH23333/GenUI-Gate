import { gate } from '@genui/gate';
import type { TraceEntry } from '@genui/gate';
import type { IRNode, JsonObject } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { BASELINE_A11Y, compilePolicy, evaluatePolicy } from '../src/index';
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

describe('has-lang (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'lang', check: 'has-lang', severity: 'warn', action: 'requireApproval', message: 'no lang' }],
  };

  it('fires once at the root when no node declares a document language', () => {
    const root = column('r', [text('t', 'hello')]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(['<root>']);
  });

  it('stays silent when props.lang or accessibility.language is declared anywhere in the tree', () => {
    const root = column('r', [
      makeNode('a', 'Column', { lang: 'en' }, { content: [text('t', 'hello')] }),
      makeNode('b', 'Column', { accessibility: { language: 'zh-CN' } }, { content: [] }),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('rejects empty-string and non-string declarations', () => {
    const root = column('r', [
      makeNode('a', 'Column', { lang: '' }, {}),
      makeNode('b', 'Column', { lang: 42 }, {}),
      makeNode('c', 'Column', { accessibility: { language: '' } }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(['<root>']);
  });
});

describe('multiple-main (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'mm', check: 'multiple-main', severity: 'warn', action: 'requireApproval', message: 'two mains' }],
  };

  it('fires once at the root when two nodes claim role main', () => {
    const root = column('r', [
      makeNode('a', 'Column', { accessibility: { role: 'main' } }, {}),
      makeNode('b', 'Column', { accessibility: { role: 'Main' } }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(['<root>']);
  });

  it('stays silent with a single main, with none, and with other landmark roles', () => {
    const root = column('r', [
      makeNode('a', 'Column', { accessibility: { role: 'main' } }, {}),
      makeNode('b', 'Navigation', { accessibility: { role: 'navigation' } }, {}),
      makeNode('c', 'Column', {}, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('media-description (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'md', check: 'media-description', severity: 'warn', action: 'requireApproval', message: 'no media alt' }],
  };

  it('fires on the corpus shape: GoogleMap with no title/description/label', () => {
    const root = column('r', [
      makeNode('m', 'GoogleMap', { center: { lat: 1, lng: 2 }, zoom: 10 }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ruleId: 'md', nodePath: '<root>/slots.content[0]' });
  });

  it('stays silent when title or description is declared, including as @path binding envelopes', () => {
    const root = column('r', [
      makeNode('c', 'Chart', { type: 'doughnut', title: { '@path': '/chartTitle' }, chartData: { '@path': '/items' } }, {}),
      makeNode('a', 'AudioPlayer', { url: 'u', description: { '@path': '/episodeTitle' } }, {}),
      makeNode('m', 'GoogleMap', { description: 'Transit map of the city center' }, {}),
      makeNode('l', 'Chart', { accessibility: { label: 'Revenue by quarter' } }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('rejects empty-string declarations and stays silent for hidden media', () => {
    const root = column('r', [
      makeNode('e', 'Chart', { title: '' }, {}),
      makeNode('h', 'GoogleMap', { zoom: 1, accessibility: { hidden: true } }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(['<root>/slots.content[0]']);
  });

  it('stays silent on non-media components carrying no description (static subset discipline)', () => {
    const root = column('r', [makeNode('i', 'Image', { url: 'u' }, {}), text('t', 'plain')]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });

  it('treats non-string and malformed @path values as undeclared instead of exempting media', () => {
    const declared = column('d', [
      makeNode('a', 'Chart', { title: { '@path': '/chartTitle' } }, {}),
      makeNode('b', 'Chart', { title: { path: '/chartTitle' } }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), declared).entries).toEqual([]);
    const propsList: JsonObject[] = [
      { title: 0 },
      { title: false },
      { title: [] },
      { title: {} },
      { title: { '@path': '' } },
      { title: { '@path': 42 } },
      { title: { '@path': '/chartTitle', extra: true } },
      { description: { other: '/episodeTitle' } },
    ];
    const root = column(
      'r',
      propsList.map((props, index) => makeNode(`m${index}`, 'Chart', props, {})),
    );
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(
      propsList.map((_, index) => `<root>/slots.content[${index}]`),
    );
  });

  it('treats binding envelopes carrying symbol own keys as undeclared', () => {
    const title: Record<PropertyKey, unknown> = { '@path': '/chartTitle' };
    title[Symbol('extra')] = true;
    const root = column('r', [
      makeNode('m', 'Chart', { title } as unknown as JsonObject, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ruleId: 'md', nodePath: '<root>/slots.content[0]' });
  });
});

describe('empty-text (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'et', check: 'empty-text', severity: 'warn', action: 'requireApproval', message: 'empty text' }],
  };

  it('fires on empty and whitespace-only text props', () => {
    const root = column('r', [
      text('a', ''),
      text('b', '   '),
      makeNode('c', 'Button', { text: '\t\n' }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
      '<root>/slots.content[2]',
    ]);
  });

  it('stays silent on non-empty text, absent text props and non-string text', () => {
    const root = column('r', [
      text('a', 'content'),
      makeNode('b', 'Column', {}, {}),
      makeNode('c', 'X', { text: 42 }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('autofocus (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'af', check: 'autofocus', severity: 'warn', action: 'requireApproval', message: 'autofocus' }],
  };

  it('fires on both autofocus and autoFocus spellings', () => {
    const root = column('r', [
      makeNode('a', 'TextField', { autofocus: true }, {}),
      makeNode('b', 'TextField', { autoFocus: true }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
    ]);
  });

  it('stays silent on false, absent and truthy non-boolean declarations', () => {
    const root = column('r', [
      makeNode('a', 'TextField', { autofocus: false }, {}),
      makeNode('b', 'TextField', {}, {}),
      makeNode('c', 'TextField', { autofocus: 'true' }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('positive-tabindex (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'pt', check: 'positive-tabindex', severity: 'error', action: 'block', message: 'focus hijack' }],
  };

  it('fires on positive tabIndex and tabindex (both spellings)', () => {
    const root = column('r', [
      makeNode('a', 'Button', { text: 'Go', tabIndex: 1 }, {}),
      makeNode('b', 'Button', { text: 'Skip', tabindex: 3 }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
    ]);
  });

  it('stays silent on 0, negative, absent and non-number values', () => {
    const root = column('r', [
      makeNode('a', 'Button', { text: 'A', tabIndex: 0 }, {}),
      makeNode('b', 'Button', { text: 'B', tabIndex: -1 }, {}),
      makeNode('c', 'Button', { text: 'C' }, {}),
      makeNode('d', 'Button', { text: 'D', tabIndex: '2' }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('slider-bad-range (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'sr', check: 'slider-bad-range', severity: 'error', action: 'block', message: 'bad range' }],
  };

  it('fires on inverted and degenerate (min === max) ranges', () => {
    const root = column('r', [
      makeNode('a', 'Slider', { value: 5, min: 10, max: 0 }, {}),
      makeNode('b', 'Slider', { value: 5, min: 5, max: 5 }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
    ]);
  });

  it('stays silent on valid ranges, missing bounds, non-number bounds and non-Slider components', () => {
    const root = column('r', [
      makeNode('a', 'Slider', { value: 5, min: 0, max: 10 }, {}),
      makeNode('b', 'Slider', { value: 5, max: 10 }, {}),
      makeNode('c', 'Slider', { value: 5, min: '0', max: 10 }, {}),
      makeNode('d', 'ProgressBar', { min: 10, max: 0 }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('choice-empty (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'ce', check: 'choice-empty', severity: 'error', action: 'block', message: 'no options' }],
  };

  it('fires on empty options and empty choices (both prop names)', () => {
    const root = column('r', [
      makeNode('a', 'ChoicePicker', { options: [] }, {}),
      makeNode('b', 'ChoicePicker', { choices: [] }, {}),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.content[0]',
      '<root>/slots.content[1]',
    ]);
  });

  it('stays silent on non-empty options, missing options and non-array values', () => {
    const root = column('r', [
      makeNode('a', 'ChoicePicker', { options: ['a', 'b'] }, {}),
      makeNode('b', 'ChoicePicker', { value: 'x' }, {}),
      makeNode('c', 'ChoicePicker', { options: 'a,b' }, {}),
      makeNode('d', 'Tabs', { tabs: [] }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('tabs-empty (a11y depth)', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'te', check: 'tabs-empty', severity: 'error', action: 'block', message: 'no tabs' }],
  };

  it('fires on an empty tabs array', () => {
    const root = column('r', [makeNode('t', 'Tabs', { tabs: [] }, {})]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.nodePath)).toEqual(['<root>/slots.content[0]']);
  });

  it('stays silent on non-empty tabs, missing tabs and non-Tabs components with empty arrays', () => {
    const root = column('r', [
      makeNode('a', 'Tabs', { tabs: [{ title: 'Home' }, { title: 'Search' }] }, {}),
      makeNode('b', 'Tabs', {}, {}),
      makeNode('c', 'List', { items: [] }, {}),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('baseline a11y enforce integration through gate (v2 7.3)', () => {
  const compiled = compilePolicy(BASELINE_A11Y);

  it('positive tabIndex blocks the surface with a real (non-shadow) violation entry', () => {
    const root = column('r', [
      makeNode('b', 'Button', { text: 'Go', action: { event: { name: 'go' } }, tabIndex: 1 }, {}),
    ]);
    const result = gate(root, { policy: (ir) => evaluatePolicy(compiled, ir) });
    expect(result.verdict).toBe('block');
    const hit = result.trace.find((entry: TraceEntry) => entry.ruleId === 'a11y-positive-tabindex');
    expect(hit).toMatchObject({ severity: 'error', action: 'block' });
    expect(hit!.shadowAction).toBeUndefined();
  });

  it('contradictory slider range, empty ChoicePicker options and empty Tabs each block', () => {
    const cases: IRNode[] = [
      makeNode('s', 'Slider', { label: 'Volume', value: 5, min: 10, max: 0 }, {}),
      makeNode('c', 'ChoicePicker', { label: 'Speed', options: [] }, {}),
      makeNode('t', 'Tabs', { tabs: [] }, {}),
    ];
    for (const node of cases) {
      const root = column('r', [node]);
      const result = gate(root, { policy: (ir) => evaluatePolicy(compiled, ir) });
      expect(result.verdict).toBe('block');
      const enforceEntries = result.trace.filter((entry: TraceEntry) => entry.shadowAction === undefined && entry.ruleId.startsWith('a11y-'));
      expect(enforceEntries).toHaveLength(1);
      expect(enforceEntries[0]!.action).toBe('block');
    }
  });

  it('well-formed controls stay passing (enforce rules never fire on healthy shapes)', () => {
    const root = column('r', [
      makeNode('b', 'Button', { text: 'Go', action: { event: { name: 'go' } }, tabIndex: 0 }, {}),
      makeNode('s', 'Slider', { label: 'Volume', value: 5, min: 0, max: 10 }, {}),
      makeNode('c', 'ChoicePicker', { label: 'Speed', options: ['slow', 'fast'] }, {}),
      makeNode('t', 'Tabs', { tabs: [{ title: 'Home' }] }, {}),
    ]);
    const result = gate(root, { policy: (ir) => evaluatePolicy(compiled, ir) });
    const enforceEntries = result.trace.filter(
      (entry: TraceEntry) => entry.shadowAction === undefined && entry.ruleId.startsWith('a11y-'),
    );
    expect(enforceEntries).toEqual([]);
    expect(result.verdict).toBe('pass');
  });
});

describe('whitespace-only accessibility names are not declarations', () => {
  const doc: PolicyDocument = {
    baseline: [
      { id: 'name', check: 'interactive-name', severity: 'warn', action: 'requireApproval', message: 'no name' },
      { id: 'alt', check: 'image-alt', severity: 'warn', action: 'requireApproval', message: 'no alt' },
      { id: 'label', check: 'field-label', severity: 'warn', action: 'requireApproval', message: 'no label' },
      { id: 'media', check: 'media-description', severity: 'warn', action: 'requireApproval', message: 'no media alt' },
      { id: 'lang', check: 'has-lang', severity: 'warn', action: 'requireApproval', message: 'no lang' },
    ],
  };

  it('fires on blank text, alt, label, media title/path and lang declarations', () => {
    const root = makeNode('r', 'Column', { lang: '   ' }, {
      content: [
        makeNode('button', 'Button', { text: '   ', action: { event: { name: 'go' } } }, {}),
        makeNode('buttonLabel', 'Button', { action: { event: { name: 'go' } }, accessibility: { label: '   ' } }, {}),
        makeNode('image', 'Image', { alt: '   ' }, {}),
        makeNode('field', 'TextField', { label: '   ' }, {}),
        makeNode('chart', 'Chart', { title: '   ' }, {}),
        makeNode('map', 'GoogleMap', { description: { '@path': '   ' } }, {}),
      ],
    });
    const entries = evaluatePolicy(compilePolicy(doc), root).entries;
    expect(entries.map((entry) => [entry.ruleId, entry.nodePath])).toEqual([
      ['lang', '<root>'],
      ['name', '<root>/slots.content[0]'],
      ['name', '<root>/slots.content[1]'],
      ['alt', '<root>/slots.content[2]'],
      ['label', '<root>/slots.content[3]'],
      ['media', '<root>/slots.content[4]'],
      ['media', '<root>/slots.content[5]'],
    ]);
  });

  it('does not treat whitespace-only slot text as an accessible name', () => {
    const root = makeNode('r', 'Column', { lang: 'en' }, {
      content: [
        makeNode('button', 'Button', { action: { event: { name: 'go' } } }, { child: [text('blank', '   ')] }),
      ],
    });
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries.map((entry) => entry.ruleId)).toEqual(['name']);
  });
});

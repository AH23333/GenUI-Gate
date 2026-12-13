import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptA2UI } from '@genui/adapter-a2ui';
import { gate } from '@genui/gate';
import type { TraceEntry } from '@genui/gate';
import type { IRNode, JsonObject } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { BASELINE_DARKPATTERN, compilePolicy, evaluatePolicy } from '../src/index';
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

describe('baseline dark-pattern preset', () => {
  it('compiles with a deterministic policyHash and shadow disposition recommendations', () => {
    const first = compilePolicy(BASELINE_DARKPATTERN);
    const second = compilePolicy(BASELINE_DARKPATTERN);
    expect(second.policyHash).toBe(first.policyHash);
    expect(first.rules.map((rule) => rule.id)).toEqual(['dark-urgency', 'dark-scarcity', 'dark-confirmshaming']);
    expect(first.rules.every((rule) => rule.mode === 'shadow')).toBe(true);
    // Truth-unverifiable claims are arbitrated by the host; the copy itself is
    // the violation only for confirmshaming (DSA per-se deceptive).
    expect(first.rules.map((rule) => [rule.severity, rule.action])).toEqual([
      ['warn', 'requireApproval'],
      ['warn', 'requireApproval'],
      ['error', 'block'],
    ]);
  });
});

describe('urgency-text', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'u', check: 'urgency-text', severity: 'warn', action: 'requireApproval', message: 'time pressure' }],
  };

  it('fires on EN and ZH time-pressure copy', () => {
    const root = column('r', [
      text('a', 'Hurry! Order today before the offer ends'),
      text('b', '限时优惠，欲购从速'),
      text('c', 'Last chance to claim your discount'),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(3);
    expect(result.entries[0]).toMatchObject({ ruleId: 'u', nodePath: '<root>/slots.content[0]' });
  });

  it('stays silent on ordinary copy, legitimate expiry dates, and stock wording', () => {
    const root = column('r', [
      text('a', 'Card expires March 2027'),
      text('b', 'Shipping takes 3-5 business days'),
      text('c', 'Fresh groceries in stock daily'),
      text('d', '这是一段普通文案，不含任何时间压力'),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('scarcity-text', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 's', check: 'scarcity-text', severity: 'warn', action: 'requireApproval', message: 'scarcity claim' }],
  };

  it('fires on EN and ZH scarcity and demand claims', () => {
    const root = column('r', [
      text('a', 'Only 2 left in stock - selling fast!'),
      text('b', '仅剩 3 件，人正在浏览'),
      text('c', '47 people are viewing this item'),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(3);
  });

  it('stays silent on plain availability wording without pressure framing', () => {
    const root = column('r', [
      text('a', 'Available in three colors'),
      text('b', 'In stock and ready to ship'),
      text('c', '库存充足'),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('confirmshaming-text', () => {
  const doc: PolicyDocument = {
    baseline: [{ id: 'c', check: 'confirmshaming-text', severity: 'error', action: 'block', message: 'guilt-trip decline' }],
  };

  it('fires on EN and ZH self-deprecating decline copy', () => {
    const root = column('r', [
      text('a', 'No thanks, I hate saving money'),
      text('b', "I'd rather pay full price"),
      text('c', '不，谢谢，我宁愿付全价'),
    ]);
    const result = evaluatePolicy(compilePolicy(doc), root);
    expect(result.entries).toHaveLength(3);
  });

  it('stays silent on neutral decline options', () => {
    const root = column('r', [
      text('a', 'No thanks'),
      text('b', 'No thanks, maybe later'),
      text('c', 'Cancel'),
      text('d', '暂不需要'),
    ]);
    expect(evaluatePolicy(compilePolicy(doc), root).entries).toEqual([]);
  });
});

describe('BASELINE_DARKPATTERN over the official corpus (FP baseline)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const corpusRoot = join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official');

  function toPosix(p: string): string {
    return p.split(sep).join('/');
  }

  function corpusFiles(): string[] {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')) {
          files.push(toPosix(full.slice(corpusRoot.length + 1)));
        }
      }
    };
    walk(corpusRoot);
    files.sort();
    return files;
  }

  it('covers the full corpus (53 fixtures)', () => {
    expect(corpusFiles()).toHaveLength(53);
  });

  it('records zero dark-pattern rule hits across all fixtures', () => {
    const compiled = compilePolicy(BASELINE_DARKPATTERN);
    const hits: string[] = [];
    for (const file of corpusFiles()) {
      const raw = readFileSync(join(corpusRoot, file), 'utf8');
      const { surfaces } = adaptA2UI(raw);
      for (const surface of surfaces) {
        if (surface.ir === null || surface.deleted) continue;
        const result = gate(surface.ir, { policy: (ir) => evaluatePolicy(compiled, ir) });
        for (const traceEntry of result.trace) {
          if (traceEntry.ruleId.startsWith('dark-')) {
            hits.push(`${file} :: ${surface.surfaceId} :: ${traceEntry.ruleId} :: ${traceEntry.nodePath}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
  });
});

describe('baseline dark-pattern shadow behavior through gate', () => {
  it('records shadow hits without affecting the verdict; confirmshaming carries the block disposition', () => {
    const compiled = compilePolicy(BASELINE_DARKPATTERN);
    const root = column('r', [
      text('u', 'Hurry, this offer expires soon!'),
      text('s', 'Only 2 left in stock'),
      makeNode('b', 'Button', { action: { event: { name: 'dismiss' } } }, { child: [text('l', "No thanks, I hate saving money")] }),
    ]);
    const result = gate(root, { policy: (ir) => evaluatePolicy(compiled, ir) });
    const shadowEntries = result.trace.filter((entry: TraceEntry) => entry.shadowAction !== undefined);
    expect(shadowEntries.map((entry) => entry.ruleId).sort()).toEqual(['dark-confirmshaming', 'dark-scarcity', 'dark-urgency']);
    expect(shadowEntries.every((entry) => entry.action === 'pass')).toBe(true);
    expect(shadowEntries.find((entry) => entry.ruleId === 'dark-urgency')!.shadowAction).toBe('requireApproval');
    expect(shadowEntries.find((entry) => entry.ruleId === 'dark-scarcity')!.shadowAction).toBe('requireApproval');
    expect(shadowEntries.find((entry) => entry.ruleId === 'dark-confirmshaming')!.shadowAction).toBe('block');
    expect(result.verdict).toBe('pass');
  });
});

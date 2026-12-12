import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptA2UI } from '@genui/adapter-a2ui';
import { gate } from '@genui/gate';
import { describe, expect, it } from 'vitest';
import { BASELINE_SECURITY, compilePolicy, evaluatePolicy } from '../src/index';

/**
 * 安全面规则的官方语料 FP 基线（金标护栏的一部分）：
 * BASELINE_SECURITY 的三条规则在 53 份官方语料上必须零命中。
 * 命中数就是误报测量值——shadow 语义（v2 §7.3）的验收线。
 * 语料扩充（53 变化）会令计数断言失败，强制重新校准模式表 [假设，P0 校准点]。
 */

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

describe('BASELINE_SECURITY over the official corpus (FP baseline)', () => {
  it('covers the full corpus (53 fixtures)', () => {
    expect(corpusFiles()).toHaveLength(53);
  });

  it('records zero security rule hits across all fixtures', () => {
    const compiled = compilePolicy(BASELINE_SECURITY);
    const hits: string[] = [];
    for (const file of corpusFiles()) {
      const raw = readFileSync(join(corpusRoot, file), 'utf8');
      const { surfaces } = adaptA2UI(raw);
      for (const surface of surfaces) {
        if (surface.ir === null || surface.deleted) continue;
        const result = gate(surface.ir, { policy: (ir) => evaluatePolicy(compiled, ir) });
        for (const traceEntry of result.trace) {
          if (traceEntry.ruleId.startsWith('sec-')) {
            hits.push(`${file} :: ${surface.surfaceId} :: ${traceEntry.ruleId} :: ${traceEntry.nodePath}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
  });
});

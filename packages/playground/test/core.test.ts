import { describe, expect, it } from 'vitest';
import { EXAMPLES } from '../src/examples';
import {
  MAX_INPUT_BYTES,
  POLICY_PRESETS,
  playgroundHtmlReport,
  runPlaygroundAudit,
} from '../src/core';

const byId = (id: string): string => {
  const example = EXAMPLES.find((candidate) => candidate.id === id);
  if (example === undefined) throw new Error(`missing example "${id}"`);
  return example.spec;
};

describe('playground core: audit over builtin examples', () => {
  it('passing spec exits 0 and reports PASS (a11y shadow preset, zero hits)', () => {
    const result = runPlaygroundAudit(byId('pass'), 'a11y', 'text');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Overall: PASS');
    expect(result.output).toContain('Policy: 15 rules (policyHash ');
    expect(result.output).toContain('Rule violations: none');
  });

  it('blocked example exits 2 with the limits.tree-depth hit', () => {
    const result = runPlaygroundAudit(byId('blocked'), 'none', 'text');
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('Overall: BLOCK');
    expect(result.output).toContain('limits.tree-depth');
    expect(result.output).toContain('Verdict: block');
  });

  it('dark-pattern preset records shadow hits without blocking (v2 §7.3)', () => {
    const result = runPlaygroundAudit(byId('dark-pattern'), 'dark-pattern', 'text');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Overall: PASS');
    expect(result.output).toContain('dark-urgency');
    expect(result.output).toContain('[shadow -> ');
  });

  it('security preset records the prompt-injection shadow hit', () => {
    const result = runPlaygroundAudit(byId('security'), 'security', 'text');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('sec-prompt-injection-text');
    expect(result.output).toContain('[shadow -> ');
  });

  it('a11y preset on the security example records the field/label-free shadow hits it actually has', () => {
    // The security example has no interactive/form/image nodes: a11y preset
    // must still pass and never invent hits (deterministic zero-hit shadow).
    const result = runPlaygroundAudit(byId('security'), 'a11y', 'text');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Rule violations: none');
  });

  it('JSON format output parses and carries the deterministic input hash', () => {
    const result = runPlaygroundAudit(byId('pass'), 'a11y', 'json');
    const parsed = JSON.parse(result.output) as { inputSha256: string; policy?: { policyHash: string } };
    expect(typeof parsed.inputSha256).toBe('string');
    expect(parsed.inputSha256).toHaveLength(64);
    expect(parsed.policy?.policyHash).toHaveLength(64);
  });

  it('empty input fails closed to exit 2 (no surfaces)', () => {
    const result = runPlaygroundAudit('', 'none', 'text');
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('Overall: BLOCK');
    expect(result.output).toContain('no surfaces');
  });

  it('inputs over the 16 MiB ceiling are rejected with exit 1, at the ceiling they are not', () => {
    const over = runPlaygroundAudit(`${'x'.repeat(MAX_INPUT_BYTES)}x`, 'none', 'text');
    expect(over.exitCode).toBe(1);
    expect(over.output).toContain('exceeding the input limit');

    const at = runPlaygroundAudit('x'.repeat(MAX_INPUT_BYTES), 'none', 'text');
    // Exactly at the ceiling the input is audited (then blocked as a parse error),
    // proving the boundary is > not >=.
    expect(at.exitCode).not.toBe(1);
    expect(at.exitCode).toBe(2);
  }, 30_000);

  it('a UTF-8 BOM prefixed spec still audits cleanly (KAN-055 regression)', () => {
    const bom = `﻿${byId('pass')}`;
    const result = runPlaygroundAudit(bom, 'a11y', 'text');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Overall: PASS');
  });

  it('is deterministic across every preset and format (x50)', () => {
    const formats = ['text', 'json'] as const;
    const presets = POLICY_PRESETS.map((preset) => preset.id);
    for (let i = 0; i < 50; i++) {
      const preset = presets[i % presets.length]!;
      const format = formats[i % 2]!;
      const first = runPlaygroundAudit(byId('dark-pattern'), preset, format);
      const second = runPlaygroundAudit(byId('dark-pattern'), preset, format);
      expect(second.output).toBe(first.output);
      expect(second.exitCode).toBe(first.exitCode);
    }
  });

  it('policy presets form a closed, unique set matching the CLI packs', () => {
    expect(POLICY_PRESETS.map((preset) => preset.id)).toEqual([
      'none',
      'a11y',
      'security',
      'dark-pattern',
    ]);
    const labels = new Set(POLICY_PRESETS.map((preset) => preset.label));
    expect(labels.size).toBe(POLICY_PRESETS.length);
  });

  it('rejects unknown presets instead of compiling a prototype-chain value (__proto__ fail-closed)', () => {
    for (const preset of ['__proto__', 'constructor', 'toString', 'bogus', '', undefined, null, 42]) {
      expect(() => runPlaygroundAudit(byId('pass'), preset as never, 'text')).toThrow(RangeError);
      expect(() => playgroundHtmlReport(byId('pass'), preset as never)).toThrow(RangeError);
    }
  });

  it('rejects unknown presets even when the input is over the size ceiling', () => {
    const over = `${'x'.repeat(MAX_INPUT_BYTES)}x`;
    for (const preset of ['bogus', '__proto__', 'constructor', undefined, 42]) {
      expect(() => runPlaygroundAudit(over, preset as never, 'text')).toThrow(/unknown policy preset/);
      expect(() => playgroundHtmlReport(over, preset as never)).toThrow(/unknown policy preset/);
    }
  });

  it('rejects unknown output formats instead of silently falling back to text', () => {
    for (const format of ['html', 'JSON', '', undefined, null, 42]) {
      expect(() => runPlaygroundAudit(byId('pass'), 'none', format as never)).toThrow(RangeError);
    }
    expect(runPlaygroundAudit(byId('pass'), 'none', 'json').output.startsWith('{')).toBe(true);
  });

  it('rejects non-string rawInput and hostile preset coercion without running toString', () => {
    let reads = 0;
    const hostileInput = {
      toString() {
        reads += 1;
        return 'x';
      },
      valueOf() {
        reads += 1;
        return 'x';
      },
    };
    expect(() => runPlaygroundAudit(hostileInput as never, 'none', 'text')).toThrow(RangeError);
    expect(() => runPlaygroundAudit(hostileInput as never, 'a11y', 'json')).toThrow(RangeError);
    expect(() => playgroundHtmlReport(hostileInput as never, 'none')).toThrow(RangeError);
    const hostilePreset = {
      toString() {
        reads += 1;
        return 'bogus';
      },
      valueOf() {
        reads += 1;
        return 'bogus';
      },
    };
    expect(() => runPlaygroundAudit(byId('pass'), hostilePreset as never, 'text')).toThrow(RangeError);
    expect(() => playgroundHtmlReport(byId('pass'), hostilePreset as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });
});

describe('playground core: single-file HTML report export', () => {
  it('renders the self-contained HTML report with the shared deterministic identity', () => {
    const result = playgroundHtmlReport(byId('pass'), 'a11y');
    expect(result.exitCode).toBe(0);
    expect(result.html).not.toBeNull();
    expect(result.html!.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(result.html).toContain('playground-pass');
    // Same audit, same identity: the IR hash from the text report appears in the HTML.
    const text = runPlaygroundAudit(byId('pass'), 'a11y', 'text');
    const hash = /IR hash: ([0-9a-f]{64})/.exec(text.output)?.[1];
    expect(hash).toBeDefined();
    expect(result.html).toContain(hash!);
  });

  it('is deterministic (x10)', () => {
    const first = playgroundHtmlReport(byId('dark-pattern'), 'dark-pattern');
    for (let i = 0; i < 10; i++) {
      const again = playgroundHtmlReport(byId('dark-pattern'), 'dark-pattern');
      expect(again.html).toBe(first.html);
      expect(again.exitCode).toBe(first.exitCode);
    }
  });

  it('blocked audits still export their report (exit 2 parity with the CLI)', () => {
    const result = playgroundHtmlReport(byId('blocked'), 'none');
    expect(result.exitCode).toBe(2);
    expect(result.html).not.toBeNull();
    expect(result.html).toContain('limits.tree-depth');
    expect(result.html).toContain('BLOCK');
  });

  it('inputs over the 16 MiB ceiling export nothing (exit 1, CLI parity)', () => {
    const result = playgroundHtmlReport(`${'x'.repeat(MAX_INPUT_BYTES)}x`, 'none');
    expect(result.exitCode).toBe(1);
    expect(result.html).toBeNull();
  });
});

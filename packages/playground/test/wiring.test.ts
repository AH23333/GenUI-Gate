// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { EXAMPLES } from '../src/examples';
import { POLICY_PRESETS } from '../src/core';
import { wirePlayground } from '../src/wiring';

/**
 * DOM wiring tests against the REAL index.html skeleton: the markup is read
 * from disk (script tag stripped - jsdom must not fetch anything), injected,
 * then wired. Exercises the shipped page, not a re-implementation.
 */

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadPageMarkup(): void {
  const raw = readFileSync(join(packageRoot, 'index.html'), 'utf-8');
  const stripped = raw.replace(/<script[\s\S]*?<\/script>/g, '');
  document.documentElement.innerHTML = stripped;
}

function click(testid: string): void {
  const element =
    document.querySelector(`[data-testid="${testid}"]`) ??
    document.querySelector(`[data-example="${testid}"]`);
  if (element === null) throw new Error(`missing hook "${testid}"`);
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

beforeEach(() => {
  document.documentElement.innerHTML = '';
  loadPageMarkup();
  wirePlayground(document);
});

describe('playground wiring against the real index.html', () => {
  it('populates the policy select from the core preset list (single source of truth)', () => {
    const select = document.querySelector('[data-testid="policy-select"]') as HTMLSelectElement;
    const options = Array.from(select.options);
    expect(options.map((option) => option.value)).toEqual(POLICY_PRESETS.map((preset) => preset.id));
    expect(options.map((option) => option.textContent)).toEqual(POLICY_PRESETS.map((preset) => preset.label));
  });

  it('renders one example button per builtin example', () => {
    const buttons = Array.from(document.querySelectorAll('[data-example]')) as HTMLButtonElement[];
    expect(buttons.map((button) => button.dataset.example)).toEqual(EXAMPLES.map((example) => example.id));
  });

  it('auditing the empty textarea fails closed to BLOCK (exit 2)', () => {
    click('audit-button');
    const verdict = document.querySelector('[data-testid="verdict-line"]') as HTMLElement;
    expect(verdict.textContent).toBe('BLOCK (exit 2)');
    expect(verdict.dataset.exit).toBe('2');
    expect(document.querySelector('[data-testid="report-output"]')!.textContent).toContain('Overall: BLOCK');
  });

  it('loading the passing example fills the spec, selects its preset, and audits to PASS', () => {
    click('pass');
    const input = document.querySelector('[data-testid="spec-input"]') as HTMLTextAreaElement;
    expect(input.value).toBe(EXAMPLES.find((example) => example.id === 'pass')!.spec);
    const policySelect = document.querySelector('[data-testid="policy-select"]') as HTMLSelectElement;
    expect(policySelect.value).toBe('a11y');
    expect(document.querySelector('[data-testid="verdict-line"]')!.textContent).toBe('PASS (exit 0)');
  });

  it('loading the blocked example renders the deep-chain BLOCK report', () => {
    click('blocked');
    expect(document.querySelector('[data-testid="verdict-line"]')!.textContent).toBe('BLOCK (exit 2)');
    const output = document.querySelector('[data-testid="report-output"]')!.textContent ?? '';
    expect(output).toContain('limits.tree-depth');
  });

  it('the dark-pattern example runs its preset and shows shadow hits without blocking', () => {
    click('dark-pattern');
    expect(document.querySelector('[data-testid="verdict-line"]')!.textContent).toBe('PASS (exit 0)');
    const output = document.querySelector('[data-testid="report-output"]')!.textContent ?? '';
    expect(output).toContain('dark-urgency');
    expect(output).toContain('[shadow -> ');
  });

  it('switching output to JSON renders a parseable JSON report', () => {
    click('pass');
    const formatSelect = document.querySelector('[data-testid="format-select"]') as HTMLSelectElement;
    formatSelect.value = 'json';
    click('audit-button');
    const output = document.querySelector('[data-testid="report-output"]')!.textContent ?? '';
    const parsed = JSON.parse(output) as { inputSha256: string };
    expect(parsed.inputSha256).toHaveLength(64);
  });

  it('re-auditing the same input is byte-identical (x10)', () => {
    click('dark-pattern');
    const first = document.querySelector('[data-testid="report-output"]')!.textContent;
    for (let i = 0; i < 10; i++) {
      click('audit-button');
    }
    expect(document.querySelector('[data-testid="report-output"]')!.textContent).toBe(first);
  });

  it('fails loud when a required DOM hook is missing', () => {
    document.documentElement.innerHTML = '<main></main>';
    expect(() => wirePlayground(document)).toThrow('required DOM hook "spec-input" missing');
  });
});

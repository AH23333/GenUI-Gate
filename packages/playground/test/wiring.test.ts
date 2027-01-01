// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXAMPLES } from '../src/examples';
import { POLICY_PRESETS } from '../src/core';
import { wirePlayground } from '../src/wiring';

/**
 * DOM wiring tests against the REAL index.html skeleton: the markup is read
 * from disk (script tag stripped - jsdom must not fetch anything), injected,
 * then wired. Exercises the shipped page, not a re-implementation.
 */

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// jsdom ships neither createObjectURL nor revokeObjectURL; capture the
// pristine (missing) state once so stubs can be restored after each test.
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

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

  it('re-wiring the same skeleton is idempotent instead of duplicating options and buttons', () => {
    wirePlayground(document);
    const select = document.querySelector('[data-testid="policy-select"]') as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual(
      POLICY_PRESETS.map((preset) => preset.id),
    );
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

describe('playground wiring: HTML report download', () => {
  const created: Blob[] = [];
  const revoked: string[] = [];

  function stubObjectUrls(): void {
    URL.createObjectURL = (blob: Blob): string => {
      created.push(blob);
      return 'blob:playground-test';
    };
    URL.revokeObjectURL = (url: string): void => {
      revoked.push(url);
    };
  }

  /**
   * Track anchor clicks at the document level. Non-anchor clicks (buttons)
   * are ignored; anchor clicks are default-prevented so jsdom's
   * not-implemented navigation never fires.
   */
  function trackAnchorClicks(): { downloads: { href: string; download: string }[]; detach: () => void } {
    const downloads: { href: string; download: string }[] = [];
    const onClick = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLAnchorElement)) return;
      event.preventDefault();
      downloads.push({ href: target.getAttribute('href') ?? '', download: target.download });
    };
    document.addEventListener('click', onClick);
    return { downloads, detach: () => document.removeEventListener('click', onClick) };
  }

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    created.length = 0;
    revoked.length = 0;
  });

  it('downloads a Blob of the CLI-parity HTML report via createObjectURL', async () => {
    stubObjectUrls();
    const tracker = trackAnchorClicks();
    try {
      click('pass');
      click('download-html-button');
    } finally {
      tracker.detach();
    }
    expect(created).toHaveLength(1);
    expect(revoked).toEqual(['blob:playground-test']);
    expect(tracker.downloads).toEqual([
      { href: 'blob:playground-test', download: 'genui-audit-report.html' },
    ]);
    // jsdom's Blob predates .text(); read it through FileReader instead.
    const html = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (): void => resolve(reader.result as string);
      reader.onerror = (): void => reject(new Error('FileReader failed'));
      reader.readAsText(created[0]!);
    });
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('playground-pass');
  });

  it('re-wiring the same document does not double-register download listeners', () => {
    wirePlayground(document);
    stubObjectUrls();
    const tracker = trackAnchorClicks();
    try {
      click('pass');
      click('download-html-button');
    } finally {
      tracker.detach();
    }
    expect(created).toHaveLength(1);
    expect(tracker.downloads).toHaveLength(1);
  });

  it('exports the blocked report too, leaving the audit verdict untouched', () => {
    stubObjectUrls();
    const tracker = trackAnchorClicks();
    try {
      click('blocked');
      click('download-html-button');
    } finally {
      tracker.detach();
    }
    expect(created).toHaveLength(1);
    expect(tracker.downloads).toHaveLength(1);
    expect(document.querySelector('[data-testid="verdict-line"]')!.textContent).toBe('BLOCK (exit 2)');
  });

  it('fails closed to INTERNAL ERROR when the download API is missing (pristine jsdom)', () => {
    click('pass');
    click('download-html-button');
    const verdict = document.querySelector('[data-testid="verdict-line"]') as HTMLElement;
    expect(verdict.textContent).toBe('INTERNAL ERROR');
    expect(verdict.dataset.exit).toBe('error');
    expect(document.querySelector('[data-testid="report-output"]')!.textContent).toContain('playground: internal error');
  });
});

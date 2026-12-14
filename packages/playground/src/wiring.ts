import { EXAMPLES } from './examples';
import { POLICY_PRESETS, runPlaygroundAudit } from './core';
import type { OutputFormat, PolicyPresetId } from './core';

/**
 * DOM wiring for the static playground page. All hooks are data-testid
 * attributes; the policy <select> options and example buttons are generated
 * from core data (single source of truth - index.html holds only skeleton).
 * Zero network: no fetch, no XHR, no dynamic imports, ever.
 */

function required<T extends Element>(doc: Document, testid: string): T {
  const element = doc.querySelector(`[data-testid="${testid}"]`);
  if (element === null) {
    throw new Error(`playground: required DOM hook "${testid}" missing`);
  }
  return element as T;
}

function verdictText(exitCode: 0 | 1 | 2): string {
  if (exitCode === 0) return 'PASS (exit 0)';
  if (exitCode === 1) return 'INPUT REJECTED (exit 1)';
  return 'BLOCK (exit 2)';
}

export function wirePlayground(doc: Document): void {
  const input = required<HTMLTextAreaElement>(doc, 'spec-input');
  const policySelect = required<HTMLSelectElement>(doc, 'policy-select');
  const formatSelect = required<HTMLSelectElement>(doc, 'format-select');
  const auditButton = required<HTMLButtonElement>(doc, 'audit-button');
  const verdictLine = required<HTMLElement>(doc, 'verdict-line');
  const reportOutput = required<HTMLElement>(doc, 'report-output');
  const examplesRow = required<HTMLElement>(doc, 'examples-row');

  for (const preset of POLICY_PRESETS) {
    const option = doc.createElement('option');
    option.value = preset.id;
    option.textContent = preset.label;
    policySelect.appendChild(option);
  }

  function runAudit(): void {
    try {
      const result = runPlaygroundAudit(
        input.value,
        policySelect.value as PolicyPresetId,
        formatSelect.value as OutputFormat,
      );
      verdictLine.textContent = verdictText(result.exitCode);
      verdictLine.dataset.exit = String(result.exitCode);
      reportOutput.textContent = result.output;
    } catch (error) {
      // Fail-closed surface: an internal error must never blank the page.
      verdictLine.textContent = 'INTERNAL ERROR';
      verdictLine.dataset.exit = 'error';
      reportOutput.textContent = `playground: internal error — ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  for (const example of EXAMPLES) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.dataset.example = example.id;
    button.textContent = example.label;
    button.addEventListener('click', () => {
      input.value = example.spec;
      policySelect.value = example.policy;
      runAudit();
    });
    examplesRow.appendChild(button);
  }

  auditButton.addEventListener('click', runAudit);
}

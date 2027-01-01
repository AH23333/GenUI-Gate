import { EXAMPLES } from './examples';
import { MAX_INPUT_BYTES, POLICY_PRESETS, playgroundHtmlReport, runPlaygroundAudit } from './core';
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
  const downloadButton = required<HTMLButtonElement>(doc, 'download-html-button');
  const verdictLine = required<HTMLElement>(doc, 'verdict-line');
  const reportOutput = required<HTMLElement>(doc, 'report-output');
  const examplesRow = required<HTMLElement>(doc, 'examples-row');
  if (examplesRow.hasAttribute('data-playground-wired')) return;
  examplesRow.setAttribute('data-playground-wired', 'true');

  for (const preset of POLICY_PRESETS) {
    const option = doc.createElement('option');
    option.value = preset.id;
    option.textContent = preset.label;
    policySelect.appendChild(option);
  }

  function showInternalError(error: unknown): void {
    verdictLine.textContent = 'INTERNAL ERROR';
    verdictLine.dataset.exit = 'error';
    reportOutput.textContent = `playground: internal error — ${error instanceof Error ? error.message : String(error)}`;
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
      showInternalError(error);
    }
  }

  /**
   * Export the current spec + preset as a single self-contained HTML report
   * (byte-identical to `genui-audit --html`). Re-runs the audit on click:
   * determinism makes caching unnecessary. Rejected inputs (> 16 MiB) export
   * nothing, exactly like the CLI never writes a file on exit 1.
   */
  function downloadHtmlReport(): void {
    try {
      const result = playgroundHtmlReport(input.value, policySelect.value as PolicyPresetId);
      if (result.html === null) {
        verdictLine.textContent = 'INPUT REJECTED (exit 1)';
        verdictLine.dataset.exit = '1';
        reportOutput.textContent =
          `genui-audit: input exceeds the ${MAX_INPUT_BYTES} byte limit — no HTML report written\n`;
        return;
      }
      const blob = new Blob([result.html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.href = url;
      anchor.download = 'genui-audit-report.html';
      doc.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      // Fail-closed surface: a missing download API must never blank the page.
      showInternalError(error);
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
  downloadButton.addEventListener('click', downloadHtmlReport);
}

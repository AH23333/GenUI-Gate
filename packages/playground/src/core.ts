import { audit, auditExitCode } from '../../audit/src/analyze';
import { renderJson, renderText } from '../../audit/src/report';
import { renderHtml } from '../../audit/src/html';
import type { AuditReport } from '../../audit/src/types';
import {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
  evaluatePolicy,
} from '@genui/policy';
import type { PolicyDocument } from '@genui/policy';

/**
 * Playground core: A2UI spec text -> deterministic audit report, entirely
 * in-process (browser or node). Pure string in / string out - the DOM lives
 * in wiring.ts. Same 16 MiB input ceiling as the CLI (fail-closed parity).
 */

export const MAX_INPUT_BYTES = 16 * 1024 * 1024;

export type PolicyPresetId = 'none' | 'a11y' | 'security' | 'dark-pattern';
export type OutputFormat = 'text' | 'json';

export interface PolicyPreset {
  id: PolicyPresetId;
  label: string;
  description: string;
}

export const POLICY_PRESETS: readonly PolicyPreset[] = [
  {
    id: 'none',
    label: 'None (limits only)',
    description: 'tree depth, prop size, budgets, list length - no policy pack',
  },
  {
    id: 'a11y',
    label: 'a11y baseline (11 shadow · 4 enforce)',
    description:
      'headings, landmarks, document lang, focus, image-alt, media alt, names, labels (shadow) + focus hijack and broken slider/choice/tabs controls (enforce, block)',
  },
  {
    id: 'security',
    label: 'security (shadow)',
    description: 'prompt injection (text/action) + cloaked text',
  },
  {
    id: 'dark-pattern',
    label: 'dark-pattern (shadow)',
    description: 'fake urgency, fake scarcity, confirmshaming (DSA/FTC)',
  },
];

const BUILTIN_POLICIES: Record<Exclude<PolicyPresetId, 'none'>, PolicyDocument> = {
  a11y: BASELINE_A11Y,
  security: BASELINE_SECURITY,
  'dark-pattern': BASELINE_DARKPATTERN,
};

/**
 * Run the gate over `rawInput` under a builtin preset.
 *
 * Builtin policy packs are shadow-first exactly like the CLI `--policy`
 * presets: annotation-dependent hits are recorded into the report without
 * changing the verdict, while the a11y pack's four structural-contradiction
 * rules enforce and can block (v2 §7.3). Builtin documents compile by
 * construction (locked by the policy package tests) - no fail-closed path is
 * needed here.
 */
function auditWithPreset(rawInput: string, preset: PolicyPresetId): AuditReport {
  assertPreset(preset);
  if (preset === 'none') {
    return audit(rawInput);
  }
  const compiled = compilePolicy(BUILTIN_POLICIES[preset]);
  return audit(rawInput, {
    policy: (ir) => evaluatePolicy(compiled, ir),
    policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
  });
}

function assertPreset(preset: unknown): asserts preset is PolicyPresetId {
  if (preset === 'none') return;
  // Own-property guard: 'constructor'/'toString' fail inside compilePolicy, but
  // '__proto__' resolves to Object.prototype and would silently compile an empty policy
  // (ruleCount 0) instead of rejecting the unknown preset.
  if (typeof preset !== 'string' || !Object.hasOwn(BUILTIN_POLICIES, preset)) {
    const label = typeof preset === 'string' ? `"${preset}"` : typeof preset;
    throw new RangeError(`unknown policy preset ${label}`);
  }
}

export interface PlaygroundResult {
  /** Rendered report (text or JSON, trailing newline included). */
  output: string;
  /** CLI-parity exit code: 0 pass, 1 input rejected, 2 audit blocked. */
  exitCode: 0 | 1 | 2;
}

function assertRawInput(rawInput: unknown): asserts rawInput is string {
  if (typeof rawInput !== 'string') {
    throw new RangeError('rawInput must be a string');
  }
}

function assertFormat(format: unknown): asserts format is OutputFormat {
  if (format !== 'text' && format !== 'json') {
    const label = typeof format === 'string' ? `"${format}"` : typeof format;
    throw new RangeError(`unknown output format ${label}`);
  }
}

/**
 * Run the gate over `rawInput` and render the report.
 */
export function runPlaygroundAudit(
  rawInput: string,
  preset: PolicyPresetId,
  format: OutputFormat,
): PlaygroundResult {
  assertRawInput(rawInput);
  assertFormat(format);
  assertPreset(preset);
  const inputBytes = new TextEncoder().encode(rawInput).length;
  if (inputBytes > MAX_INPUT_BYTES) {
    return {
      output:
        `genui-audit: input is ${inputBytes} bytes, exceeding the input limit ` +
        `of ${MAX_INPUT_BYTES} bytes\n`,
      exitCode: 1,
    };
  }
  const report = auditWithPreset(rawInput, preset);
  return { output: format === 'json' ? renderJson(report) : renderText(report), exitCode: auditExitCode(report) };
}

export interface PlaygroundHtmlResult {
  /**
   * Self-contained HTML report - byte-identical to what `genui-audit --html`
   * writes for the same input and preset. Null when the input was rejected
   * (over the 16 MiB ceiling), matching the CLI's "nothing written on
   * exit 1" behavior. Blocked audits (exit 2) still export their report.
   */
  html: string | null;
  /** CLI-parity exit code: 0 pass, 1 input rejected, 2 audit blocked. */
  exitCode: 0 | 1 | 2;
}

/**
 * Render the same audit as a single self-contained HTML report: the exact
 * bytes the CLI's `--html` flag produces, exported from the browser without
 * a network round trip.
 */
export function playgroundHtmlReport(rawInput: string, preset: PolicyPresetId): PlaygroundHtmlResult {
  assertRawInput(rawInput);
  assertPreset(preset);
  const inputBytes = new TextEncoder().encode(rawInput).length;
  if (inputBytes > MAX_INPUT_BYTES) {
    return { html: null, exitCode: 1 };
  }
  const report = auditWithPreset(rawInput, preset);
  return { html: renderHtml(report), exitCode: auditExitCode(report) };
}

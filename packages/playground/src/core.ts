import { audit, auditExitCode } from '../../audit/src/analyze';
import { renderJson, renderText } from '../../audit/src/report';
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
    label: 'a11y baseline (shadow)',
    description: 'heading order, landmarks, focus, image-alt, interactive-name, field-label',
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

export interface PlaygroundResult {
  /** Rendered report (text or JSON, trailing newline included). */
  output: string;
  /** CLI-parity exit code: 0 pass, 1 input rejected, 2 audit blocked. */
  exitCode: 0 | 1 | 2;
}

/**
 * Run the gate over `rawInput` and render the report.
 *
 * Builtin policy packs run in shadow mode exactly like the CLI `--policy`
 * presets: hits are recorded into the report, the verdict never changes
 * (v2 §7.3). Builtin documents compile by construction (locked by the
 * policy package tests) - no fail-closed path is needed here.
 */
export function runPlaygroundAudit(
  rawInput: string,
  preset: PolicyPresetId,
  format: OutputFormat,
): PlaygroundResult {
  const inputBytes = new TextEncoder().encode(rawInput).length;
  if (inputBytes > MAX_INPUT_BYTES) {
    return {
      output:
        `genui-audit: input is ${inputBytes} bytes, exceeding the input limit ` +
        `of ${MAX_INPUT_BYTES} bytes\n`,
      exitCode: 1,
    };
  }
  if (preset === 'none') {
    const report = audit(rawInput);
    return { output: format === 'json' ? renderJson(report) : renderText(report), exitCode: auditExitCode(report) };
  }
  const compiled = compilePolicy(BUILTIN_POLICIES[preset]);
  const report = audit(rawInput, {
    policy: (ir) => evaluatePolicy(compiled, ir),
    policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
  });
  return { output: format === 'json' ? renderJson(report) : renderText(report), exitCode: auditExitCode(report) };
}

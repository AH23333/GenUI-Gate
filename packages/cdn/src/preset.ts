import { audit } from '../../audit/src/analyze';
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
 * Preset convenience for the CDN bundle: one call, builtin policy pack.
 * Mirrors the CLI `--policy` presets and the playground's private
 * `auditWithPreset` (shadow-first: annotation-dependent hits are recorded
 * without changing the verdict, and the a11y pack's four structural-
 * contradiction rules enforce and can block, v2 §7.3). Builtin documents
 * compile by construction (locked by the policy package tests) - no
 * fail-closed path is needed here.
 */

export type CdnPresetId = 'none' | 'a11y' | 'security' | 'dark-pattern';

const BUILTIN_POLICIES: Record<Exclude<CdnPresetId, 'none'>, PolicyDocument> = {
  a11y: BASELINE_A11Y,
  security: BASELINE_SECURITY,
  'dark-pattern': BASELINE_DARKPATTERN,
};

/** Run the one-shot audit over `rawInput` under a builtin policy pack. */
export function auditWithPreset(rawInput: string, preset: CdnPresetId): AuditReport {
  if (preset === 'none') {
    return audit(rawInput);
  }
  // Own-property guard: JS consumers (the CDN bundle has no type checker) passing a
  // prototype-chain name such as '__proto__' must be rejected, not compile Object.prototype
  // into an empty policy and silently audit without the requested pack.
  if (typeof preset !== 'string' || !Object.hasOwn(BUILTIN_POLICIES, preset)) {
    const shown =
      typeof preset === 'string'
        ? `"${preset}"`
        : preset === null
          ? 'null'
          : preset === undefined
            ? 'undefined'
            : `<${typeof preset}>`;
    throw new RangeError(`unknown policy preset ${shown}`);
  }
  const compiled = compilePolicy(BUILTIN_POLICIES[preset]);
  return audit(rawInput, {
    policy: (ir) => evaluatePolicy(compiled, ir),
    policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
  });
}

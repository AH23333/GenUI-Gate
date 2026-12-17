import { verifyAuditBundle } from '../../audit/src/attest';
import type { AuditBundleCheck } from '../../audit/src/attest';
import { audit } from '../../audit/src/analyze';
import { BASELINE_A11Y, BASELINE_DARKPATTERN, BASELINE_SECURITY, compilePolicy, evaluatePolicy } from '../../policy/src/index';
import type { CompiledPolicy } from '../../policy/src/index';
import type { PolicyPackName, VerifyToolOptions } from './server';

/**
 * Shared capability wiring (used by the stdio entry and the test suite):
 * builtin policy packs compiled once, the audit tool's policy injection,
 * and the GANP verify tool's pack-name resolution.
 */

export const POLICY_PACKS: Record<PolicyPackName, CompiledPolicy> = {
  a11y: compilePolicy(BASELINE_A11Y),
  security: compilePolicy(BASELINE_SECURITY),
  'dark-pattern': compilePolicy(BASELINE_DARKPATTERN),
};

function resolvePolicyPack(policy: unknown): CompiledPolicy {
  if (typeof policy !== 'string' || !Object.hasOwn(POLICY_PACKS, policy)) {
    const label = typeof policy === 'string' ? JSON.stringify(policy) : typeof policy;
    throw new RangeError(`unknown policy pack: ${label}`);
  }
  return POLICY_PACKS[policy as PolicyPackName];
}

export function auditWithPolicy(raw: string, policy: PolicyPackName | undefined) {
  if (policy === undefined) return audit(raw);
  const compiled = resolvePolicyPack(policy);
  return audit(raw, {
    policy: (ir) => evaluatePolicy(compiled, ir),
    policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
  });
}

/** GANP verify wiring: pack name -> compiled evaluator + provenance, then in-band verification. */
export function verifyWithPolicy(bundle: unknown, options: VerifyToolOptions): AuditBundleCheck {
  if (options.policy === undefined) {
    return verifyAuditBundle(bundle, {
      publicKeyPem: options.publicKeyPem,
      ...(options.rawSpec !== undefined ? { rawSpec: options.rawSpec } : {}),
    });
  }
  const compiled = resolvePolicyPack(options.policy);
  return verifyAuditBundle(bundle, {
    publicKeyPem: options.publicKeyPem,
    ...(options.rawSpec !== undefined ? { rawSpec: options.rawSpec } : {}),
    policy: (ir) => evaluatePolicy(compiled, ir),
    policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
  });
}

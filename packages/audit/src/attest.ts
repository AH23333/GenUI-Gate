import { isAttestation, signVerdict, verifyAttestation } from '@genui/attest';
import type { VerdictAttestation } from '@genui/attest';
import { runAudit } from './analyze';
import type { AuditRun } from './analyze';
import type { PolicyEvaluator } from '@genui/gate';
import type { AuditReport, PolicyMeta } from './types';

export const AUDIT_BUNDLE_FORMAT_VERSION = 1 as const;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** One surface's signed verdict, wrapped with the unsigned report-level metadata. */
export interface SurfaceAttestationEntry {
  surfaceId: string;
  /** Convenience mirror of attestation.irHash — the signed binding is the attestation itself. */
  irHash: string;
  attestation: VerdictAttestation;
}

/**
 * A signed audit: one ed25519 attestation per live surface that produced a
 * renderable tree. The wrapper fields (gateVersion, policyHash, inputSha256)
 * are unsigned mirrors of the signed inner fields plus the spec binding —
 * consumers verify them by re-running the audit (verifyAuditBundle with
 * rawSpec) or treat them as display metadata.
 */
export interface AuditAttestationBundle {
  formatVersion: 1;
  gateVersion: string;
  /** sha256 of the audited spec text (BOM-stripped) — matches AuditReport.inputSha256. */
  inputSha256: string;
  policyHash: string | null;
  attestations: SurfaceAttestationEntry[];
}

export interface BuildBundleOptions {
  /** Gate version to embed (opaque string; consumers display it, they do not parse it). */
  gateVersion: string;
  /** PKCS8 PEM private key — the signing capability. */
  privateKeyPem: string;
  /** 64-hex policy hash when a policy pack was active at audit time. */
  policyHash?: string;
}

export interface VerifyBundleOptions {
  /** SPKI PEM public key the signatures must verify against. */
  publicKeyPem: string;
  /** Re-run the audit against this spec text and check input binding, surface coverage and verdict reproducibility. */
  rawSpec?: string;
  /** Policy evaluator for the re-run (required with rawSpec when the bundle carries a policyHash). */
  policy?: PolicyEvaluator;
  /** Provenance of the policy pack for the re-run; policyHash must match the bundle's. */
  policyMeta?: PolicyMeta;
}

export type AuditBundleCheck =
  | {
      ok: true;
      verifiedCount: number;
      gateVersion: string;
      /** Present only when a spec was re-run (rawSpec); null otherwise. */
      inputSha256: string | null;
      /** Whether surface verdicts were re-derived and compared. */
      verdictChecked: boolean;
    }
  | {
      ok: false;
      reason:
        | 'bad-format'
        | 'bad-signature'
        | 'input-mismatch'
        | 'missing-surface'
        | 'extra-attestation'
        | 'verdict-mismatch'
        | 'policy-required'
        | 'policy-mismatch';
      message: string;
    };

/** Runtime shape guard for attestation bundles arriving from untrusted JSON. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Runtime shape guard for attestation bundles arriving from untrusted JSON. */
export function isAuditBundle(value: unknown): value is AuditAttestationBundle {
  if (!isPlainRecord(value)) return false;
  const candidate = value;
  if (candidate['formatVersion'] !== AUDIT_BUNDLE_FORMAT_VERSION) return false;
  if (typeof candidate['gateVersion'] !== 'string' || candidate['gateVersion'].length === 0) return false;
  if (typeof candidate['inputSha256'] !== 'string' || !SHA256_HEX_PATTERN.test(candidate['inputSha256'])) return false;
  if (candidate['policyHash'] !== null && (typeof candidate['policyHash'] !== 'string' || !SHA256_HEX_PATTERN.test(candidate['policyHash']))) return false;
  if (!Array.isArray(candidate['attestations'])) return false;
  for (const entry of candidate['attestations']) {
    if (!isPlainRecord(entry)) return false;
    const e = entry;
    if (typeof e['surfaceId'] !== 'string' || e['surfaceId'].length === 0) return false;
    if (typeof e['irHash'] !== 'string' || !SHA256_HEX_PATTERN.test(e['irHash'])) return false;
    if (!isAttestation(e['attestation'])) return false;
  }
  return true;
}

/**
 * Sign an audit run: one attestation per live surface with a renderable tree
 * (deleted surfaces are protocol outcomes, not rendered UI — they carry no
 * proof). Deterministic: the same run and key always produce the same bundle.
 */
export function buildAuditBundle(run: AuditRun, options: BuildBundleOptions): AuditAttestationBundle {
  const entries: SurfaceAttestationEntry[] = [];
  run.report.surfaces.forEach((surface, index) => {
    const gateResult = run.gateResults[index];
    if (surface.deleted || surface.irHash === undefined || gateResult === undefined) return;
    const attestation = signVerdict(gateResult, {
      gateVersion: options.gateVersion,
      privateKeyPem: options.privateKeyPem,
      ...(options.policyHash !== undefined ? { policyHash: options.policyHash } : {}),
    });
    entries.push({ surfaceId: surface.surfaceId, irHash: surface.irHash, attestation });
  });
  return {
    formatVersion: AUDIT_BUNDLE_FORMAT_VERSION,
    gateVersion: options.gateVersion,
    inputSha256: run.report.inputSha256,
    policyHash: options.policyHash ?? null,
    attestations: entries,
  };
}

/**
 * Verify a bundle against a re-derived audit report: input binding, per-surface
 * coverage, and verdict reproducibility (the determinism promise — the same
 * gate must yield the same verdict for the same IR).
 */
export function verifyBundleAgainstReport(
  bundle: AuditAttestationBundle,
  report: AuditReport,
): AuditBundleCheck {
  if (report.inputSha256 !== bundle.inputSha256) {
    return {
      ok: false,
      reason: 'input-mismatch',
      message: `bundle is bound to input sha256 ${bundle.inputSha256.slice(0, 12)}…, the spec hashes to ${report.inputSha256.slice(0, 12)}…`,
    };
  }
  // Multiset per irHash: two surfaces with identical trees share an irHash, and
// the bundle carries one attestation per live surface. A plain Map<string, entry>
// collapsed those duplicates and falsely reported missing-surface on verify.
  const byIrHash = new Map<string, SurfaceAttestationEntry[]>();
  for (const entry of bundle.attestations) {
    const list = byIrHash.get(entry.irHash);
    if (list === undefined) byIrHash.set(entry.irHash, [entry]);
    else list.push(entry);
  }
  let remaining = bundle.attestations.length;
  let verifiedCount = 0;
  for (const surface of report.surfaces) {
    if (surface.deleted || surface.irHash === undefined) continue;
    const candidates = byIrHash.get(surface.irHash);
    if (candidates === undefined || candidates.length === 0) {
      return {
        ok: false,
        reason: 'missing-surface',
        message: `live surface "${surface.surfaceId}" (ir ${surface.irHash.slice(0, 12)}…) has no attestation in the bundle`,
      };
    }
    const matchIndex = candidates.findIndex(
      (entry) => entry.surfaceId === surface.surfaceId && entry.attestation.verdict === surface.verdict,
    );
    if (matchIndex === -1) {
      const mislabeled = candidates.find((entry) => entry.attestation.verdict === surface.verdict);
      if (mislabeled !== undefined) {
        return {
          ok: false,
          reason: 'missing-surface',
          message: `live surface "${surface.surfaceId}" has no attestation in the bundle (found entry labeled "${mislabeled.surfaceId}")`,
        };
      }
      const entry = candidates[0]!;
      return {
        ok: false,
        reason: 'verdict-mismatch',
        message: `surface "${surface.surfaceId}": bundle attests verdict "${entry.attestation.verdict}", re-running the gate yields "${surface.verdict}"`,
      };
    }
    candidates.splice(matchIndex, 1);
    remaining -= 1;
    verifiedCount += 1;
  }
  if (remaining > 0) {
    let first: SurfaceAttestationEntry | undefined;
    for (const list of byIrHash.values()) {
      if (list.length > 0) {
        first = list[0];
        break;
      }
    }
    return {
      ok: false,
      reason: 'extra-attestation',
      message: `bundle carries ${remaining} attestation(s) not matched by the spec, first: ir ${first!.irHash.slice(0, 12)}…`,
    };
  }
  return {
    ok: true,
    verifiedCount,
    gateVersion: bundle.gateVersion,
    inputSha256: report.inputSha256,
    verdictChecked: true,
  };
}

/**
 * Verify an attestation bundle. Signature and format checks always run; with
 * rawSpec the audit is re-run and bindings + verdicts are re-derived
 * (fail-closed: a policy-signed bundle requires the policy for that check).
 */
export function verifyAuditBundle(value: unknown, options: VerifyBundleOptions): AuditBundleCheck {
  if (!isAuditBundle(value)) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed audit attestation bundle' };
  }
  for (const entry of value.attestations) {
    if (entry.irHash !== entry.attestation.irHash) {
      return {
        ok: false,
        reason: 'bad-format',
        message: `entry for surface "${entry.surfaceId}" carries ir ${entry.irHash.slice(0, 12)}… but its attestation is bound to ${entry.attestation.irHash.slice(0, 12)}…`,
      };
    }
    if (entry.attestation.gateVersion !== value.gateVersion) {
      return { ok: false, reason: 'bad-format', message: `attestation gate version does not match the bundle` };
    }
    if (entry.attestation.policyHash !== value.policyHash) {
      return { ok: false, reason: 'bad-format', message: `attestation policy hash does not match the bundle` };
    }
  }
  for (const entry of value.attestations) {
    const check = verifyAttestation(entry.attestation, options.publicKeyPem);
    if (!check.ok) {
      return { ok: false, reason: 'bad-signature', message: `surface "${entry.surfaceId}": ${check.message}` };
    }
  }
  if (options.rawSpec === undefined) {
    return {
      ok: true,
      verifiedCount: value.attestations.length,
      gateVersion: value.gateVersion,
      inputSha256: null,
      verdictChecked: false,
    };
  }
  if (value.policyHash !== null && (options.policyMeta === undefined || options.policy === undefined)) {
    return {
      ok: false,
      reason: 'policy-required',
      message: 'bundle was signed with a policy pack; pass --policy <name|file> to verify verdicts against the spec',
    };
  }
  if (value.policyHash === null && (options.policyMeta !== undefined || options.policy !== undefined)) {
    return {
      ok: false,
      reason: 'policy-mismatch',
      message: 'bundle was signed without a policy, expected one',
    };
  }
  if (options.policyMeta !== undefined && options.policyMeta.policyHash !== value.policyHash) {
    return { ok: false, reason: 'policy-mismatch', message: 'bundle was signed with a different policy' };
  }
  const run = runAudit(options.rawSpec, {
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.policyMeta !== undefined ? { policyMeta: options.policyMeta } : {}),
  });
  return verifyBundleAgainstReport(value, run.report);
}

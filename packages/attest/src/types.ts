import type { VerdictAction } from '@genui/gate';

/** ed25519 key pair for signing and verifying verdict attestations (PEM encoded). */
export interface AttestationKeyPair {
  /** SPKI PEM — distribute to consumers; enough to verify, never enough to sign. */
  publicKeyPem: string;
  /** PKCS8 PEM — the signing capability; holder can issue attestations. */
  privateKeyPem: string;
}

/** A gate verdict bound to a specific IR by an ed25519 signature. */
export interface VerdictAttestation {
  /** Structural version of the attestation format itself. */
  formatVersion: 1;
  /** Version string of the gate that produced the verdict (caller-supplied). */
  gateVersion: string;
  /** canonicalHash of the gate result's IR — the attestation is bound to exactly this IR. */
  irHash: string;
  /** The aggregated verdict action the gate returned for the IR. */
  verdict: VerdictAction;
  /** 64-hex policy hash when a policy pack was active, null otherwise. */
  policyHash: string | null;
  /** base64 ed25519 signature over the canonical signing payload (every field above, in order). */
  signature: string;
}

export interface SignVerdictOptions {
  /** Gate version to embed (opaque string; consumers display it, they do not parse it). */
  gateVersion: string;
  /** PKCS8 PEM private key — the signing capability. */
  privateKeyPem: string;
  /** Policy hash to embed when a policy pack was active (64-hex; omitted → null). */
  policyHash?: string;
}

/** Optional binding checks on top of the signature itself. */
export interface VerifyExpectation {
  /** When provided, the attestation must be bound to exactly this IR hash. */
  irHash?: string;
  /** When provided, the attestation must carry exactly this gate version. */
  gateVersion?: string;
  /** When provided (and non-null attestation), the attestation must carry this policy hash. */
  policyHash?: string | null;
}

export type AttestationCheck =
  | { ok: true; attestation: VerdictAttestation }
  | {
      ok: false;
      reason: 'bad-format' | 'bad-signature' | 'binding-mismatch';
      message: string;
    };

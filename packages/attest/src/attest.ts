import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { canonicalHash } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import type { GateResult, VerdictAction } from '@genui/gate';
import type {
  AttestationCheck,
  AttestationKeyPair,
  SignVerdictOptions,
  VerifyExpectation,
  VerdictAttestation,
} from './types';

const VERDICT_ACTIONS: readonly VerdictAction[] = ['pass', 'transform', 'requireApproval', 'block'];

export const ATTESTATION_FORMAT_VERSION = 1 as const;

/** Generate a fresh ed25519 key pair for signing/verifying attestations. */
export function generateAttestationKeyPair(): AttestationKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/**
 * The canonical byte string an ed25519 signature is made over: every signed
 * field in a fixed positional order. Positional array binding keeps the
 * payload unambiguous without depending on JSON key ordering.
 */
export function attestationSigningPayload(attestation: Omit<VerdictAttestation, 'signature'>): string {
  return JSON.stringify([
    attestation.formatVersion,
    attestation.gateVersion,
    attestation.irHash,
    attestation.verdict,
    attestation.policyHash,
  ]);
}

/**
 * Sign a gate verdict: binds (gateVersion, policyHash, irHash, verdict) with
 * the caller's ed25519 private key. The trace is deliberately NOT signed —
 * the verdict is the commitment, the trace is diagnostic material.
 * Deterministic: the same key and inputs always produce the same signature.
 */
export function signVerdict(gateResult: GateResult, options: SignVerdictOptions): VerdictAttestation {
  if (typeof options.gateVersion !== 'string' || options.gateVersion.length === 0) {
    throw new RangeError('gateVersion must be a non-empty string');
  }
  const irHash = canonicalHash(gateResult.ir as unknown as JsonValue);
  const unsigned: Omit<VerdictAttestation, 'signature'> = {
    formatVersion: ATTESTATION_FORMAT_VERSION,
    gateVersion: options.gateVersion,
    irHash,
    verdict: gateResult.verdict,
    policyHash: options.policyHash ?? null,
  };
  const payload = Buffer.from(attestationSigningPayload(unsigned), 'utf8');
  let signature: Buffer;
  try {
    const privateKey = createPrivateKey(options.privateKeyPem);
    signature = cryptoSign(null, payload, privateKey);
  } catch {
    throw new RangeError('privateKeyPem is not a parseable signing key');
  }
  return { ...unsigned, signature: signature.toString('base64') };
}

/** Runtime shape guard for attestations arriving from untrusted JSON. */
export function isAttestation(value: unknown): value is VerdictAttestation {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate['formatVersion'] === ATTESTATION_FORMAT_VERSION &&
    typeof candidate['gateVersion'] === 'string' &&
    candidate['gateVersion'].length > 0 &&
    typeof candidate['irHash'] === 'string' &&
    typeof candidate['verdict'] === 'string' &&
    VERDICT_ACTIONS.includes(candidate['verdict'] as VerdictAction) &&
    (candidate['policyHash'] === null || typeof candidate['policyHash'] === 'string') &&
    typeof candidate['signature'] === 'string' &&
    candidate['signature'].length > 0
  );
}

/**
 * Verify an attestation against a public key. Never throws for attestation
 * content: shape problems and signature problems come back in-band, like
 * inspectLedger — a broken artifact is examination material, not an error.
 * Only an unparseable public key (a caller-side bug, not an attestation
 * property) fails loud.
 */
export function verifyAttestation(value: unknown, publicKeyPem: string, expected?: VerifyExpectation): AttestationCheck {
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    throw new RangeError('publicKeyPem is not a parseable verification key');
  }
  if (!isAttestation(value)) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed verdict attestation' };
  }
  const payload = Buffer.from(attestationSigningPayload(value), 'utf8');
  // Buffer.from base64-decodes leniently; garbage flows into the verify call
  // below and comes back as bad-signature.
  const signature = Buffer.from(value.signature, 'base64');
  let valid = false;
  try {
    valid = cryptoVerify(null, payload, publicKey, signature);
  } catch {
    return { ok: false, reason: 'bad-signature', message: 'signature verification failed' };
  }
  if (!valid) {
    return { ok: false, reason: 'bad-signature', message: 'signature does not match the signing payload' };
  }
  if (expected?.irHash !== undefined && expected.irHash !== value.irHash) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `attestation is bound to ir ${value.irHash.slice(0, 12)}…, expected ${expected.irHash.slice(0, 12)}…`,
    };
  }
  if (expected?.gateVersion !== undefined && expected.gateVersion !== value.gateVersion) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `attestation carries gate version "${value.gateVersion}", expected "${expected.gateVersion}"`,
    };
  }
  if (expected?.policyHash !== undefined && expected.policyHash !== value.policyHash) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: value.policyHash === null
        ? 'attestation was signed without a policy, expected one'
        : 'attestation was signed with a different policy',
    };
  }
  return { ok: true, attestation: value };
}

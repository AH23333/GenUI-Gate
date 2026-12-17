import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { canonicalHash } from '@genui/ir';
import type { JsonValue } from '@genui/ir';
import type { GateResult, VerdictAction } from '@genui/gate';
import type {
  AttestationCheck,
  AttestationKeyPair,
  LedgerAnchor,
  LedgerAnchorCheck,
  LedgerAnchorExpectation,
  SignLedgerAnchorOptions,
  SignVerdictOptions,
  VerifyExpectation,
  VerdictAttestation,
} from './types';

const VERDICT_ACTIONS: readonly VerdictAction[] = ['pass', 'transform', 'requireApproval', 'block'];
const POLICY_HASH_PATTERN = /^[0-9a-f]{64}$/;
const IR_HASH_PATTERN = /^[0-9a-f]{64}$/;

export const ATTESTATION_FORMAT_VERSION = 1 as const;
export const LEDGER_ANCHOR_FORMAT_VERSION = 1 as const;
export const LEDGER_ANCHOR_KIND = 'ledger-anchor' as const;

/** tip hash grammar: '' (empty ledger) or lowercase 64-hex sha256. */
const TIP_HASH_PATTERN = /^(?:|[0-9a-f]{64})$/;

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
  if (options === null || typeof options !== 'object') {
    throw new RangeError('options must be an object');
  }
  if (typeof options.gateVersion !== 'string' || options.gateVersion.length === 0) {
    throw new RangeError('gateVersion must be a non-empty string');
  }
  if (
    gateResult === null ||
    typeof gateResult !== 'object' ||
    !VERDICT_ACTIONS.includes((gateResult as { verdict?: unknown }).verdict as VerdictAction)
  ) {
    throw new RangeError('gateResult.verdict must be pass, transform, requireApproval, or block');
  }
  if (options.policyHash !== undefined && !POLICY_HASH_PATTERN.test(options.policyHash)) {
    throw new RangeError('policyHash must be a 64-hex sha256 string when provided');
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Runtime shape guard for attestations arriving from untrusted JSON. */
export function isAttestation(value: unknown): value is VerdictAttestation {
  if (!isPlainRecord(value)) return false;
  const candidate = value;
  return (
    candidate['formatVersion'] === ATTESTATION_FORMAT_VERSION &&
    typeof candidate['gateVersion'] === 'string' &&
    candidate['gateVersion'].length > 0 &&
    typeof candidate['irHash'] === 'string' &&
    IR_HASH_PATTERN.test(candidate['irHash']) &&
    typeof candidate['verdict'] === 'string' &&
    VERDICT_ACTIONS.includes(candidate['verdict'] as VerdictAction) &&
    (candidate['policyHash'] === null ||
      (typeof candidate['policyHash'] === 'string' && POLICY_HASH_PATTERN.test(candidate['policyHash']))) &&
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

/**
 * The canonical byte string a ledger-anchor ed25519 signature is made over:
 * every signed field in a fixed positional order (same discipline as
 * attestationSigningPayload).
 */
export function ledgerAnchorSigningPayload(anchor: Omit<LedgerAnchor, 'signature'>): string {
  return JSON.stringify([
    anchor.formatVersion,
    anchor.kind,
    anchor.gateVersion,
    anchor.tipHash,
    anchor.entryCount,
  ]);
}

/**
 * Anchor a hash-chained ledger's tip with an ed25519 signature (方向清单⑤):
 * the tip cryptographically commits to the entire history, so the anchor
 * proves both "this exact history" and "signed by this key". Derive
 * (tipHash, entryCount) from the ledger you want to anchor — e.g.
 * `inspectLedger(entries)` (@genui/tx) — and never hand-write them.
 * The empty ledger ('' tip, 0 entries) is anchorable: "nothing happened",
 * signed.
 */
export function signLedgerAnchor(
  tipHash: string,
  entryCount: number,
  options: SignLedgerAnchorOptions,
): LedgerAnchor {
  if (options === null || typeof options !== 'object') {
    throw new RangeError('options must be an object');
  }
  if (typeof tipHash !== 'string' || !TIP_HASH_PATTERN.test(tipHash)) {
    throw new RangeError("tipHash must be a 64-hex sha256 string or '' for an empty ledger");
  }
  if (typeof entryCount !== 'number' || !Number.isSafeInteger(entryCount) || entryCount < 0) {
    throw new RangeError('entryCount must be a non-negative safe integer');
  }
  if ((tipHash === '') !== (entryCount === 0)) {
    throw new RangeError("tipHash '' and entryCount 0 describe the empty ledger and must go together");
  }
  if (typeof options.gateVersion !== 'string' || options.gateVersion.length === 0) {
    throw new RangeError('gateVersion must be a non-empty string');
  }
  const unsigned: Omit<LedgerAnchor, 'signature'> = {
    formatVersion: LEDGER_ANCHOR_FORMAT_VERSION,
    kind: LEDGER_ANCHOR_KIND,
    gateVersion: options.gateVersion,
    tipHash,
    entryCount,
  };
  const payload = Buffer.from(ledgerAnchorSigningPayload(unsigned), 'utf8');
  let signature: Buffer;
  try {
    const privateKey = createPrivateKey(options.privateKeyPem);
    signature = cryptoSign(null, payload, privateKey);
  } catch {
    throw new RangeError('privateKeyPem is not a parseable signing key');
  }
  return { ...unsigned, signature: signature.toString('base64') };
}

/** Runtime shape guard for ledger anchors arriving from untrusted JSON. */
export function isLedgerAnchor(value: unknown): value is LedgerAnchor {
  if (!isPlainRecord(value)) return false;
  const candidate = value;
  return (
    candidate['formatVersion'] === LEDGER_ANCHOR_FORMAT_VERSION &&
    candidate['kind'] === LEDGER_ANCHOR_KIND &&
    typeof candidate['gateVersion'] === 'string' &&
    candidate['gateVersion'].length > 0 &&
    typeof candidate['tipHash'] === 'string' &&
    TIP_HASH_PATTERN.test(candidate['tipHash']) &&
    typeof candidate['entryCount'] === 'number' &&
    Number.isSafeInteger(candidate['entryCount']) &&
    candidate['entryCount'] >= 0 &&
    (candidate['tipHash'] === '') === (candidate['entryCount'] === 0) &&
    typeof candidate['signature'] === 'string' &&
    candidate['signature'].length > 0
  );
}

/**
 * Verify a ledger anchor against a public key. Never throws for anchor
 * content: shape/signature/binding problems come back in-band (same
 * discipline as verifyAttestation). Only an unparseable public key (a
 * caller-side bug) fails loud. Pass `expected` derived from the ledger the
 * anchor claims to cover — without it only the signature itself is checked.
 */
export function verifyLedgerAnchor(
  value: unknown,
  publicKeyPem: string,
  expected?: LedgerAnchorExpectation,
): LedgerAnchorCheck {
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    throw new RangeError('publicKeyPem is not a parseable verification key');
  }
  if (!isLedgerAnchor(value)) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed ledger anchor' };
  }
  const payload = Buffer.from(ledgerAnchorSigningPayload(value), 'utf8');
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
  if (expected?.tipHash !== undefined && expected.tipHash !== value.tipHash) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `anchor commits to tip ${value.tipHash === '' ? '(empty)' : `${value.tipHash.slice(0, 12)}…`}, expected ${expected.tipHash === '' ? '(empty)' : `${expected.tipHash.slice(0, 12)}…`}`,
    };
  }
  if (expected?.entryCount !== undefined && expected.entryCount !== value.entryCount) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `anchor covers ${value.entryCount} entries, expected ${expected.entryCount}`,
    };
  }
  if (expected?.gateVersion !== undefined && expected.gateVersion !== value.gateVersion) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `anchor carries gate version "${value.gateVersion}", expected "${expected.gateVersion}"`,
    };
  }
  return { ok: true, anchor: value };
}

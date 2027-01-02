import { createPrivateKey, createPublicKey } from 'node:crypto';
import { isAttestation, signVerdict, verifyAttestation } from '@genui/attest';
import type { VerdictAttestation } from '@genui/attest';
import { runAudit } from './analyze';
import { snapshotAuditReport } from './report';
import type { AuditRun } from './analyze';
import type { GateResult, PolicyEvaluator } from '@genui/gate';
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
  /** 64-hex policy hash; when omitted, the audit report's policy provenance is used. */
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

/** A blocked audit whose verdicts cannot be represented by a complete bundle. */
export class AuditBundleUnavailableError extends RangeError {}

function isArrayValue(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function hasOnlyArrayIndexes(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    return false;
  }
  // Reject sparse arrays before the entry loop scans up to length indices.
  return indexCount === length;
}

/** Runtime shape guard for attestation bundles arriving from untrusted JSON. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || isArrayValue(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownDataProperty(target: object, key: string): { present: true; value: unknown } | { present: false } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined || !('value' in descriptor)) return { present: false };
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

const ATTESTATION_KEYS = ['formatVersion', 'gateVersion', 'irHash', 'verdict', 'policyHash', 'signature'] as const;
const ENTRY_KEYS = ['surfaceId', 'irHash', 'attestation'] as const;
const BUNDLE_KEYS = ['formatVersion', 'gateVersion', 'inputSha256', 'policyHash', 'attestations'] as const;

function snapshotClosedRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  let names: (string | symbol)[];
  try {
    names = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  const copy: Record<string, unknown> = {};
  for (const name of names) {
    // Symbol-keyed fields never come from JSON and cannot be part of the closed
    // bundle shape: reject them instead of silently dropping them in the snapshot.
    if (typeof name === 'symbol') return null;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return null;
    }
    if (descriptor === undefined) return null;
    // Enumerable keys only: hidden non-enumerable helpers (toJSON) are allowed
    // and must never be invoked; they are not part of the JSON shape.
    if (!descriptor.enumerable) continue;
    // An unexpected key (typo or injected field) must fail the closed bundle
    // shape instead of being silently dropped by the snapshot.
    if (!allowed.includes(name)) return null;
    if (!('value' in descriptor)) return null;
    Object.defineProperty(copy, name, {
      value: descriptor.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return copy;
}

function snapshotField(record: Record<string, unknown>, key: string): { present: true; value: unknown } | { present: false } {
  return Object.hasOwn(record, key) ? { present: true, value: record[key] } : { present: false };
}

function snapshotAttestation(value: unknown): VerdictAttestation | null {
  const record = snapshotClosedRecord(value, ATTESTATION_KEYS);
  if (record === null) return null;
  const keys = ATTESTATION_KEYS;
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    const field = snapshotField(record, key);
    if (!field.present) return null;
    copy[key] = field.value;
  }
  return isAttestation(copy) ? (copy as unknown as VerdictAttestation) : null;
}

function snapshotEntry(value: unknown): SurfaceAttestationEntry | null {
  const record = snapshotClosedRecord(value, ENTRY_KEYS);
  if (record === null) return null;
  const surfaceId = snapshotField(record, 'surfaceId');
  if (
    !surfaceId.present ||
    typeof surfaceId.value !== 'string' ||
    surfaceId.value.length === 0 ||
    (surfaceId.value.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(surfaceId.value))
  ) {
    return null;
  }
  const irHash = snapshotField(record, 'irHash');
  if (!irHash.present || typeof irHash.value !== 'string' || !SHA256_HEX_PATTERN.test(irHash.value)) return null;
  const attestationField = snapshotField(record, 'attestation');
  if (!attestationField.present) return null;
  const attestation = snapshotAttestation(attestationField.value);
  if (attestation === null) return null;
  return { surfaceId: surfaceId.value, irHash: irHash.value, attestation };
}

function snapshotAuditBundle(value: unknown): AuditAttestationBundle | null {
  const record = snapshotClosedRecord(value, BUNDLE_KEYS);
  if (record === null) return null;
  const formatVersion = snapshotField(record, 'formatVersion');
  if (!formatVersion.present || formatVersion.value !== AUDIT_BUNDLE_FORMAT_VERSION) return null;
  const gateVersion = snapshotField(record, 'gateVersion');
  if (!gateVersion.present || typeof gateVersion.value !== 'string' || gateVersion.value.trim() === '') return null;
  const inputSha256 = snapshotField(record, 'inputSha256');
  if (!inputSha256.present || typeof inputSha256.value !== 'string' || !SHA256_HEX_PATTERN.test(inputSha256.value)) {
    return null;
  }
  const policyHash = snapshotField(record, 'policyHash');
  if (
    !policyHash.present ||
    (policyHash.value !== null &&
      (typeof policyHash.value !== 'string' || !SHA256_HEX_PATTERN.test(policyHash.value)))
  ) {
    return null;
  }
  const attestationsField = snapshotField(record, 'attestations');
  if (!attestationsField.present || !isArrayValue(attestationsField.value)) return null;
  const items = attestationsField.value as unknown[];
  const lengthField = ownDataProperty(items, 'length');
  if (
    !lengthField.present ||
    typeof lengthField.value !== 'number' ||
    !Number.isSafeInteger(lengthField.value) ||
    lengthField.value < 0
  ) {
    return null;
  }
  if (!hasOnlyArrayIndexes(items, lengthField.value)) return null;
  const entries: SurfaceAttestationEntry[] = [];
  const seenSurfaceIds = new Set<string>();
  for (let index = 0; index < lengthField.value; index += 1) {
    const item = ownDataProperty(items, String(index));
    if (!item.present) return null;
    const entry = snapshotEntry(item.value);
    if (entry === null) return null;
    // A bundle carries exactly one attestation per surface. Duplicate surfaceId
    // entries (especially conflicting signed verdicts for one surface) must be
    // rejected as malformed instead of counted as two valid signatures.
    if (seenSurfaceIds.has(entry.surfaceId)) return null;
    seenSurfaceIds.add(entry.surfaceId);
    entries.push(entry);
  }
  return {
    formatVersion: AUDIT_BUNDLE_FORMAT_VERSION,
    gateVersion: gateVersion.value,
    inputSha256: inputSha256.value,
    policyHash: policyHash.value as string | null,
    attestations: entries,
  };
}

/** Runtime shape guard for attestation bundles arriving from untrusted JSON. */
export function isAuditBundle(value: unknown): value is AuditAttestationBundle {
  return snapshotAuditBundle(value) !== null;
}

/**
 * Sign an audit run: one attestation per live surface with a renderable tree
 * (deleted surfaces are protocol outcomes, not rendered UI — they carry no
 * proof). Deterministic: the same run and key always produce the same bundle.
 */
interface SnapshotBuildOptions {
  gateVersion: string;
  privateKeyPem: string;
  policyHash?: string;
}

function snapshotBuildOptions(options: BuildBundleOptions): SnapshotBuildOptions {
  if (!isPlainRecord(options)) throw new RangeError('build options must be an object');
  let optionKeys: (string | symbol)[];
  try {
    optionKeys = Reflect.ownKeys(options);
  } catch {
    throw new RangeError('build options keys are not readable');
  }
  const knownOptionKeys = ['gateVersion', 'privateKeyPem', 'policyHash'];
  // Consume the same ownKeys view for allow-list validation and descriptor
  // reads. A stateful Proxy that lists policyHash but then hides its descriptor
  // must fail loud, not silently sign the bundle without the requested policy.
  const snapshot = snapshotOptionKeys(options, optionKeys, knownOptionKeys, 'build options');
  const hasOption = (key: string): boolean => Object.prototype.hasOwnProperty.call(snapshot, key);
  if (
    !hasOption('gateVersion') ||
    typeof snapshot['gateVersion'] !== 'string' ||
    snapshot['gateVersion'].trim() === ''
  ) {
    throw new RangeError('build options.gateVersion must be a non-empty string');
  }
  if (
    !hasOption('privateKeyPem') ||
    typeof snapshot['privateKeyPem'] !== 'string' ||
    snapshot['privateKeyPem'].length === 0
  ) {
    throw new RangeError('build options.privateKeyPem must be a string');
  }
  const privateKeyPem = snapshot['privateKeyPem'];
  try {
    const privateKey = createPrivateKey(privateKeyPem);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new RangeError('build options.privateKeyPem must contain an Ed25519 signing key');
    }
  } catch {
    throw new RangeError('build options.privateKeyPem is not a parseable signing key');
  }
  let safePolicyHash: string | undefined;
  if (hasOption('policyHash') && snapshot['policyHash'] !== undefined) {
    if (typeof snapshot['policyHash'] !== 'string' || !SHA256_HEX_PATTERN.test(snapshot['policyHash'])) {
      throw new RangeError('build options.policyHash must be a 64-hex sha256 string');
    }
    safePolicyHash = snapshot['policyHash'];
  }
  return {
    gateVersion: snapshot['gateVersion'],
    privateKeyPem,
    ...(safePolicyHash !== undefined ? { policyHash: safePolicyHash } : {}),
  };
}

function snapshotBuildRun(run: AuditRun): { report: AuditReport; gateResults: readonly GateResult[] } {
  if (!isPlainRecord(run)) throw new RangeError('build run must be an object');
  let runKeys: (string | symbol)[];
  try {
    runKeys = Reflect.ownKeys(run);
  } catch {
    throw new RangeError('build run keys are not readable');
  }
  const knownRunKeys = ['report', 'gateResults'];
  for (const key of runKeys) {
    if (typeof key !== 'string' || !knownRunKeys.includes(key)) {
      throw new RangeError(`build run has unknown key "${String(key)}" (known: ${knownRunKeys.join(', ')})`);
    }
  }
  const reportField = readOptionField(run, 'report', 'build run');
  if (!reportField.present) throw new RangeError('build run.report must be an own data property');
  const gateResultsField = readOptionField(run, 'gateResults', 'build run');
  if (!gateResultsField.present) throw new RangeError('build run.gateResults must be an own data property');
  const gateResultsValue = gateResultsField.value;
  if (gateResultsValue === null || typeof gateResultsValue !== 'object') {
    throw new RangeError('build run.gateResults must be an array');
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(gateResultsValue);
  } catch {
    throw new RangeError('build run.gateResults must be an array');
  }
  if (!isArray) throw new RangeError('build run.gateResults must be an array');
  const lengthField = readOptionField(gateResultsValue, 'length', 'build run.gateResults');
  if (
    !lengthField.present ||
    typeof lengthField.value !== 'number' ||
    !Number.isSafeInteger(lengthField.value) ||
    lengthField.value < 0
  ) {
    throw new RangeError('build run.gateResults must have a readable length');
  }
  if (!hasOnlyArrayIndexes(gateResultsValue, lengthField.value)) {
    throw new RangeError('build run.gateResults must not carry extra properties');
  }
  const gateResults: GateResult[] = [];
  for (let index = 0; index < lengthField.value; index += 1) {
    const item = readOptionField(gateResultsValue, String(index), 'build run.gateResults');
    if (!item.present) throw new RangeError('build run.gateResults must contain own data items');
    gateResults.push(item.value as GateResult);
  }
  const report = snapshotAuditReport(reportField.value as AuditReport);
  if (gateResults.length !== report.surfaces.length) {
    throw new RangeError('build run.gateResults length must equal report.surfaces length');
  }
  return { report, gateResults };
}

export function buildAuditBundle(run: AuditRun, options: BuildBundleOptions): AuditAttestationBundle {
  const safeOptions = snapshotBuildOptions(options);
  const safeRun = snapshotBuildRun(run);
  if (safeRun.report.parseError) {
    throw new AuditBundleUnavailableError('cannot build audit bundle for a report with a parse error');
  }
  if (safeRun.report.surfaceCount === 0 || safeRun.report.surfaces.length === 0) {
    throw new AuditBundleUnavailableError('cannot build audit bundle for a report with no surfaces');
  }
  const reportPolicyHash = safeRun.report.policy?.policyHash;
  if (reportPolicyHash !== undefined && safeOptions.policyHash !== undefined && reportPolicyHash !== safeOptions.policyHash) {
    throw new RangeError('build options.policyHash does not match the audit report policy provenance');
  }
  const policyHash = safeOptions.policyHash ?? reportPolicyHash;
  const entries: SurfaceAttestationEntry[] = [];
  for (let index = 0; index < safeRun.report.surfaces.length; index += 1) {
    const surface = safeRun.report.surfaces[index]!;
    const gateResult = safeRun.gateResults[index];
    if (surface.deleted) continue;
    if (surface.irHash === undefined) {
      throw new AuditBundleUnavailableError(`cannot attest live surface "${surface.surfaceId}" without a canonical IR hash`);
    }
    if (gateResult === undefined) {
      // runAudit always returns gateResults parallel to report.surfaces; a
      // truncated caller-supplied run must not silently omit a live surface's
      // attestation and emit a bundle with missing proof.
      throw new RangeError(
        `build run.gateResults[${index}] is missing for live surface "${surface.surfaceId}"`,
      );
    }
    const attestation = signVerdict(gateResult, {
      gateVersion: safeOptions.gateVersion,
      privateKeyPem: safeOptions.privateKeyPem,
      ...(policyHash !== undefined ? { policyHash } : {}),
    });
    if (attestation.irHash !== surface.irHash || attestation.verdict !== surface.verdict) {
      throw new RangeError(
        `build run.gateResults[${index}] does not match live surface "${surface.surfaceId}"`,
      );
    }
    entries.push({ surfaceId: surface.surfaceId, irHash: surface.irHash, attestation });
  }
  return {
    formatVersion: AUDIT_BUNDLE_FORMAT_VERSION,
    gateVersion: safeOptions.gateVersion,
    inputSha256: safeRun.report.inputSha256,
    policyHash: policyHash ?? null,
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
  const snapshot = snapshotAuditBundle(bundle);
  if (snapshot === null) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed audit attestation bundle' };
  }
  return verifySnapshotAgainstReport(snapshot, snapshotAuditReport(report));
}

function verifySnapshotAgainstReport(bundle: AuditAttestationBundle, report: AuditReport): AuditBundleCheck {
  const reportPolicyHash = report.policy?.policyHash ?? null;
  if (reportPolicyHash !== bundle.policyHash) {
    return { ok: false, reason: 'policy-mismatch', message: 'bundle policy hash does not match the audit report policy provenance' };
  }
  if (report.inputSha256 !== bundle.inputSha256) {
    return {
      ok: false,
      reason: 'input-mismatch',
      message: `bundle is bound to input sha256 ${bundle.inputSha256.slice(0, 12)}…, the spec hashes to ${report.inputSha256.slice(0, 12)}…`,
    };
  }
  for (const entry of bundle.attestations) {
    if (entry.irHash !== entry.attestation.irHash) {
      return {
        ok: false,
        reason: 'bad-format',
        message: `entry for surface "${entry.surfaceId}" carries ir ${entry.irHash.slice(0, 12)}… but its attestation is bound to ${entry.attestation.irHash.slice(0, 12)}…`,
      };
    }
    if (entry.attestation.gateVersion !== bundle.gateVersion) {
      return { ok: false, reason: 'bad-format', message: `attestation gate version does not match the bundle` };
    }
    if (entry.attestation.policyHash !== bundle.policyHash) {
      return { ok: false, reason: 'bad-format', message: `attestation policy hash does not match the bundle` };
    }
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
  if (report.parseError) {
    return { ok: false, reason: 'bad-format', message: 'spec could not be parsed; surface verdicts cannot be verified' };
  }
  if (report.surfaceCount === 0 || report.surfaces.length === 0) {
    return { ok: false, reason: 'missing-surface', message: 'spec contains no surfaces; surface verdicts cannot be verified' };
  }
  for (const surface of report.surfaces) {
    if (surface.deleted) continue;
    if (surface.irHash === undefined) {
      return {
        ok: false,
        reason: 'missing-surface',
        message: `live surface "${surface.surfaceId}" has no canonical IR hash; its verdict cannot be verified`,
      };
    }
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

function readOptionField(
  target: unknown,
  key: string,
  label: string,
): { present: true; value: unknown } | { present: false } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined) return { present: false };
  if (!('value' in descriptor)) throw new RangeError(`${label}.${key} must be an own data property`);
  return { present: true, value: descriptor.value };
}

function snapshotOptionKeys(
  target: object,
  listedKeys: readonly (string | symbol)[],
  knownKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  const snapshot = {} as Record<string, unknown>;
  for (const key of listedKeys) {
    if (typeof key !== 'string' || !knownKeys.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`);
    }
    const field = readOptionField(target, key, label);
    if (!field.present) {
      throw new RangeError(`${label}.${key} must be an own data property`);
    }
    Object.defineProperty(snapshot, key, {
      value: field.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return snapshot;
}

interface SnapshotVerifyOptions {
  publicKeyPem: string;
  rawSpec?: string;
  policy?: PolicyEvaluator;
  policyMeta?: PolicyMeta;
}

function snapshotVerifyOptions(options: VerifyBundleOptions): SnapshotVerifyOptions {
  if (options === null || typeof options !== 'object') {
    throw new RangeError('verify options must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(options);
  } catch {
    throw new RangeError('verify options must be an object');
  }
  if (isArray) throw new RangeError('verify options must be an object');
  let optionsProto: object | null;
  try {
    optionsProto = Object.getPrototypeOf(options);
  } catch {
    throw new RangeError('verify options must be an object');
  }
  if (optionsProto !== Object.prototype && optionsProto !== null) {
    throw new RangeError('verify options must be a plain object');
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(options);
  } catch {
    throw new RangeError('verify options keys are not readable');
  }
  const knownKeys = ['publicKeyPem', 'rawSpec', 'policy', 'policyMeta'];
  // Consume the same ownKeys view for allow-list validation and descriptor
  // reads. A stateful Proxy that lists rawSpec/policy but then hides its
  // descriptor must fail loud, not downgrade to a signature-only check.
  const snapshot = snapshotOptionKeys(options, ownKeys, knownKeys, 'verify options');
  const hasOption = (key: string): boolean => Object.prototype.hasOwnProperty.call(snapshot, key);
  if (hasOption('rawSpec') && snapshot['rawSpec'] !== undefined && typeof snapshot['rawSpec'] !== 'string') {
    throw new RangeError('verify options.rawSpec must be a string');
  }
  if (hasOption('policy') && snapshot['policy'] !== undefined && typeof snapshot['policy'] !== 'function') {
    throw new RangeError('verify options.policy must be a function');
  }
  let safeMeta: PolicyMeta | undefined;
  if (hasOption('policyMeta') && snapshot['policyMeta'] !== undefined) {
    const rawMeta = snapshot['policyMeta'];
    if (rawMeta === null || typeof rawMeta !== 'object') {
      throw new RangeError('verify options.policyMeta must be an object');
    }
    let metaIsArray: boolean;
    try {
      metaIsArray = Array.isArray(rawMeta);
    } catch {
      throw new RangeError('verify options.policyMeta must be an object');
    }
    if (metaIsArray) throw new RangeError('verify options.policyMeta must be an object');
    let metaProto: object | null;
    try {
      metaProto = Object.getPrototypeOf(rawMeta);
    } catch {
      throw new RangeError('verify options.policyMeta must be an object');
    }
    if (metaProto !== Object.prototype && metaProto !== null) {
      throw new RangeError('verify options.policyMeta must be a plain object');
    }
    let metaKeys: (string | symbol)[];
    try {
      metaKeys = Reflect.ownKeys(rawMeta);
    } catch {
      throw new RangeError('verify options.policyMeta keys are not readable');
    }
    const metaSnapshot = snapshotOptionKeys(
      rawMeta,
      metaKeys,
      ['policyHash', 'ruleCount'],
      'verify options.policyMeta',
    );
    if (Object.prototype.hasOwnProperty.call(metaSnapshot, 'policyHash')) {
      // Missing fields remain a policy-mismatch, but a present field with the
      // wrong type is a caller-side bug and must fail loud instead of being
      // ignored (no rawSpec) or masked as a policy mismatch.
      if (typeof metaSnapshot['policyHash'] !== 'string') {
        throw new RangeError('verify options.policyMeta.policyHash must be a string');
      }
    }
    if (Object.prototype.hasOwnProperty.call(metaSnapshot, 'ruleCount')) {
      if (
        typeof metaSnapshot['ruleCount'] !== 'number' ||
        !Number.isSafeInteger(metaSnapshot['ruleCount']) ||
        metaSnapshot['ruleCount'] < 0
      ) {
        throw new RangeError('verify options.policyMeta.ruleCount must be a non-negative integer');
      }
    }
    safeMeta = metaSnapshot as unknown as PolicyMeta;
  }
  return {
    publicKeyPem: hasOption('publicKeyPem') ? (snapshot['publicKeyPem'] as string) : (undefined as unknown as string),
    ...(hasOption('rawSpec') && snapshot['rawSpec'] !== undefined ? { rawSpec: snapshot['rawSpec'] as string } : {}),
    ...(hasOption('policy') && snapshot['policy'] !== undefined
      ? { policy: snapshot['policy'] as PolicyEvaluator }
      : {}),
    ...(safeMeta !== undefined ? { policyMeta: safeMeta } : {}),
  };
}
/**
 * Verify an attestation bundle. Signature and format checks always run; with
 * rawSpec the audit is re-run and bindings + verdicts are re-derived
 * (fail-closed: a policy-signed bundle requires the policy for that check).
 */
export function verifyAuditBundle(value: unknown, options: VerifyBundleOptions): AuditBundleCheck {
  // Validate caller-side options and the public key before consuming the
  // artifact so malformed bundles cannot mask a configuration error.
  const safeOptions = snapshotVerifyOptions(options);
  if (typeof safeOptions.publicKeyPem !== 'string') {
    throw new RangeError('publicKeyPem is not a parseable verification key');
  }
  try {
    const publicKey = createPublicKey(safeOptions.publicKeyPem);
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      throw new RangeError('publicKeyPem must contain an Ed25519 verification key');
    }
  } catch {
    throw new RangeError('publicKeyPem is not a parseable verification key');
  }
  const bundle = snapshotAuditBundle(value);
  if (bundle === null) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed audit attestation bundle' };
  }
  for (const entry of bundle.attestations) {
    if (entry.irHash !== entry.attestation.irHash) {
      return {
        ok: false,
        reason: 'bad-format',
        message: `entry for surface "${entry.surfaceId}" carries ir ${entry.irHash.slice(0, 12)}… but its attestation is bound to ${entry.attestation.irHash.slice(0, 12)}…`,
      };
    }
    if (entry.attestation.gateVersion !== bundle.gateVersion) {
      return { ok: false, reason: 'bad-format', message: `attestation gate version does not match the bundle` };
    }
    if (entry.attestation.policyHash !== bundle.policyHash) {
      return { ok: false, reason: 'bad-format', message: `attestation policy hash does not match the bundle` };
    }
  }
  for (const entry of bundle.attestations) {
    const check = verifyAttestation(entry.attestation, safeOptions.publicKeyPem);
    if (!check.ok) {
      return { ok: false, reason: 'bad-signature', message: `surface "${entry.surfaceId}": ${check.message}` };
    }
  }
  if (safeOptions.rawSpec === undefined) {
    return {
      ok: true,
      verifiedCount: bundle.attestations.length,
      gateVersion: bundle.gateVersion,
      inputSha256: null,
      verdictChecked: false,
    };
  }
  if (bundle.policyHash !== null && (safeOptions.policyMeta === undefined || safeOptions.policy === undefined)) {
    return {
      ok: false,
      reason: 'policy-required',
      message: 'bundle was signed with a policy pack; pass --policy <name|file> to verify verdicts against the spec',
    };
  }
  if (bundle.policyHash === null && (safeOptions.policyMeta !== undefined || safeOptions.policy !== undefined)) {
    return {
      ok: false,
      reason: 'policy-mismatch',
      message: 'bundle was signed without a policy, expected one',
    };
  }
  if (
    safeOptions.policyMeta !== undefined &&
    (safeOptions.policyMeta.policyHash !== bundle.policyHash ||
      typeof safeOptions.policyMeta.ruleCount !== 'number')
  ) {
    return { ok: false, reason: 'policy-mismatch', message: 'bundle was signed with a different policy' };
  }
  const run = runAudit(safeOptions.rawSpec, {
    ...(safeOptions.policy !== undefined ? { policy: safeOptions.policy } : {}),
    ...(safeOptions.policyMeta !== undefined ? { policyMeta: safeOptions.policyMeta } : {}),
  });
  return verifySnapshotAgainstReport(bundle, run.report);
}

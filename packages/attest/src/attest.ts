import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { canonicalHash, canonicalize, isJsonValue } from '@genui/ir';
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
  if (attestation === null || typeof attestation !== 'object') {
    throw new RangeError('attestation must be an object');
  }
  return JSON.stringify([
    readRequiredField(attestation, 'formatVersion', 'attestation'),
    readRequiredField(attestation, 'gateVersion', 'attestation'),
    readRequiredField(attestation, 'irHash', 'attestation'),
    readRequiredField(attestation, 'verdict', 'attestation'),
    readRequiredField(attestation, 'policyHash', 'attestation'),
  ]);
}

/**
 * Sign a gate verdict: binds (gateVersion, policyHash, irHash, verdict) with
 * the caller's ed25519 private key. The trace is deliberately NOT signed —
 * the verdict is the commitment, the trace is diagnostic material.
 * Deterministic: the same key and inputs always produce the same signature.
 */
function snapshotSigningOptions(options: unknown, knownKeys: readonly string[]): Record<string, unknown> {
  if (options === null || typeof options !== 'object') {
    throw new RangeError('options must be an object');
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(options);
  } catch {
    throw new RangeError('options must be an object');
  }
  if (isArray) throw new RangeError('options must be an object');
  let optionsProto: object | null;
  try {
    optionsProto = Object.getPrototypeOf(options);
  } catch {
    throw new RangeError('options must be an object');
  }
  if (optionsProto !== Object.prototype && optionsProto !== null) {
    throw new RangeError('options must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(options);
  } catch {
    throw new RangeError('options keys are not readable');
  }
  // Consume the same ownKeys view for allow-list validation and descriptor
  // reads. A stateful Proxy that lists an allowed key but then hides its
  // descriptor must fail loud, not silently drop an optional binding such as
  // policyHash while signing the verdict as policy-unbound.
  const snapshot = {} as Record<string, unknown>;
  for (const key of keys) {
    // A misspelled optional key (policyhash) must not silently drop the
    // policy binding while the host believes the verdict is policy-pinned.
    if (typeof key !== 'string' || !knownKeys.includes(key)) {
      throw new RangeError(`options has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`);
    }
    const field = readOwnOption(options, key, 'options');
    if (!field.present) {
      throw new RangeError(`options.${key} must be an own data property`);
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

function snapshotStrictIrValue(value: unknown, depth: number, active: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('IR number must be finite');
    return value;
  }
  if (typeof value !== 'object') throw new RangeError('IR value is not JSON');
  if (depth >= 512 || active.has(value)) throw new RangeError('IR value is too deep or cyclic');
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('IR value is not readable');
  }
  const readData = (target: object, key: string): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(target, key);
    } catch {
      throw new RangeError('IR descriptor is not readable');
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError('IR field must be an own data property');
    }
    return descriptor.value;
  };
  active.add(value);
  try {
    if (isArray) {
      const lengthValue = readData(value, 'length');
      if (typeof lengthValue !== 'number' || !Number.isSafeInteger(lengthValue) || lengthValue < 0) {
        throw new RangeError('IR array length is invalid');
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        throw new RangeError('IR array keys are not readable');
      }
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key === 'string') {
          const index = Number(key);
          if (Number.isSafeInteger(index) && index >= 0 && index < lengthValue && String(index) === key) {
            indexCount += 1;
            continue;
          }
        }
        throw new RangeError('IR array carries extra properties');
      }
      if (indexCount !== lengthValue) throw new RangeError('IR array must not be sparse');
      const items: JsonValue[] = [];
      for (let index = 0; index < lengthValue; index += 1) {
        items.push(snapshotStrictIrValue(readData(value, String(index)), depth + 1, active));
      }
      return items;
    }
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      throw new RangeError('IR prototype is not readable');
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('IR object is not plain');
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      throw new RangeError('IR object keys are not readable');
    }
    const copy: Record<string, JsonValue> = {};
    for (const key of keys) {
      if (typeof key !== 'string') throw new RangeError('IR object carries symbol keys');
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        throw new RangeError('IR descriptor is not readable');
      }
      if (descriptor === undefined || !('value' in descriptor)) {
        throw new RangeError('IR field must be an own data property');
      }
      if (!descriptor.enumerable) {
        throw new RangeError('IR object must not carry hidden non-enumerable fields');
      }
      const child = snapshotStrictIrValue(descriptor.value, depth + 1, active);
      Object.defineProperty(copy, key, {
        value: child,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    active.delete(value);
  }
}

export function signVerdict(gateResult: GateResult, options: SignVerdictOptions): VerdictAttestation {
  const safeOptions = snapshotSigningOptions(options, ['gateVersion', 'privateKeyPem', 'policyHash']);
  const gateVersion = safeOptions['gateVersion'];
  if (typeof gateVersion !== 'string' || gateVersion.trim() === '') {
    throw new RangeError('gateVersion must be a non-empty string');
  }
  if (gateResult === null || typeof gateResult !== 'object') {
    throw new RangeError('gateResult must be an object');
  }
  let gateResultIsArray: boolean;
  try {
    gateResultIsArray = Array.isArray(gateResult);
  } catch {
    throw new RangeError('gateResult must be an object');
  }
  if (gateResultIsArray) throw new RangeError('gateResult must be an object');
  let gateResultProto: object | null;
  try {
    gateResultProto = Object.getPrototypeOf(gateResult);
  } catch {
    throw new RangeError('gateResult must be an object');
  }
  if (gateResultProto !== Object.prototype && gateResultProto !== null) {
    throw new RangeError('gateResult must be a plain object');
  }
  const verdict = readOwnOption(gateResult, 'verdict', 'gateResult').value;
  if (!VERDICT_ACTIONS.includes(verdict as VerdictAction)) {
    throw new RangeError('gateResult.verdict must be pass, transform, requireApproval, or block');
  }
  const policyHash = safeOptions['policyHash'];
  if (policyHash !== undefined && (typeof policyHash !== 'string' || !POLICY_HASH_PATTERN.test(policyHash))) {
    throw new RangeError('policyHash must be a 64-hex sha256 string when provided');
  }
  const irRead = readOwnOption(gateResult, 'ir', 'gateResult');
  if (!irRead.present) {
    throw new RangeError('gateResult.ir must be a JSON value');
  }
  // Canonicalize once into a detached JSON snapshot. Calling isJsonValue and
  // then canonicalHash on the caller's object reads it twice, so a stateful
  // Proxy can pass validation with one value and be hashed as another (or
  // throw a non-RangeError CanonicalizationError from the second view).
  let canonicalIr: string;
  try {
    // canonicalize() skips hidden non-enumerable object properties, while the
    // gate/policy traversal still consumes them. Refuse such IRs instead of
    // signing a hash that silently omits own fields.
    canonicalIr = canonicalize(snapshotStrictIrValue(irRead.value, 0, new Set<object>()));
  } catch {
    throw new RangeError('gateResult.ir must be a JSON value');
  }
  const irHash = canonicalHash(JSON.parse(canonicalIr) as JsonValue);
  const unsigned: Omit<VerdictAttestation, 'signature'> = {
    formatVersion: ATTESTATION_FORMAT_VERSION,
    gateVersion,
    irHash,
    verdict: verdict as VerdictAction,
    policyHash: (policyHash as string | undefined) ?? null,
  };
  const payload = Buffer.from(attestationSigningPayload(unsigned), 'utf8');
  let signature: Buffer;
  try {
    const privateKeyPem = safeOptions['privateKeyPem'];
    const privateKey = createPrivateKey(privateKeyPem as string);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new RangeError('privateKeyPem must contain an Ed25519 signing key');
    }
    signature = cryptoSign(null, payload, privateKey);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('privateKeyPem is not a parseable signing key');
  }
  return { ...unsigned, signature: signature.toString('base64') };
}

function isArrayValue(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || isArrayValue(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

const ATTESTATION_KEYS = ['formatVersion', 'gateVersion', 'irHash', 'verdict', 'policyHash', 'signature'] as const;
const LEDGER_ANCHOR_KEYS = ['formatVersion', 'kind', 'gateVersion', 'tipHash', 'entryCount', 'signature'] as const;

function hasOnlyOwnKeys(value: object, allowed: readonly string[]): boolean {
  try {
    const names = Reflect.ownKeys(value);
    if (names.length !== allowed.length) return false;
    for (const name of names) {
      if (typeof name !== 'string' || !allowed.includes(name)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readOwnOption(target: object, key: string, label: string): { present: boolean; value: unknown } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError(`${label}.${key} is not readable`);
  }
  if (descriptor === undefined) return { present: false, value: undefined };
  if (!('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return { present: true, value: descriptor.value };
}

function readRequiredField(target: object, key: string, label: string): unknown {
  const field = readOwnOption(target, key, label);
  if (!field.present) throw new RangeError(`${label}.${key} must be an own data property`);
  return field.value;
}

type ExpectationFieldValidator = (value: unknown, label: string) => void;

function expectNonBlankStringField(value: unknown, label: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RangeError(`${label} must be a non-empty string`);
  }
}

function expectSha256HexField(value: unknown, label: string): void {
  if (typeof value !== 'string' || !IR_HASH_PATTERN.test(value)) {
    throw new RangeError(`${label} must be a 64-hex sha256 string`);
  }
}

function expectNullableSha256HexField(value: unknown, label: string): void {
  if (value !== null && (typeof value !== 'string' || !POLICY_HASH_PATTERN.test(value))) {
    throw new RangeError(`${label} must be a 64-hex sha256 string or null`);
  }
}

function expectTipHashField(value: unknown, label: string): void {
  if (typeof value !== 'string' || !TIP_HASH_PATTERN.test(value)) {
    throw new RangeError(`${label} must be '' or a 64-hex sha256 string`);
  }
}

function expectNonNegativeSafeIntegerField(value: unknown, label: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function snapshotExpectation<T extends object>(
  expected: T | null | undefined,
  keys: readonly string[],
  validators: Readonly<Record<string, ExpectationFieldValidator>>,
): T | undefined {
  if (expected === undefined || expected === null) return undefined;
  // Arrays (and other non-plain objects) used to slip through the typeof check
  // and snapshot as an empty expectation, silently skipping every binding check.
  if (!isPlainRecord(expected)) throw new RangeError('expected must be an object');
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(expected);
  } catch {
    throw new RangeError('expected keys are not readable');
  }
  // Consume the same ownKeys view for allow-list validation and descriptor
  // reads. A stateful Proxy that lists an allowed key but then hides its
  // descriptor must fail loud, not silently drop the binding check.
  const copy = {} as Record<string, unknown>;
  for (const key of ownKeys) {
    // A misspelled binding key (irhash vs irHash) must not verify ok: the host
    // would believe the binding was enforced while nothing was compared.
    if (typeof key !== 'string' || !keys.includes(key)) {
      throw new RangeError(`expected has unknown key "${String(key)}" (known: ${keys.join(', ')})`);
    }
    const field = readOwnOption(expected, key, 'expected');
    if (!field.present) {
      throw new RangeError(`expected.${key} must be an own data property`);
    }
    if (field.value !== undefined) {
      const validate = validators[key];
      if (validate !== undefined) validate(field.value, `expected.${key}`);
      Object.defineProperty(copy, key, {
        value: field.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return copy as T;
}

function ownDataProperty(record: Record<string, unknown>, key: string): { present: true; value: unknown } | { present: false } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return { present: false };
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

/**
 * Validate and snapshot an attestation from own data properties only. Reading
 * once into a fresh plain object means accessors are never invoked and hostile
 * proxies/getters cannot change fields between shape checking and verification.
 */
function snapshotAttestation(value: unknown): VerdictAttestation | null {
  if (!isPlainRecord(value) || !hasOnlyOwnKeys(value, ATTESTATION_KEYS)) return null;
  const formatVersion = ownDataProperty(value, 'formatVersion');
  if (!formatVersion.present || formatVersion.value !== ATTESTATION_FORMAT_VERSION) return null;
  const gateVersion = ownDataProperty(value, 'gateVersion');
  if (!gateVersion.present || typeof gateVersion.value !== 'string' || gateVersion.value.trim() === '') return null;
  const irHash = ownDataProperty(value, 'irHash');
  if (!irHash.present || typeof irHash.value !== 'string' || !IR_HASH_PATTERN.test(irHash.value)) return null;
  const verdict = ownDataProperty(value, 'verdict');
  if (!verdict.present || typeof verdict.value !== 'string' || !VERDICT_ACTIONS.includes(verdict.value as VerdictAction)) {
    return null;
  }
  const policyHash = ownDataProperty(value, 'policyHash');
  if (
    !policyHash.present ||
    (policyHash.value !== null &&
      (typeof policyHash.value !== 'string' || !POLICY_HASH_PATTERN.test(policyHash.value)))
  ) {
    return null;
  }
  const signature = ownDataProperty(value, 'signature');
  if (!signature.present || typeof signature.value !== 'string' || signature.value.trim() === '') return null;
  return {
    formatVersion: ATTESTATION_FORMAT_VERSION,
    gateVersion: gateVersion.value,
    irHash: irHash.value,
    verdict: verdict.value as VerdictAction,
    policyHash: policyHash.value as string | null,
    signature: signature.value,
  };
}

/** Runtime shape guard for attestations arriving from untrusted JSON. */
export function isAttestation(value: unknown): value is VerdictAttestation {
  return snapshotAttestation(value) !== null;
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
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, reason: 'bad-signature', message: 'verification key is not Ed25519' };
    }
  } catch {
    throw new RangeError('publicKeyPem is not a parseable verification key');
  }
  // Caller-side binding expectations must fail loud even when the artifact
  // itself is malformed or badly signed; otherwise artifact content can mask
  // a configuration typo as an in-band bad-format/bad-signature result.
  const expectation = snapshotExpectation<VerifyExpectation>(expected, ['irHash', 'gateVersion', 'policyHash'], {
    irHash: expectSha256HexField,
    gateVersion: expectNonBlankStringField,
    policyHash: expectNullableSha256HexField,
  });
  const attestation = snapshotAttestation(value);
  if (attestation === null) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed verdict attestation' };
  }
  const payload = Buffer.from(attestationSigningPayload(attestation), 'utf8');
  // Buffer.from base64-decodes leniently; garbage flows into the verify call
  // below and comes back as bad-signature.
  const signature = Buffer.from(attestation.signature, 'base64');
  let valid = false;
  try {
    valid = cryptoVerify(null, payload, publicKey, signature);
  } catch {
    return { ok: false, reason: 'bad-signature', message: 'signature verification failed' };
  }
  if (!valid) {
    return { ok: false, reason: 'bad-signature', message: 'signature does not match the signing payload' };
  }
  if (expectation?.irHash !== undefined && expectation.irHash !== attestation.irHash) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `attestation is bound to ir ${attestation.irHash.slice(0, 12)}…, expected ${expectation.irHash.slice(0, 12)}…`,
    };
  }
  if (expectation?.gateVersion !== undefined && expectation.gateVersion !== attestation.gateVersion) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `attestation carries gate version "${attestation.gateVersion}", expected "${expectation.gateVersion}"`,
    };
  }
  if (expectation?.policyHash !== undefined && expectation.policyHash !== attestation.policyHash) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: attestation.policyHash === null
        ? 'attestation was signed without a policy, expected one'
        : 'attestation was signed with a different policy',
    };
  }
  return { ok: true, attestation };
}

/**
 * The canonical byte string a ledger-anchor ed25519 signature is made over:
 * every signed field in a fixed positional order (same discipline as
 * attestationSigningPayload).
 */
export function ledgerAnchorSigningPayload(anchor: Omit<LedgerAnchor, 'signature'>): string {
  if (anchor === null || typeof anchor !== 'object') {
    throw new RangeError('anchor must be an object');
  }
  return JSON.stringify([
    readRequiredField(anchor, 'formatVersion', 'anchor'),
    readRequiredField(anchor, 'kind', 'anchor'),
    readRequiredField(anchor, 'gateVersion', 'anchor'),
    readRequiredField(anchor, 'tipHash', 'anchor'),
    readRequiredField(anchor, 'entryCount', 'anchor'),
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
  const safeOptions = snapshotSigningOptions(options, ['gateVersion', 'privateKeyPem']);
  if (typeof tipHash !== 'string' || !TIP_HASH_PATTERN.test(tipHash)) {
    throw new RangeError("tipHash must be a 64-hex sha256 string or '' for an empty ledger");
  }
  if (typeof entryCount !== 'number' || !Number.isSafeInteger(entryCount) || entryCount < 0) {
    throw new RangeError('entryCount must be a non-negative safe integer');
  }
  if ((tipHash === '') !== (entryCount === 0)) {
    throw new RangeError("tipHash '' and entryCount 0 describe the empty ledger and must go together");
  }
  const gateVersion = safeOptions['gateVersion'];
  if (typeof gateVersion !== 'string' || gateVersion.trim() === '') {
    throw new RangeError('gateVersion must be a non-empty string');
  }
  const unsigned: Omit<LedgerAnchor, 'signature'> = {
    formatVersion: LEDGER_ANCHOR_FORMAT_VERSION,
    kind: LEDGER_ANCHOR_KIND,
    gateVersion,
    tipHash,
    entryCount,
  };
  const payload = Buffer.from(ledgerAnchorSigningPayload(unsigned), 'utf8');
  let signature: Buffer;
  try {
    const privateKeyPem = safeOptions['privateKeyPem'];
    const privateKey = createPrivateKey(privateKeyPem as string);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new RangeError('privateKeyPem must contain an Ed25519 signing key');
    }
    signature = cryptoSign(null, payload, privateKey);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('privateKeyPem is not a parseable signing key');
  }
  return { ...unsigned, signature: signature.toString('base64') };
}

/** Runtime shape guard for ledger anchors arriving from untrusted JSON. */
export function isLedgerAnchor(value: unknown): value is LedgerAnchor {
  return snapshotLedgerAnchor(value) !== null;
}

function snapshotLedgerAnchor(value: unknown): LedgerAnchor | null {
  if (!isPlainRecord(value) || !hasOnlyOwnKeys(value, LEDGER_ANCHOR_KEYS)) return null;
  const formatVersion = ownDataProperty(value, 'formatVersion');
  if (!formatVersion.present || formatVersion.value !== LEDGER_ANCHOR_FORMAT_VERSION) return null;
  const kind = ownDataProperty(value, 'kind');
  if (!kind.present || kind.value !== LEDGER_ANCHOR_KIND) return null;
  const gateVersion = ownDataProperty(value, 'gateVersion');
  if (!gateVersion.present || typeof gateVersion.value !== 'string' || gateVersion.value.trim() === '') return null;
  const tipHash = ownDataProperty(value, 'tipHash');
  if (!tipHash.present || typeof tipHash.value !== 'string' || !TIP_HASH_PATTERN.test(tipHash.value)) return null;
  const entryCount = ownDataProperty(value, 'entryCount');
  if (
    !entryCount.present ||
    typeof entryCount.value !== 'number' ||
    !Number.isSafeInteger(entryCount.value) ||
    entryCount.value < 0
  ) {
    return null;
  }
  if ((tipHash.value === '') !== (entryCount.value === 0)) return null;
  const signature = ownDataProperty(value, 'signature');
  if (!signature.present || typeof signature.value !== 'string' || signature.value.trim() === '') return null;
  return {
    formatVersion: LEDGER_ANCHOR_FORMAT_VERSION,
    kind: LEDGER_ANCHOR_KIND,
    gateVersion: gateVersion.value,
    tipHash: tipHash.value,
    entryCount: entryCount.value,
    signature: signature.value,
  };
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
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, reason: 'bad-signature', message: 'verification key is not Ed25519' };
    }
  } catch {
    throw new RangeError('publicKeyPem is not a parseable verification key');
  }
  const expectation = snapshotExpectation<LedgerAnchorExpectation>(expected, [
    'tipHash',
    'entryCount',
    'gateVersion',
  ], {
    tipHash: expectTipHashField,
    entryCount: expectNonNegativeSafeIntegerField,
    gateVersion: expectNonBlankStringField,
  });
  const anchor = snapshotLedgerAnchor(value);
  if (anchor === null) {
    return { ok: false, reason: 'bad-format', message: 'value is not a well-formed ledger anchor' };
  }
  const payload = Buffer.from(ledgerAnchorSigningPayload(anchor), 'utf8');
  // Buffer.from base64-decodes leniently; garbage flows into the verify call
  // below and comes back as bad-signature.
  const signature = Buffer.from(anchor.signature, 'base64');
  let valid = false;
  try {
    valid = cryptoVerify(null, payload, publicKey, signature);
  } catch {
    return { ok: false, reason: 'bad-signature', message: 'signature verification failed' };
  }
  if (!valid) {
    return { ok: false, reason: 'bad-signature', message: 'signature does not match the signing payload' };
  }
  if (expectation?.tipHash !== undefined && expectation.tipHash !== anchor.tipHash) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `anchor commits to tip ${anchor.tipHash === '' ? '(empty)' : `${anchor.tipHash.slice(0, 12)}…`}, expected ${expectation.tipHash === '' ? '(empty)' : `${expectation.tipHash.slice(0, 12)}…`}`,
    };
  }
  if (expectation?.entryCount !== undefined && expectation.entryCount !== anchor.entryCount) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `anchor covers ${anchor.entryCount} entries, expected ${expectation.entryCount}`,
    };
  }
  if (expectation?.gateVersion !== undefined && expectation.gateVersion !== anchor.gateVersion) {
    return {
      ok: false,
      reason: 'binding-mismatch',
      message: `anchor carries gate version "${anchor.gateVersion}", expected "${expectation.gateVersion}"`,
    };
  }
  return { ok: true, anchor };
}

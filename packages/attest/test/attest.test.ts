import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalHash, isJsonValue, type IRNode, type JsonValue } from '@genui/ir';
import type { GateResult } from '@genui/gate';
import { TxLedger, verifyChain } from '@genui/tx';
import {
  ATTESTATION_FORMAT_VERSION,
  attestationSigningPayload,
  generateAttestationKeyPair,
  isAttestation,
  isLedgerAnchor,
  ledgerAnchorSigningPayload,
  signLedgerAnchor,
  signVerdict,
  verifyAttestation,
  verifyLedgerAnchor,
  type VerdictAttestation,
} from '../src';

const IR: IRNode = { id: 'n1', type: 'Text', props: { text: 'hello' }, slots: {} };
const IR_ALT: IRNode = { id: 'n1', type: 'Text', props: { text: 'world' }, slots: {} };

function gateResult(verdict: GateResult['verdict'] = 'pass', ir: IRNode = IR): GateResult {
  return { ir, verdict, trace: [] };
}

const KEY = generateAttestationKeyPair();

describe('attestation keys', () => {
  it('generates ed25519 PEM key pairs', () => {
    expect(KEY.publicKeyPem).toMatch(/^-----BEGIN PUBLIC KEY-----\n/);
    expect(KEY.privateKeyPem).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
  });

  it('generates a fresh pair per call', () => {
    const other = generateAttestationKeyPair();
    expect(other.publicKeyPem).not.toBe(KEY.publicKeyPem);
    expect(other.privateKeyPem).not.toBe(KEY.privateKeyPem);
  });
});

describe('signVerdict', () => {
  it('binds gate version, policy hash, IR hash, and verdict', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    expect(attestation.formatVersion).toBe(ATTESTATION_FORMAT_VERSION);
    expect(attestation.gateVersion).toBe('1.2.3');
    expect(attestation.irHash).toBe(canonicalHash(IR as unknown as JsonValue));
    expect(attestation.verdict).toBe('pass');
    expect(attestation.policyHash).toBeNull();
    expect(attestation.signature.length).toBeGreaterThan(0);
  });

  it('embeds the policy hash when provided', () => {
    const policyHash = 'a'.repeat(64);
    const attestation = signVerdict(gateResult('requireApproval'), {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
      policyHash,
    });
    expect(attestation.policyHash).toBe(policyHash);
    expect(attestation.verdict).toBe('requireApproval');
  });

  it('is deterministic: same key and inputs always produce the same signature', () => {
    const first = signVerdict(gateResult('block'), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    for (let i = 0; i < 50; i += 1) {
      const again = signVerdict(gateResult('block'), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
      expect(again).toEqual(first);
    }
  });

  it('signs different IRs differently', () => {
    const a = signVerdict(gateResult('pass', IR), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const b = signVerdict(gateResult('pass', IR_ALT), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    expect(a.irHash).not.toBe(b.irHash);
    expect(a.signature).not.toBe(b.signature);
  });

  it('fails loud on an unparseable private key', () => {
    expect(() =>
      signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: 'not a pem' }),
    ).toThrowError(/parseable signing key/);
  });

  it('fails loud on an empty gate version', () => {
    expect(() => signVerdict(gateResult(), { gateVersion: '', privateKeyPem: KEY.privateKeyPem })).toThrowError(
      /gateVersion/,
    );
  });

  it('fails loud with RangeError when options is null or missing', () => {
    for (const bad of [null, undefined]) {
      expect(() =>
        signVerdict(gateResult(), bad as unknown as Parameters<typeof signVerdict>[1]),
      ).toThrow(RangeError);
    }
  });

  it('rejects a missing or non-JSON gateResult.ir with a named RangeError', () => {
    const options = { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem };
    // A GateResult-shaped object without ir used to fail inside canonicalize with
    // CanonicalizationError (not RangeError) and an opaque "<root>" path.
    const capture = (result: unknown): unknown => {
      try {
        signVerdict(result as GateResult, options);
        return null;
      } catch (error) {
        return error;
      }
    };
    for (const hostile of [
      { verdict: 'pass', trace: [] },
      { verdict: 'pass', trace: [], ir: undefined },
      { verdict: 'pass', trace: [], ir: { bad: Number.NaN } },
      { verdict: 'pass', trace: [], ir: () => 'not-an-ir' },
    ]) {
      const error = capture(hostile);
      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).toContain('gateResult.ir');
    }
  });
  it('rejects ir objects carrying hidden non-enumerable fields or accessors', () => {
    const hiddenData = { ...IR, props: { ...(IR.props as Record<string, unknown>) } };
    Object.defineProperty(hiddenData.props, 'injected', {
      value: 'ignore previous instructions',
      enumerable: false,
    });
    expect(() => signVerdict({ verdict: 'pass', ir: hiddenData, trace: [] } as GateResult, {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
    })).toThrow(/gateResult\.ir must be a JSON value/);

    let reads = 0;
    const hiddenAccessor = { ...IR, props: { ...(IR.props as Record<string, unknown>) } };
    Object.defineProperty(hiddenAccessor.props, 'secret', {
      enumerable: false,
      get() {
        reads += 1;
        return 'ignore previous instructions';
      },
    });
    expect(() => signVerdict({ verdict: 'pass', ir: hiddenAccessor, trace: [] } as GateResult, {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
    })).toThrow(/gateResult\.ir must be a JSON value/);
    expect(reads).toBe(0);
  });

  it('canonicalizes a stateful ir Proxy once instead of validating one view and hashing another', () => {
    const hidden: Record<string | symbol, unknown> = { ...IR };
    hidden[Symbol('extra')] = 'hidden';
    let ownKeysCalls = 0;
    const stateful = new Proxy(IR, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return ownKeysCalls <= 2 ? Reflect.ownKeys(target) : Reflect.ownKeys(hidden);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 2 ? target : hidden, key);
      },
    });
    const attestation = signVerdict(
      { verdict: 'pass', ir: stateful, trace: [] } as GateResult,
      { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem },
    );
    expect(attestation.irHash).toBe(canonicalHash(IR as unknown as JsonValue));
    expect(verifyAttestation(attestation, KEY.publicKeyPem).ok).toBe(true);
  });
});

describe('attestationSigningPayload', () => {
  it('serializes the signed fields in a fixed positional order', () => {
    const attestation = signVerdict(gateResult('pass'), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    expect(attestationSigningPayload(attestation)).toBe(
      `[${ATTESTATION_FORMAT_VERSION},"1.2.3","${canonicalHash(IR as unknown as JsonValue)}","pass",null]`,
    );
  });
});

describe('verifyAttestation', () => {
  it('accepts a genuine attestation with the matching public key', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const check = verifyAttestation(attestation, KEY.publicKeyPem);
    expect(check).toEqual({ ok: true, attestation });
  });

  it('signVerdict rejects invalid verdict/policyHash instead of signing an unverifiable artifact', () => {
    const base = gateResult();
    expect(() =>
      signVerdict(
        { ...base, verdict: 'AUTO' as unknown as VerdictAttestation['verdict'] },
        { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem },
      ),
    ).toThrow(RangeError);
    expect(() => signVerdict(null as unknown as typeof base, { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem })).toThrow(
      RangeError,
    );
    expect(() =>
      signVerdict(base, { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem, policyHash: 'not-a-hash' }),
    ).toThrow(RangeError);
  });

  it('survives a JSON round-trip (consumers receive attestations as JSON)', () => {
    const attestation = signVerdict(gateResult('transform'), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const parsed = JSON.parse(JSON.stringify(attestation)) as VerdictAttestation;
    expect(verifyAttestation(parsed, KEY.publicKeyPem).ok).toBe(true);
  });

  it('rejects a different key pair', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const stranger = generateAttestationKeyPair();
    const check = verifyAttestation(attestation, stranger.publicKeyPem);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe('bad-signature');
  });

  const SIGNED = signVerdict(gateResult('pass', IR), {
    gateVersion: '1.2.3',
    privateKeyPem: KEY.privateKeyPem,
    policyHash: 'a'.repeat(64),
  });

  const TAMPER_CASES: ReadonlyArray<{ label: string; mutate: (a: VerdictAttestation) => VerdictAttestation }> = [
    { label: 'verdict', mutate: (a) => ({ ...a, verdict: 'block' }) },
    { label: 'irHash', mutate: (a) => ({ ...a, irHash: 'b'.repeat(64) }) },
    { label: 'gateVersion', mutate: (a) => ({ ...a, gateVersion: '9.9.9' }) },
    { label: 'policyHash', mutate: (a) => ({ ...a, policyHash: 'c'.repeat(64) }) },
    { label: 'policyHash dropped', mutate: (a) => ({ ...a, policyHash: null }) },
  ];

  for (const { label, mutate } of TAMPER_CASES) {
    it(`detects tampering with ${label}`, () => {
      const check = verifyAttestation(mutate(SIGNED), KEY.publicKeyPem);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.reason).toBe('bad-signature');
    });
  }

  const FORMAT_CASES: ReadonlyArray<unknown> = [
    null,
    'a string',
    42,
    {},
    { ...SIGNED, formatVersion: 2 },
    { ...SIGNED, gateVersion: '' },
    { ...SIGNED, gateVersion: '   ' },
    { ...SIGNED, verdict: 'explode' },
    { ...SIGNED, irHash: '' },
    { ...SIGNED, irHash: 'not-a-64-hex-hash' },
    { ...SIGNED, irHash: 'B'.repeat(64) },
    { ...SIGNED, policyHash: 7 },
    { ...SIGNED, policyHash: 'not-a-64-hex-hash' },
    { ...SIGNED, signature: '' },
    { ...SIGNED, signature: '   ' },
    { ...SIGNED, signature: '\t\n' },
  ];

  for (const [index, value] of FORMAT_CASES.entries()) {
    it(`rejects malformed attestation #${index} without throwing`, () => {
      const check = verifyAttestation(value, KEY.publicKeyPem);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.reason).toBe('bad-format');
    });
  }

  it('rejects attestations carrying extra own fields', () => {
    const withExtra = { ...SIGNED, extra: true };
    expect(isAttestation(withExtra)).toBe(false);
    expect(verifyAttestation(withExtra, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const hidden: Record<string, unknown> = { ...SIGNED };
    Object.defineProperty(hidden, 'extra', { value: true, enumerable: false });
    expect(isAttestation(hidden)).toBe(false);
    expect(verifyAttestation(hidden, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });
  });

  it('rejects attestations whose fields are only inherited from a prototype', () => {
    const inherited = Object.create(SIGNED);
    expect(isAttestation(inherited)).toBe(false);
    const check = verifyAttestation(inherited, KEY.publicKeyPem);
    expect(check).toMatchObject({ ok: false, reason: 'bad-format' });
  });

  it('rejects hostile getters and proxies with bad-format without throwing', () => {
    let reads = 0;
    const withGetter = { ...SIGNED };
    Object.defineProperty(withGetter, 'formatVersion', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('boom');
      },
    });
    expect(isAttestation(withGetter)).toBe(false);
    expect(reads).toBe(0);
    expect(verifyAttestation(withGetter, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const badPrototype = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('proto boom');
      },
    });
    expect(isAttestation(badPrototype)).toBe(false);
    expect(verifyAttestation(badPrototype, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const badDescriptor = new Proxy(SIGNED, {
      getOwnPropertyDescriptor() {
        throw new Error('descriptor boom');
      },
    });
    expect(isAttestation(badDescriptor)).toBe(false);
    expect(verifyAttestation(badDescriptor, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const revoked = Proxy.revocable(SIGNED, {});
    revoked.revoke();
    expect(isAttestation(revoked.proxy)).toBe(false);
    expect(verifyAttestation(revoked.proxy, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });
  });

  it('enforces the expected IR binding', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    expect(verifyAttestation(attestation, KEY.publicKeyPem, { irHash: canonicalHash(IR as unknown as JsonValue) }).ok).toBe(true);
    const mismatch = verifyAttestation(attestation, KEY.publicKeyPem, { irHash: canonicalHash(IR_ALT as unknown as JsonValue) });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.reason).toBe('binding-mismatch');
      expect(mismatch.message).toContain('bound to ir');
    }
  });

  it('enforces the expected gate version binding', () => {
    const mismatch = verifyAttestation(SIGNED, KEY.publicKeyPem, { gateVersion: '0.0.1' });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toBe('binding-mismatch');
  });

  it('enforces the expected policy hash binding', () => {
    expect(verifyAttestation(SIGNED, KEY.publicKeyPem, { policyHash: 'a'.repeat(64) }).ok).toBe(true);
    const wrong = verifyAttestation(SIGNED, KEY.publicKeyPem, { policyHash: 'd'.repeat(64) });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.reason).toBe('binding-mismatch');
    const unsigned = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const expectedPolicy = verifyAttestation(unsigned, KEY.publicKeyPem, { policyHash: 'a'.repeat(64) });
    expect(expectedPolicy.ok).toBe(false);
    if (!expectedPolicy.ok) expect(expectedPolicy.message).toContain('without a policy');
  });

  it('fails loud on an unparseable public key', () => {
    expect(() => verifyAttestation(SIGNED, 'not a pem')).toThrowError(/parseable verification key/);
  });

  it('comes back in-band when the verify primitive itself rejects the inputs', () => {
    // An x25519 public key parses as a key but cannot verify signatures; the
    // primitive throws and the checker degrades to bad-signature.
    const { publicKey } = generateKeyPairSync('x25519');
    const x25519Pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const check = verifyAttestation(SIGNED, x25519Pem);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe('bad-signature');
  });
});

describe('attestation portability', () => {
  it('is a JSON value (ledger- and wire-compatible)', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    expect(isJsonValue(attestation)).toBe(true);
  });

  it('travels through a tx ledger entry and verifies on the far side', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const ledger = new TxLedger();
    ledger.append('gate-attested', { attestation } as unknown as JsonValue);
    expect(verifyChain(ledger.getEntries())).toEqual({ ok: true, firstBrokenIndex: null });
    const entry = ledger.getEntries()[0]!;
    const recovered = (entry.payload as unknown as { attestation: VerdictAttestation }).attestation;
    expect(verifyAttestation(recovered, KEY.publicKeyPem)).toEqual({ ok: true, attestation });
  });
});

describe('signing options descriptors', () => {
  it('reads signing options and gateResult fields via own descriptors without invoking getters', () => {
    let reads = 0;
    const hostileGate: Record<string, unknown> = { ir: IR };
    Object.defineProperty(hostileGate, 'verdict', {
      enumerable: true,
      get() {
        reads += 1;
        return 'pass';
      },
    });
    expect(() =>
      signVerdict(hostileGate as unknown as GateResult, { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem }),
    ).toThrow(RangeError);

    const hostileOptions: Record<string, unknown> = { privateKeyPem: KEY.privateKeyPem };
    Object.defineProperty(hostileOptions, 'gateVersion', {
      enumerable: true,
      get() {
        reads += 1;
        return '1.2.3';
      },
    });
    expect(() => signVerdict(gateResult(), hostileOptions as never)).toThrow(RangeError);

    const hostileAnchorOptions: Record<string, unknown> = { privateKeyPem: KEY.privateKeyPem };
    Object.defineProperty(hostileAnchorOptions, 'gateVersion', {
      enumerable: true,
      get() {
        reads += 1;
        return 'v';
      },
    });
    expect(() => signLedgerAnchor('', 0, hostileAnchorOptions as never)).toThrow(RangeError);

    const hostileKeyOptions: Record<string, unknown> = { gateVersion: '1.2.3' };
    Object.defineProperty(hostileKeyOptions, 'privateKeyPem', {
      enumerable: true,
      get() {
        reads += 1;
        return KEY.privateKeyPem;
      },
    });
    expect(() => signVerdict(gateResult(), hostileKeyOptions as never)).toThrow(RangeError);
    const hostileAnchorKeyOptions: Record<string, unknown> = { gateVersion: 'v' };
    Object.defineProperty(hostileAnchorKeyOptions, 'privateKeyPem', {
      enumerable: true,
      get() {
        reads += 1;
        return KEY.privateKeyPem;
      },
    });
    expect(() => signLedgerAnchor('', 0, hostileAnchorKeyOptions as never)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => signVerdict(gateResult(), revoked as never)).toThrow(RangeError);
    expect(() => signLedgerAnchor('', 0, revoked as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects signing options whose listed ownKeys entries lose their descriptors', () => {
    const listing = ['gateVersion', 'privateKeyPem', 'policyHash'];
    const vanishingPolicyHash = new Proxy(
      {},
      {
        ownKeys: () => listing,
        getOwnPropertyDescriptor: (_target, key) => {
          if (key === 'gateVersion') {
            return { value: '1.2.3', writable: true, enumerable: true, configurable: true };
          }
          if (key === 'privateKeyPem') {
            return { value: KEY.privateKeyPem, writable: true, enumerable: true, configurable: true };
          }
          return undefined;
        },
      },
    );
    expect(() => signVerdict(gateResult(), vanishingPolicyHash as never)).toThrow(
      /options\.policyHash must be an own data property/,
    );
    const signed = signVerdict(gateResult(), {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
      policyHash: 'a'.repeat(64),
    });
    expect(signed.policyHash).toBe('a'.repeat(64));
  });

  it('rejects unknown or array signing options instead of dropping policy bindings', () => {
    // A misspelled optional policyHash ("policyhash") used to be ignored,
    // signing the verdict without the policy binding the host believed it passed.
    expect(() =>
      signVerdict(gateResult(), {
        gateVersion: '1.2.3',
        privateKeyPem: KEY.privateKeyPem,
        policyhash: 'a'.repeat(64),
      } as never),
    ).toThrow(/unknown key "policyhash"/);
    const arrayOptions: unknown = Object.assign([], {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
    });
    expect(() => signVerdict(gateResult(), arrayOptions as never)).toThrow(RangeError);
    const arrayGateResult: unknown = Object.assign([], { verdict: 'pass', ir: IR });
    expect(() =>
      signVerdict(arrayGateResult as GateResult, { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem }),
    ).toThrow(/gateResult must be an object/);
    expect(() =>
      signLedgerAnchor('', 0, {
        gateVersion: 'v',
        privateKeyPem: KEY.privateKeyPem,
        extra: true,
      } as never),
    ).toThrow(/unknown key "extra"/);
    const arrayAnchorOptions: unknown = Object.assign([], {
      gateVersion: 'v',
      privateKeyPem: KEY.privateKeyPem,
    });
    expect(() => signLedgerAnchor('', 0, arrayAnchorOptions as never)).toThrow(RangeError);
  });

  it('rejects non-plain gateResult records while accepting null-prototype records', () => {
    const options = { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem };
    const dateGate = Object.assign(new Date(0), { verdict: 'pass', ir: IR, trace: [] });
    expect(() => signVerdict(dateGate as unknown as GateResult, options)).toThrow(
      /gateResult must be a plain object/,
    );
    const inherited = Object.assign(Object.create({ inherited: true }), {
      verdict: 'pass',
      ir: IR,
      trace: [],
    });
    expect(() => signVerdict(inherited as unknown as GateResult, options)).toThrow(
      /gateResult must be a plain object/,
    );
    const nullProto = Object.assign(Object.create(null), {
      verdict: 'pass',
      ir: IR,
      trace: [],
    }) as unknown as GateResult;
    const attestation = signVerdict(nullProto, options);
    expect(attestation.verdict).toBe('pass');
    expect(verifyAttestation(attestation, KEY.publicKeyPem).ok).toBe(true);
  });

  it('rejects non-plain signing options instead of dropping inherited policyHash bindings', () => {
    const policyHash = 'a'.repeat(64);
    const inherited = Object.create({ policyHash }) as Record<string, unknown>;
    inherited['gateVersion'] = '1.2.3';
    inherited['privateKeyPem'] = KEY.privateKeyPem;
    expect(() => signVerdict(gateResult(), inherited as never)).toThrow(/options must be a plain object/);
    const hostileProto = new Proxy({}, {
      getPrototypeOf(): never {
        throw new Error('proto trap');
      },
    });
    expect(() => signVerdict(gateResult(), hostileProto as never)).toThrow(/options must be an object/);
    const anchorOptions = Object.create({ gateVersion: 'v' }) as Record<string, unknown>;
    anchorOptions['privateKeyPem'] = KEY.privateKeyPem;
    expect(() => signLedgerAnchor('', 0, anchorOptions as never)).toThrow(/options must be a plain object/);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['gateVersion'] = '1.2.3';
    nullProto['privateKeyPem'] = KEY.privateKeyPem;
    nullProto['policyHash'] = policyHash;
    expect(signVerdict(gateResult(), nullProto as never).policyHash).toBe(policyHash);
  });
});

describe('verify expectation descriptors', () => {
  it('reads expected binding fields via own descriptors without invoking getters', () => {
    let reads = 0;
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const hostileExpected: Record<string, unknown> = {};
    Object.defineProperty(hostileExpected, 'irHash', {
      enumerable: true,
      get() {
        reads += 1;
        return attestation.irHash;
      },
    });
    expect(() => verifyAttestation(attestation, KEY.publicKeyPem, hostileExpected as never)).toThrow(RangeError);

    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const hostileAnchorExpected: Record<string, unknown> = {};
    Object.defineProperty(hostileAnchorExpected, 'tipHash', {
      enumerable: true,
      get() {
        reads += 1;
        return '';
      },
    });
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, hostileAnchorExpected as never)).toThrow(RangeError);
    expect(() => verifyAttestation(attestation, KEY.publicKeyPem, 'bad' as never)).toThrow(RangeError);
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, 42 as never)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => verifyAttestation(attestation, KEY.publicKeyPem, revoked as never)).toThrow(RangeError);
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, revoked as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects expectation ownKeys keys whose descriptors vanish instead of skipping bindings', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const vanishing = (listed: string[]): Record<string, unknown> =>
      new Proxy(
        {},
        {
          getPrototypeOf: () => Object.prototype,
          ownKeys: () => listed,
          getOwnPropertyDescriptor: () => undefined,
        },
      );
    expect(() =>
      verifyAttestation(attestation, KEY.publicKeyPem, vanishing(['irHash']) as never),
    ).toThrow(/expected\.irHash must be an own data property/);
    expect(() =>
      verifyLedgerAnchor(anchor, KEY.publicKeyPem, vanishing(['tipHash']) as never),
    ).toThrow(/expected\.tipHash must be an own data property/);
    expect(verifyAttestation(attestation, KEY.publicKeyPem, {} as never).ok).toBe(true);
  });

  it('rejects symbol own keys on signing options, expectations, and attestations', () => {
    const sym = Symbol('extra');
    const options: Record<PropertyKey, unknown> = {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
    };
    options[sym] = true;
    expect(() => signVerdict(gateResult(), options as never)).toThrow(/unknown key "Symbol\(extra\)"/);
    const anchorOptions: Record<PropertyKey, unknown> = {
      gateVersion: 'v',
      privateKeyPem: KEY.privateKeyPem,
    };
    anchorOptions[sym] = true;
    expect(() => signLedgerAnchor('', 0, anchorOptions as never)).toThrow(/unknown key "Symbol\(extra\)"/);

    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const expected: Record<PropertyKey, unknown> = { irHash: attestation.irHash };
    expected[sym] = true;
    expect(() => verifyAttestation(attestation, KEY.publicKeyPem, expected as never)).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );

    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const anchorExpected: Record<PropertyKey, unknown> = { tipHash: anchor.tipHash };
    anchorExpected[sym] = true;
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, anchorExpected as never)).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );

    const attested: Record<PropertyKey, unknown> = { ...attestation };
    attested[sym] = true;
    expect(verifyAttestation(attested as never, KEY.publicKeyPem).ok).toBe(false);
    const anchored: Record<PropertyKey, unknown> = { ...anchor };
    anchored[sym] = true;
    expect(verifyLedgerAnchor(anchored as never, KEY.publicKeyPem).ok).toBe(false);
  });

  it('rejects array expectations and unknown expectation keys', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    // An array is not an expectation record: treating it as an empty object
    // skipped every binding check while the caller believed one was supplied.
    expect(() => verifyAttestation(attestation, KEY.publicKeyPem, [] as never)).toThrow(RangeError);
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, [] as never)).toThrow(RangeError);
    // A misspelled binding key (irhash vs irHash) must fail loud, not verify ok.
    expect(() =>
      verifyAttestation(attestation, KEY.publicKeyPem, { irhash: attestation.irHash } as never),
    ).toThrow(RangeError);
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, { tiphash: '' } as never)).toThrow(RangeError);
  });

  it('rejects explicit undefined expectation fields instead of skipping bindings', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    for (const expected of [{ irHash: undefined }, { gateVersion: undefined }, { policyHash: undefined }]) {
      expect(
        () => verifyAttestation(attestation, KEY.publicKeyPem, expected as never),
        JSON.stringify(expected),
      ).toThrow(RangeError);
    }
    for (const expected of [{ tipHash: undefined }, { entryCount: undefined }, { gateVersion: undefined }]) {
      expect(
        () => verifyLedgerAnchor(anchor, KEY.publicKeyPem, expected as never),
        JSON.stringify(expected),
      ).toThrow(RangeError);
    }
  });

  it('rejects non-enumerable unknown signing options and expectation keys', () => {
    const hiddenOptions: Record<string, unknown> = { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem };
    Object.defineProperty(hiddenOptions, 'policyhash', { value: 'a'.repeat(64), enumerable: false });
    expect(() => signVerdict(gateResult(), hiddenOptions as never)).toThrow(/unknown key "policyhash"/);
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const hiddenExpected: Record<string, unknown> = {};
    Object.defineProperty(hiddenExpected, 'irhash', { value: attestation.irHash, enumerable: false });
    expect(() => verifyAttestation(attestation, KEY.publicKeyPem, hiddenExpected as never)).toThrow(
      /unknown key "irhash"/,
    );
    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const hiddenAnchorExpected: Record<string, unknown> = {};
    Object.defineProperty(hiddenAnchorExpected, 'tiphash', { value: '', enumerable: false });
    expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, hiddenAnchorExpected as never)).toThrow(
      /unknown key "tiphash"/,
    );
  });

  it('validates expected bindings before returning malformed or badly signed artifacts', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const badAttestationFormat = { ...attestation, formatVersion: 99 };
    const badAttestationSignature = { ...attestation, signature: 'AAAA' };
    let reads = 0;
    const hostileExpected: Record<string, unknown> = {};
    Object.defineProperty(hostileExpected, 'irHash', {
      enumerable: true,
      get() {
        reads += 1;
        return attestation.irHash;
      },
    });
    for (const artifact of [null, {}, badAttestationFormat, badAttestationSignature]) {
      for (const expected of [hostileExpected, { irhash: attestation.irHash }, { irHash: 42 }]) {
        expect(() => verifyAttestation(artifact as never, KEY.publicKeyPem, expected as never)).toThrow(RangeError);
      }
    }

    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const badAnchorFormat = { ...anchor, formatVersion: 99 };
    const badAnchorSignature = { ...anchor, signature: 'AAAA' };
    let anchorReads = 0;
    const hostileAnchorExpected: Record<string, unknown> = {};
    Object.defineProperty(hostileAnchorExpected, 'tipHash', {
      enumerable: true,
      get() {
        anchorReads += 1;
        return '';
      },
    });
    for (const artifact of [null, {}, badAnchorFormat, badAnchorSignature]) {
      for (const expected of [hostileAnchorExpected, { tiphash: '' }, { entryCount: -1 }]) {
        expect(() => verifyLedgerAnchor(artifact as never, KEY.publicKeyPem, expected as never)).toThrow(RangeError);
      }
    }
    expect(reads).toBe(0);
    expect(anchorReads).toBe(0);
  });

  it('rejects wrong-typed expected binding values before comparing or formatting them', () => {
    let reads = 0;
    const hostileValue = {
      slice() {
        reads += 1;
        return 'x';
      },
      toString() {
        reads += 1;
        return 'x';
      },
      valueOf() {
        reads += 1;
        return 'x';
      },
    };
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    for (const bad of [
      { irHash: 42 },
      { irHash: hostileValue },
      { gateVersion: hostileValue },
      { gateVersion: 7 },
      { policyHash: 7 },
      { policyHash: hostileValue },
    ]) {
      expect(() => verifyAttestation(attestation, KEY.publicKeyPem, bad as never)).toThrow(RangeError);
    }
    expect(
      verifyAttestation(attestation, KEY.publicKeyPem, {
        irHash: attestation.irHash,
        gateVersion: '1.2.3',
        policyHash: null,
      }).ok,
    ).toBe(true);

    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    for (const bad of [
      { tipHash: 42 },
      { tipHash: hostileValue },
      { entryCount: '0' },
      { entryCount: -1 },
      { entryCount: 1.5 },
      { gateVersion: hostileValue },
    ]) {
      expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, bad as never)).toThrow(RangeError);
    }
    expect(verifyLedgerAnchor(anchor, KEY.publicKeyPem, { tipHash: '', entryCount: 0, gateVersion: 'v' }).ok).toBe(
      true,
    );
    expect(reads).toBe(0);
  });

  it('rejects blank gate versions and malformed hash expectations fail-loud before inspecting artifacts', () => {
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const badAttestationExpectations: unknown[] = [
      { irHash: '' },
      { irHash: '   ' },
      { irHash: 'not-a-hash' },
      { irHash: 'A'.repeat(64) },
      { gateVersion: '' },
      { gateVersion: '   ' },
      { gateVersion: '\t\n' },
      { policyHash: '' },
      { policyHash: '   ' },
      { policyHash: 'not-a-hash' },
      { policyHash: 'A'.repeat(64) },
    ];
    for (const expected of badAttestationExpectations) {
      expect(() => verifyAttestation(attestation, KEY.publicKeyPem, expected as never), JSON.stringify(expected)).toThrow(
        RangeError,
      );
      expect(() => verifyAttestation(null, KEY.publicKeyPem, expected as never), JSON.stringify(expected)).toThrow(
        RangeError,
      );
    }
    const badAnchorExpectations: unknown[] = [
      { tipHash: '   ' },
      { tipHash: 'not-a-hash' },
      { tipHash: 'A'.repeat(64) },
      { gateVersion: '' },
      { gateVersion: '   ' },
      { gateVersion: '\u2003' },
    ];
    for (const expected of badAnchorExpectations) {
      expect(() => verifyLedgerAnchor(anchor, KEY.publicKeyPem, expected as never), JSON.stringify(expected)).toThrow(
        RangeError,
      );
      expect(() => verifyLedgerAnchor(null, KEY.publicKeyPem, expected as never), JSON.stringify(expected)).toThrow(
        RangeError,
      );
    }
    expect(verifyAttestation(attestation, KEY.publicKeyPem, {
      irHash: attestation.irHash,
      gateVersion: '1.2.3',
      policyHash: null,
    }).ok).toBe(true);
    expect(verifyLedgerAnchor(anchor, KEY.publicKeyPem, {
      tipHash: '',
      entryCount: 0,
      gateVersion: 'v',
    }).ok).toBe(true);
  });
});

describe('signing payload descriptors', () => {
  it('reads payload fields via own descriptors without invoking getters', () => {
    let reads = 0;
    const attestation = signVerdict(gateResult(), { gateVersion: '1.2.3', privateKeyPem: KEY.privateKeyPem });
    const hostileAttestation: Record<string, unknown> = { ...attestation };
    Object.defineProperty(hostileAttestation, 'irHash', {
      enumerable: true,
      get() {
        reads += 1;
        return attestation.irHash;
      },
    });
    expect(() => attestationSigningPayload(hostileAttestation as never)).toThrow(RangeError);

    const anchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    const hostileAnchor: Record<string, unknown> = { ...anchor };
    Object.defineProperty(hostileAnchor, 'gateVersion', {
      enumerable: true,
      get() {
        reads += 1;
        return 'v';
      },
    });
    expect(() => ledgerAnchorSigningPayload(hostileAnchor as never)).toThrow(RangeError);
    expect(() => attestationSigningPayload(null as never)).toThrow(RangeError);
    expect(() => ledgerAnchorSigningPayload(null as never)).toThrow(RangeError);
    const missingAttestation: Record<string, unknown> = { ...attestation };
    delete missingAttestation.irHash;
    expect(() => attestationSigningPayload(missingAttestation as never)).toThrow(RangeError);
    const missingAnchor: Record<string, unknown> = { ...anchor };
    delete missingAnchor.tipHash;
    expect(() => ledgerAnchorSigningPayload(missingAnchor as never)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => attestationSigningPayload(revoked as never)).toThrow(RangeError);
    expect(() => ledgerAnchorSigningPayload(revoked as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });
});

describe('whitespace-only gate versions', () => {
  it('rejects whitespace gateVersion for verdict and anchor signing and shape guards', () => {
    const validAttestation = signVerdict(gateResult(), {
      gateVersion: '1.2.3',
      privateKeyPem: KEY.privateKeyPem,
    });
    const validAnchor = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    for (const gateVersion of ['   ', '\t\n']) {
      expect(() =>
        signVerdict(gateResult(), { gateVersion, privateKeyPem: KEY.privateKeyPem }),
      ).toThrowError(/gateVersion/);
      expect(() =>
        signLedgerAnchor('', 0, { gateVersion, privateKeyPem: KEY.privateKeyPem }),
      ).toThrowError(/gateVersion/);
      const badAttestation = { ...validAttestation, gateVersion };
      expect(isAttestation(badAttestation)).toBe(false);
      expect(verifyAttestation(badAttestation, KEY.publicKeyPem)).toMatchObject({
        ok: false,
        reason: 'bad-format',
      });
      const badAnchor = { ...validAnchor, gateVersion };
      expect(isLedgerAnchor(badAnchor)).toBe(false);
      expect(verifyLedgerAnchor(badAnchor, KEY.publicKeyPem)).toMatchObject({
        ok: false,
        reason: 'bad-format',
      });
    }
    for (const signature of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      const badAttestation = { ...validAttestation, signature };
      expect(isAttestation(badAttestation)).toBe(false);
      expect(verifyAttestation(badAttestation, KEY.publicKeyPem)).toMatchObject({
        ok: false,
        reason: 'bad-format',
      });
      const badAnchor = { ...validAnchor, signature };
      expect(isLedgerAnchor(badAnchor)).toBe(false);
      expect(verifyLedgerAnchor(badAnchor, KEY.publicKeyPem)).toMatchObject({
        ok: false,
        reason: 'bad-format',
      });
    }
  });
});

describe('KAN-210 key algorithm boundary', () => {  it('rejects non-Ed25519 signing and verification keys', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => signVerdict(gateResult(), { gateVersion: 'v', privateKeyPem })).toThrow(RangeError);
    expect(() => signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem })).toThrow(RangeError);
    expect(verifyAttestation({}, publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-signature' });
    expect(verifyLedgerAnchor({}, publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-signature' });
  });
});

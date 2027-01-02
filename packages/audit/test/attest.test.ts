import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { generateAttestationKeyPair, signVerdict } from '@genui/attest';
import type { AttestationKeyPair } from '@genui/attest';
import { BASELINE_A11Y, compilePolicy, evaluatePolicy } from '@genui/policy';
import { runAudit } from '../src/analyze';
import type { AuditRun } from '../src/analyze';
import {
  AUDIT_BUNDLE_FORMAT_VERSION,
  buildAuditBundle,
  isAuditBundle,
  verifyAuditBundle,
  verifyBundleAgainstReport,
} from '../src/attest';
import type { AuditAttestationBundle, BuildBundleOptions, VerifyBundleOptions } from '../src/attest';
import type { PolicyMeta } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const officialFixtures = join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official');
const PASSING_SPEC = readFileSync(join(officialFixtures, 'basic-v1', '00_simple-text.json'), 'utf8');
const EMPTY_SPEC = '[]';

const MULTI_SURFACE_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 'one', components: [{ id: 'root', component: 'Text', text: 'first' }] },
  },
  {
    version: '1.0',
    createSurface: { surfaceId: 'two', components: [{ id: 'root', component: 'Card' }] },
  },
]);

const DELETED_SURFACE_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 'kept', components: [{ id: 'root', component: 'Text', text: 'kept' }] },
  },
  {
    version: '1.0',
    createSurface: { surfaceId: 'gone', components: [{ id: 'root', component: 'Card' }] },
  },
  { version: '1.0', deleteSurface: { surfaceId: 'gone' } },
]);
const DELETED_ONLY_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 'gone', components: [{ id: 'root', component: 'Card' }] },
  },
  { version: '1.0', deleteSurface: { surfaceId: 'gone' } },
]);

describe('audit attestation bundles', () => {
  let pair: AttestationKeyPair;
  let otherPair: AttestationKeyPair;

  beforeAll(() => {
    pair = generateAttestationKeyPair();
    otherPair = generateAttestationKeyPair();
  });

  function signRun(run: AuditRun, policyHash?: string): AuditAttestationBundle {
    return buildAuditBundle(run, {
      gateVersion: 'v-test',
      privateKeyPem: pair.privateKeyPem,
      ...(policyHash !== undefined ? { policyHash } : {}),
    });
  }

  it('reads build options via own data descriptors without running getters', () => {
    const run = runAudit(PASSING_SPEC);
    let reads = 0;
    for (const field of ['gateVersion', 'privateKeyPem', 'policyHash'] as const) {
      const options: Record<string, unknown> = {};
      Object.defineProperty(options, field, {
        enumerable: true,
        get() {
          reads += 1;
          if (field === 'gateVersion') return 'v-test';
          if (field === 'privateKeyPem') return pair.privateKeyPem;
          return 'a'.repeat(64);
        },
      });
      expect(() => buildAuditBundle(run, options as unknown as BuildBundleOptions)).toThrow(RangeError);
    }
    const { proxy: revoked, revoke } = Proxy.revocable({ gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem }, {});
    revoke();
    expect(() => buildAuditBundle(run, revoked as unknown as BuildBundleOptions)).toThrow(RangeError);
    expect(() => buildAuditBundle(run, { privateKeyPem: pair.privateKeyPem } as BuildBundleOptions)).toThrow();
    expect(() => buildAuditBundle(run, { gateVersion: 'v-test' } as BuildBundleOptions)).toThrow();
    expect(reads).toBe(0);
    expect(buildAuditBundle(run, { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem }).attestations).toHaveLength(1);
  });

  it('rejects unknown build option keys instead of silently dropping the policy binding', () => {
    const run = runAudit(PASSING_SPEC);
    // "policyhash" (typo) used to be ignored: the bundle was signed without the
    // policy binding (policyHash: null) while the host believed it was bound.
    expect(() =>
      buildAuditBundle(run, {
        gateVersion: 'v-test',
        privateKeyPem: pair.privateKeyPem,
        policyhash: 'a'.repeat(64),
      } as unknown as BuildBundleOptions),
    ).toThrow(RangeError);
    expect(() =>
      buildAuditBundle(run, {
        gateVersion: 'v-test',
        privateKeyPem: pair.privateKeyPem,
        extra: true,
      } as unknown as BuildBundleOptions),
    ).toThrow(RangeError);
  });
  it('signs one attestation per live surface with a tree', () => {
    const run = runAudit(MULTI_SURFACE_SPEC);
    const bundle = signRun(run);
    expect(isAuditBundle(bundle)).toBe(true);
    expect(bundle.formatVersion).toBe(AUDIT_BUNDLE_FORMAT_VERSION);
    expect(bundle.gateVersion).toBe('v-test');
    expect(bundle.inputSha256).toBe(run.report.inputSha256);
    expect(bundle.policyHash).toBeNull();
    expect(bundle.attestations).toHaveLength(2);
    for (const [index, surface] of run.report.surfaces.entries()) {
      const entry = bundle.attestations[index]!;
      expect(entry.surfaceId).toBe(surface.surfaceId);
      expect(entry.irHash).toBe(surface.irHash);
      expect(entry.attestation.irHash).toBe(surface.irHash);
      expect(entry.attestation.verdict).toBe(surface.verdict);
      expect(entry.attestation.gateVersion).toBe('v-test');
      expect(entry.attestation.policyHash).toBeNull();
    }
  });

  it('is deterministic: the same run and key produce the identical bundle', () => {
    const first = signRun(runAudit(PASSING_SPEC));
    const second = signRun(runAudit(PASSING_SPEC));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('does not attest deleted surfaces (protocol outcomes, not rendered UI)', () => {
    const run = runAudit(DELETED_SURFACE_SPEC);
    expect(run.report.liveSurfaceCount).toBe(1);
    const bundle = signRun(run);
    expect(bundle.attestations).toHaveLength(1);
    expect(bundle.attestations[0]!.surfaceId).toBe('kept');
  });

  it('embeds the policy hash when a policy pack was active', () => {
    const compiled = compilePolicy(BASELINE_A11Y);
    const run = runAudit(PASSING_SPEC, {
      policy: (ir) => evaluatePolicy(compiled, ir),
      policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
    });
    const bundle = signRun(run, compiled.policyHash);
    expect(bundle.policyHash).toBe(compiled.policyHash);
    expect(bundle.attestations[0]!.attestation.policyHash).toBe(compiled.policyHash);
  });

  it('verifies a bundle against the re-run spec (binding + verdict reproducibility)', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const check = verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC });
    expect(check).toMatchObject({
      ok: true,
      verifiedCount: 1,
      gateVersion: 'v-test',
      inputSha256: runAudit(PASSING_SPEC).report.inputSha256,
      verdictChecked: true,
    });
  });

  it('verifies signatures only when no spec is given', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const check = verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem });
    expect(check).toMatchObject({ ok: true, verifiedCount: 1, verdictChecked: false, inputSha256: null });
  });

  it('survives a JSON round-trip (portable wire artifact)', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const roundTripped = JSON.parse(JSON.stringify(bundle)) as unknown;
    expect(isAuditBundle(roundTripped)).toBe(true);
    const check = verifyAuditBundle(roundTripped, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC });
    expect(check.ok).toBe(true);
  });

  it('rejects a wrong key with bad-signature', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const check = verifyAuditBundle(bundle, { publicKeyPem: otherPair.publicKeyPem, rawSpec: PASSING_SPEC });
    expect(check).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('rejects a tampered signature with bad-signature', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const tampered = JSON.parse(JSON.stringify(bundle)) as AuditAttestationBundle;
    tampered.attestations[0]!.attestation.signature = 'AAAA';
    const check = verifyAuditBundle(tampered, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC });
    expect(check).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('rejects malformed bundles with bad-format and never throws', () => {
    const signed = signRun(runAudit(PASSING_SPEC)) as unknown as Record<string, unknown>;
    const candidates: unknown[] = [
      null,
      42,
      'not a bundle',
      {},
      { ...signed, formatVersion: 2 },
      { ...signed, gateVersion: 42 },
      { ...signed, gateVersion: '' },
      { ...signed, inputSha256: 42 },
      { ...signed, inputSha256: '' },
      { ...signed, inputSha256: 'not-a-64-hex-hash' },
      { ...signed, policyHash: 42 },
      { ...signed, policyHash: 'not-a-64-hex-hash' },
      { ...signed, attestations: 'nope' },
    ];
    for (const candidate of candidates) {
      expect(isAuditBundle(candidate)).toBe(false);
      const check = verifyAuditBundle(candidate, { publicKeyPem: pair.publicKeyPem });
      expect(check).toMatchObject({ ok: false, reason: 'bad-format' });
    }
  });

  it('rejects unknown keys in bundles, entries, and attestations with bad-format', () => {
    const signed = signRun(runAudit(PASSING_SPEC));
    const validEntry = signed.attestations[0]!;
    const withBundleExtra = { ...signed, extra: true };
    expect(isAuditBundle(withBundleExtra)).toBe(false);
    expect(verifyAuditBundle(withBundleExtra, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    const withEntryExtra = { ...signed, attestations: [{ ...validEntry, extra: true }] };
    expect(isAuditBundle(withEntryExtra)).toBe(false);
    expect(verifyAuditBundle(withEntryExtra, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    const withAttestationExtra = {
      ...signed,
      attestations: [{ ...validEntry, attestation: { ...validEntry.attestation, extra: true } }],
    };
    expect(isAuditBundle(withAttestationExtra)).toBe(false);
    expect(verifyAuditBundle(withAttestationExtra, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('rejects hostile bundle getters, entries, arrays and proxies with bad-format without throwing', () => {
    const signed = signRun(runAudit(PASSING_SPEC));
    const base = signed as unknown as Record<string, unknown>;
    const validEntry = (base['attestations'] as Array<Record<string, unknown>>)[0]!;
    const validAttestation = validEntry['attestation'] as Record<string, unknown>;

    let bundleReads = 0;
    const withBundleGetter = { ...signed };
    Object.defineProperty(withBundleGetter, 'gateVersion', {
      enumerable: true,
      get() {
        bundleReads += 1;
        throw new Error('bundle boom');
      },
    });
    expect(isAuditBundle(withBundleGetter)).toBe(false);
    expect(bundleReads).toBe(0);
    expect(verifyAuditBundle(withBundleGetter, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    let entryReads = 0;
    const withEntryGetter = { ...validEntry };
    Object.defineProperty(withEntryGetter, 'surfaceId', {
      enumerable: true,
      get() {
        entryReads += 1;
        throw new Error('entry boom');
      },
    });
    const entryCandidate = { ...signed, attestations: [withEntryGetter] };
    expect(isAuditBundle(entryCandidate)).toBe(false);
    expect(entryReads).toBe(0);
    expect(verifyAuditBundle(entryCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    let attestationReads = 0;
    const withAttestationGetter = { ...validAttestation };
    Object.defineProperty(withAttestationGetter, 'irHash', {
      enumerable: true,
      get() {
        attestationReads += 1;
        throw new Error('attestation boom');
      },
    });
    const attestationCandidate = {
      ...signed,
      attestations: [{ ...validEntry, attestation: withAttestationGetter }],
    };
    expect(isAuditBundle(attestationCandidate)).toBe(false);
    expect(attestationReads).toBe(0);
    expect(verifyAuditBundle(attestationCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const withArrayGetter = [...signed.attestations];
    Object.defineProperty(withArrayGetter, '0', {
      enumerable: true,
      get() {
        throw new Error('array boom');
      },
    });
    const arrayCandidate = { ...signed, attestations: withArrayGetter };
    expect(isAuditBundle(arrayCandidate)).toBe(false);
    expect(verifyAuditBundle(arrayCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const badPrototype = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('proto boom');
      },
    });
    expect(isAuditBundle(badPrototype)).toBe(false);
    expect(verifyAuditBundle(badPrototype, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const sparseTarget = new Array(20_000);
    let sparseDescriptorCalls = 0;
    const sparseAttestations = new Proxy(sparseTarget, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(target, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          sparseDescriptorCalls += 1;
          return { value: validEntry, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    const sparseCandidate = { ...signed, attestations: sparseAttestations };
    expect(isAuditBundle(sparseCandidate)).toBe(false);
    expect(sparseDescriptorCalls).toBe(0);
    expect(verifyAuditBundle(sparseCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const badDescriptorArray = new Proxy(signed.attestations, {
      getOwnPropertyDescriptor() {
        throw new Error('array descriptor boom');
      },
    });
    const proxyArrayCandidate = { ...signed, attestations: badDescriptorArray };
    expect(isAuditBundle(proxyArrayCandidate)).toBe(false);
    expect(verifyAuditBundle(proxyArrayCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const hostileBundle = new Proxy(signed, {
      getOwnPropertyDescriptor() {
        throw new Error('bundle descriptor boom');
      },
    });
    expect(isAuditBundle(hostileBundle)).toBe(false);
    expect(verifyAuditBundle(hostileBundle, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const revokedBundle = Proxy.revocable(signed, {});
    revokedBundle.revoke();
    expect(isAuditBundle(revokedBundle.proxy)).toBe(false);
    expect(verifyAuditBundle(revokedBundle.proxy, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const revokedArray = Proxy.revocable([...signed.attestations], {});
    revokedArray.revoke();
    const revokedArrayCandidate = { ...signed, attestations: revokedArray.proxy };
    expect(isAuditBundle(revokedArrayCandidate)).toBe(false);
    expect(verifyAuditBundle(revokedArrayCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const revokedEntry = Proxy.revocable(validEntry, {});
    revokedEntry.revoke();
    const revokedEntryCandidate = { ...signed, attestations: [revokedEntry.proxy] };
    expect(isAuditBundle(revokedEntryCandidate)).toBe(false);
    expect(verifyAuditBundle(revokedEntryCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('snapshots closed bundle records from one descriptor read per key', () => {
    let descriptorReads = 0;
    const once = <T extends object>(target: T): T => {
      const reads = new Map<PropertyKey, number>();
      return new Proxy(target, {
        ownKeys(t) {
          return Reflect.ownKeys(t);
        },
        getOwnPropertyDescriptor(t, key) {
          const count = reads.get(key) ?? 0;
          reads.set(key, count + 1);
          descriptorReads += 1;
          if (count >= 1) return undefined;
          return Reflect.getOwnPropertyDescriptor(t, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      });
    };
    const signed = signRun(runAudit(PASSING_SPEC));
    const entries = signed.attestations.map((entry) => {
      const attestation = once(entry.attestation);
      return once({ ...entry, attestation });
    });
    const wrapped = once({ ...signed, attestations: entries });
    expect(isAuditBundle(wrapped)).toBe(true);
    expect(descriptorReads).toBe(5 + signed.attestations.length * 9);
  });

  it('rejects bundle attestations arrays carrying extra own named or symbol properties', () => {
    const signed = signRun(runAudit(PASSING_SPEC));
    for (const enumerable of [true, false]) {
      const extra = [...signed.attestations];
      Object.defineProperty(extra, 'extra', { value: 'hidden', enumerable, configurable: true });
      const candidate = { ...signed, attestations: extra };
      expect(isAuditBundle(candidate)).toBe(false);
      expect(verifyAuditBundle(candidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
        ok: false,
        reason: 'bad-format',
      });
    }
    const symbolExtra = [...signed.attestations] as unknown[] & Record<symbol, unknown>;
    symbolExtra[Symbol('extra')] = 'hidden';
    const symbolCandidate = { ...signed, attestations: symbolExtra };
    expect(isAuditBundle(symbolCandidate)).toBe(false);
    expect(verifyAuditBundle(symbolCandidate, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    expect(isAuditBundle(signed)).toBe(true);
  });

  it('rejects bundle records carrying symbol own keys', () => {
    const signed = signRun(runAudit(PASSING_SPEC));
    const symbolicBundle = { ...signed } as Record<PropertyKey, unknown>;
    symbolicBundle[Symbol('extra')] = true;
    expect(isAuditBundle(symbolicBundle)).toBe(false);
    expect(
      verifyAuditBundle(symbolicBundle as unknown as AuditAttestationBundle, { publicKeyPem: pair.publicKeyPem }),
    ).toMatchObject({ ok: false, reason: 'bad-format' });

    const symbolicEntry = { ...signed.attestations[0]! } as Record<PropertyKey, unknown>;
    symbolicEntry[Symbol('extra')] = true;
    const entryCandidate = { ...signed, attestations: [symbolicEntry] };
    expect(isAuditBundle(entryCandidate)).toBe(false);
    expect(
      verifyAuditBundle(entryCandidate as unknown as AuditAttestationBundle, { publicKeyPem: pair.publicKeyPem }),
    ).toMatchObject({ ok: false, reason: 'bad-format' });

    const symbolicAttestation = { ...signed.attestations[0]!.attestation } as Record<PropertyKey, unknown>;
    symbolicAttestation[Symbol('extra')] = true;
    const attestationCandidate = {
      ...signed,
      attestations: [{ ...signed.attestations[0]!, attestation: symbolicAttestation }],
    };
    expect(isAuditBundle(attestationCandidate)).toBe(false);
    expect(
      verifyAuditBundle(attestationCandidate as unknown as AuditAttestationBundle, {
        publicKeyPem: pair.publicKeyPem,
      }),
    ).toMatchObject({ ok: false, reason: 'bad-format' });
    expect(isAuditBundle(signed)).toBe(true);
  });

  it('reads verify options via own data descriptors without running getters', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    let reads = 0;
    for (const field of ['publicKeyPem', 'rawSpec', 'policy', 'policyMeta'] as const) {
      const options: Record<string, unknown> = {};
      Object.defineProperty(options, field, {
        enumerable: true,
        get() {
          reads += 1;
          if (field === 'publicKeyPem') return pair.publicKeyPem;
          if (field === 'rawSpec') return PASSING_SPEC;
          if (field === 'policy') return () => [];
          return { policyHash: 'a'.repeat(64), ruleCount: 1 };
        },
      });
      expect(() => verifyAuditBundle(bundle, options as unknown as VerifyBundleOptions)).toThrow(RangeError);
    }
    const { proxy: revoked, revoke } = Proxy.revocable({ publicKeyPem: pair.publicKeyPem }, {});
    revoke();
    expect(() => verifyAuditBundle(bundle, revoked as unknown as VerifyBundleOptions)).toThrow(RangeError);
    expect(() => verifyAuditBundle(bundle, null as unknown as VerifyBundleOptions)).toThrow(RangeError);

    const compiled = compilePolicy(BASELINE_A11Y);
    const signedWithPolicy = signRun(
      runAudit(PASSING_SPEC, {
        policy: (ir) => evaluatePolicy(compiled, ir),
        policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
      }),
      compiled.policyHash,
    );
    const metacopy: Record<string, unknown> = {
      policyHash: compiled.policyHash,
      ruleCount: compiled.rules.length,
    };
    Object.defineProperty(metacopy, 'policyHash', {
      enumerable: true,
      get() {
        reads += 1;
        return compiled.policyHash;
      },
    });
    expect(() =>
      verifyAuditBundle(signedWithPolicy, {
        publicKeyPem: pair.publicKeyPem,
        rawSpec: PASSING_SPEC,
        policy: (ir) => evaluatePolicy(compiled, ir),
        policyMeta: metacopy as unknown as PolicyMeta,
      }),
    ).toThrow(RangeError);
    expect(
      verifyAuditBundle(signedWithPolicy, {
        publicKeyPem: pair.publicKeyPem,
        rawSpec: PASSING_SPEC,
        policy: (ir) => evaluatePolicy(compiled, ir),
        policyMeta: {} as PolicyMeta,
      }),
    ).toMatchObject({ ok: false, reason: 'policy-mismatch' });
    expect(() => verifyAuditBundle(bundle, {} as VerifyBundleOptions)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem })).toMatchObject({ ok: true });
  });

  it('returns policy-mismatch when verify policyMeta has a matching hash but omits ruleCount', () => {
    const compiled = compilePolicy(BASELINE_A11Y);
    const signedWithPolicy = signRun(
      runAudit(PASSING_SPEC, {
        policy: (ir) => evaluatePolicy(compiled, ir),
        policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
      }),
      compiled.policyHash,
    );
    const partialMeta = { policyHash: compiled.policyHash } as unknown as PolicyMeta;
    expect(
      verifyAuditBundle(signedWithPolicy, {
        publicKeyPem: pair.publicKeyPem,
        rawSpec: PASSING_SPEC,
        policy: (ir) => evaluatePolicy(compiled, ir),
        policyMeta: partialMeta,
      }),
    ).toMatchObject({ ok: false, reason: 'policy-mismatch' });
  });

  it('rejects unknown verify option keys instead of silently skipping spec re-verification', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    // "rawspec" (typo) used to be ignored, so verifyAuditBundle only checked the
    // signature and returned ok without re-running the spec/policy bindings.
    expect(() =>
      verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, rawspec: PASSING_SPEC } as never),
    ).toThrow(RangeError);
    expect(() =>
      verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, policyMetas: {} } as never),
    ).toThrow(RangeError);
  });

  it('rejects verify option keys whose descriptors vanish instead of downgrading or dropping bindings', () => {
    const run = runAudit(PASSING_SPEC);
    const bundle = signRun(run);
    const data = (value: unknown): PropertyDescriptor => ({
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const vanishSpec = new Proxy(
      {},
      {
        ownKeys: () => ['publicKeyPem', 'rawSpec', 'policy', 'policyMeta'],
        getOwnPropertyDescriptor: (_target, key) => (key === 'publicKeyPem' ? data(pair.publicKeyPem) : undefined),
      },
    );
    expect(() => verifyAuditBundle(bundle, vanishSpec as never)).toThrow(
      /verify options\.rawSpec must be an own data property/,
    );
    const vanishPolicy = new Proxy(
      {},
      {
        ownKeys: () => ['publicKeyPem', 'rawSpec', 'policy'],
        getOwnPropertyDescriptor: (_target, key) => {
          if (key === 'publicKeyPem') return data(pair.publicKeyPem);
          if (key === 'rawSpec') return data(PASSING_SPEC);
          return undefined;
        },
      },
    );
    expect(() => verifyAuditBundle(bundle, vanishPolicy as never)).toThrow(
      /verify options\.policy must be an own data property/,
    );
    const vanishMetaField = new Proxy(
      {},
      {
        ownKeys: () => ['policyHash', 'ruleCount'],
        getOwnPropertyDescriptor: (_target, key) => (key === 'ruleCount' ? data(1) : undefined),
      },
    );
    expect(() =>
      verifyAuditBundle(bundle, {
        publicKeyPem: pair.publicKeyPem,
        policyMeta: vanishMetaField as never,
      }),
    ).toThrow(/verify options\.policyMeta\.policyHash must be an own data property/);

    const vanishBuildPolicy = new Proxy(
      {},
      {
        ownKeys: () => ['gateVersion', 'privateKeyPem', 'policyHash'],
        getOwnPropertyDescriptor: (_target, key) => {
          if (key === 'gateVersion') return data('v-test');
          if (key === 'privateKeyPem') return data(pair.privateKeyPem);
          return undefined;
        },
      },
    );
    expect(() => buildAuditBundle(run, vanishBuildPolicy as never)).toThrow(
      /build options\.policyHash must be an own data property/,
    );
    expect(verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC })).toMatchObject({
      ok: true,
      verdictChecked: true,
    });
    expect(
      buildAuditBundle(run, { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem }).attestations.length,
    ).toBeGreaterThan(0);
  });

  it('rejects symbol own keys on build/verify options, run records, and policyMeta', () => {
    const run = runAudit(PASSING_SPEC);
    const buildOptions: Record<PropertyKey, unknown> = {
      gateVersion: 'v-test',
      privateKeyPem: pair.privateKeyPem,
    };
    buildOptions[Symbol('extra')] = true;
    expect(() =>
      buildAuditBundle(run, buildOptions as unknown as BuildBundleOptions),
    ).toThrow(/unknown key "Symbol\(extra\)"/);

    const runRecord: Record<PropertyKey, unknown> = {
      report: run.report,
      gateResults: run.gateResults,
    };
    runRecord[Symbol('extra')] = true;
    expect(() =>
      buildAuditBundle(runRecord as unknown as AuditRun, {
        gateVersion: 'v-test',
        privateKeyPem: pair.privateKeyPem,
      }),
    ).toThrow(/unknown key "Symbol\(extra\)"/);

    const bundle = signRun(run);
    const verifyOptions: Record<PropertyKey, unknown> = { publicKeyPem: pair.publicKeyPem };
    verifyOptions[Symbol('extra')] = true;
    expect(() =>
      verifyAuditBundle(bundle, verifyOptions as unknown as VerifyBundleOptions),
    ).toThrow(/unknown key "Symbol\(extra\)"/);

    const meta: Record<PropertyKey, unknown> = { policyHash: 'a'.repeat(64), ruleCount: 1 };
    meta[Symbol('extra')] = true;
    expect(() =>
      verifyAuditBundle(bundle, {
        publicKeyPem: pair.publicKeyPem,
        policyMeta: meta as unknown as PolicyMeta,
      }),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
  });

  it('validates verify options and public key before returning malformed-bundle bad-format', () => {
    expect(() =>
      verifyAuditBundle({}, { publicKeyPem: pair.publicKeyPem, rawspec: PASSING_SPEC } as never),
    ).toThrow(/unknown key "rawspec"/);
    expect(() => verifyAuditBundle({}, { publicKeyPem: 'not a key' })).toThrow(RangeError);
    expect(() => verifyAuditBundle({}, {} as VerifyBundleOptions)).toThrow(RangeError);
    expect(() => verifyAuditBundle({}, null as unknown as VerifyBundleOptions)).toThrow(RangeError);
    expect(verifyAuditBundle({}, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('rejects unknown keys and arrays in verify policyMeta instead of silently dropping fields', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    expect(() =>
      verifyAuditBundle(bundle, {
        publicKeyPem: pair.publicKeyPem,
        rawSpec: PASSING_SPEC,
        policyMeta: { policyHsh: 'a'.repeat(64), ruleCount: 1 },
      } as never),
    ).toThrow(/unknown key "policyHsh"/);
    const arrayMeta = Object.assign([], { policyHash: 'a'.repeat(64), ruleCount: 1 });
    expect(() =>
      verifyAuditBundle(bundle, {
        publicKeyPem: pair.publicKeyPem,
        rawSpec: PASSING_SPEC,
        policyMeta: arrayMeta,
      } as never),
    ).toThrow(RangeError);
  });

  it('rejects non-plain verify options instead of silently skipping inherited policy expectations', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const policy = () => ({ entries: [], fixRequests: [] });
    const inherited = Object.create({
      policy,
      policyMeta: { policyHash: 'a'.repeat(64), ruleCount: 1 },
    }) as Record<string, unknown>;
    inherited['publicKeyPem'] = pair.publicKeyPem;
    inherited['rawSpec'] = PASSING_SPEC;
    expect(() => verifyAuditBundle(bundle, inherited as never)).toThrow(/verify options must be a plain object/);
    const hostileProto = new Proxy({}, {
      getPrototypeOf(): never {
        throw new Error('proto trap');
      },
    });
    expect(() => verifyAuditBundle(bundle, hostileProto as never)).toThrow(/verify options must be an object/);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['publicKeyPem'] = pair.publicKeyPem;
    nullProto['rawSpec'] = PASSING_SPEC;
    expect(verifyAuditBundle(bundle, nullProto as never)).toMatchObject({ ok: true });
  });

  it('rejects wrongly typed verify policyMeta fields even when no rawSpec is supplied', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    for (const badMeta of [
      { policyHash: 42, ruleCount: 1 },
      { policyHash: null, ruleCount: 0 },
      { policyHash: 'a'.repeat(64), ruleCount: -1 },
      { policyHash: 'a'.repeat(64), ruleCount: 1.5 },
      { policyHash: 'a'.repeat(64), ruleCount: '1' },
      { ruleCount: Number.POSITIVE_INFINITY },
      { policyHash: undefined },
    ]) {
      expect(() =>
        verifyAuditBundle(bundle, {
          publicKeyPem: pair.publicKeyPem,
          policyMeta: badMeta as never,
        }),
      ).toThrow(RangeError);
    }
  });

  it('rejects non-plain verify policyMeta records', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const hash = 'a'.repeat(64);
    const dateMeta = Object.assign(new Date('2027-01-02T00:00:00Z'), { policyHash: hash, ruleCount: 2 });
    class MetaRecord {}
    const classMeta = Object.assign(new MetaRecord(), { policyHash: hash, ruleCount: 2 });
    for (const meta of [dateMeta, classMeta]) {
      expect(() =>
        verifyAuditBundle(bundle, {
          publicKeyPem: pair.publicKeyPem,
          policyMeta: meta as never,
        }),
      ).toThrow(/policyMeta must be a plain object/);
    }
    const hostileProto = new Proxy({}, {
      ownKeys: () => ['policyHash'],
      getOwnPropertyDescriptor: () => ({
        value: hash,
        enumerable: true,
        configurable: true,
        writable: true,
      }),
      getPrototypeOf(): never {
        throw new Error('proto trap');
      },
    });
    expect(() =>
      verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, policyMeta: hostileProto as never }),
    ).toThrow(/verify options\.policyMeta must be an object/);
  });

  it('rejects wrongly typed verify rawSpec and policy options instead of ignoring them', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    for (const badPolicy of [null, 42, 'a11y', {}, []]) {
      expect(() =>
        verifyAuditBundle(bundle, {
          publicKeyPem: pair.publicKeyPem,
          policy: badPolicy as never,
        }),
      ).toThrow(RangeError);
    }
    for (const badSpec of [null, 42, {}, []]) {
      expect(() =>
        verifyAuditBundle(bundle, {
          publicKeyPem: pair.publicKeyPem,
          rawSpec: badSpec as never,
        }),
      ).toThrow(RangeError);
    }
    expect(
      verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, policy: undefined, rawSpec: undefined }),
    ).toMatchObject({ ok: true });
  });
  it('rejects non-enumerable unknown build/verify options and policyMeta keys', () => {
    const run = runAudit(PASSING_SPEC);
    const hiddenBuild: Record<string, unknown> = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    Object.defineProperty(hiddenBuild, 'policyhash', { value: 'a'.repeat(64), enumerable: false });
    expect(() => buildAuditBundle(run, hiddenBuild as unknown as BuildBundleOptions)).toThrow(/unknown key "policyhash"/);
    const hiddenVerify: Record<string, unknown> = { publicKeyPem: pair.publicKeyPem };
    Object.defineProperty(hiddenVerify, 'rawspec', { value: PASSING_SPEC, enumerable: false });
    expect(() => verifyAuditBundle(signRun(run), hiddenVerify as unknown as VerifyBundleOptions)).toThrow(
      /unknown key "rawspec"/,
    );
    const hiddenMeta: Record<string, unknown> = { policyHash: 'a'.repeat(64), ruleCount: 1 };
    Object.defineProperty(hiddenMeta, 'policyHsh', { value: 'a'.repeat(64), enumerable: false });
    expect(() =>
      verifyAuditBundle(signRun(run), {
        publicKeyPem: pair.publicKeyPem,
        rawSpec: PASSING_SPEC,
        policyMeta: hiddenMeta,
      } as never),
    ).toThrow(/unknown key "policyHsh"/);
  });

  it('rejects build run gateResults arrays carrying extra own named or symbol properties', () => {
    const base = runAudit(PASSING_SPEC);
    const options: BuildBundleOptions = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    for (const enumerable of [true, false]) {
      const extra = [...base.gateResults];
      Object.defineProperty(extra, 'extra', { value: 'hidden', enumerable, configurable: true });
      expect(() => buildAuditBundle({ ...base, gateResults: extra }, options)).toThrow(RangeError);
    }
    const symbolExtra = [...base.gateResults] as unknown[] & Record<symbol, unknown>;
    symbolExtra[Symbol('extra')] = 'hidden';
    expect(() => buildAuditBundle({ ...base, gateResults: symbolExtra as never }, options)).toThrow(RangeError);
    expect(() => buildAuditBundle(base, options)).not.toThrow();
  });

  it('snapshots the audit run in buildAuditBundle without running getters', () => {
    const base = runAudit(PASSING_SPEC);
    const options: BuildBundleOptions = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    let reads = 0;
    for (const field of ['report', 'gateResults'] as const) {
      const hostileRun = { ...base };
      Object.defineProperty(hostileRun, field, {
        enumerable: true,
        get() {
          reads += 1;
          return base[field];
        },
      });
      expect(() => buildAuditBundle(hostileRun, options)).toThrow(RangeError);
    }
    for (const field of ['inputSha256', 'surfaces'] as const) {
      const hostileReport = structuredClone(base.report);
      Object.defineProperty(hostileReport, field, {
        enumerable: true,
        get() {
          reads += 1;
          return base.report[field];
        },
      });
      expect(() => buildAuditBundle({ ...base, report: hostileReport }, options)).toThrow(RangeError);
    }
    const hostileSurfaces = [...base.report.surfaces];
    Object.defineProperty(hostileSurfaces, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return base.report.surfaces[0];
      },
    });
    expect(() => buildAuditBundle({ ...base, report: { ...base.report, surfaces: hostileSurfaces } }, options)).toThrow(
      RangeError,
    );
    const hostileGateResults = [...base.gateResults];
    Object.defineProperty(hostileGateResults, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return base.gateResults[0];
      },
    });
    expect(() => buildAuditBundle({ ...base, gateResults: hostileGateResults }, options)).toThrow(RangeError);
    const { proxy: revoked, revoke } = Proxy.revocable(base, {});
    revoke();
    expect(() => buildAuditBundle(revoked as unknown as AuditRun, options)).toThrow(RangeError);
    expect(() => buildAuditBundle({ ...base, report: null } as unknown as AuditRun, options)).toThrow(RangeError);
    const missingReport = { ...base } as Record<string, unknown>;
    delete missingReport['report'];
    expect(() => buildAuditBundle(missingReport as unknown as AuditRun, options)).toThrow(RangeError);
    const missingGateResults = { ...base } as Record<string, unknown>;
    delete missingGateResults['gateResults'];
    expect(() => buildAuditBundle(missingGateResults as unknown as AuditRun, options)).toThrow(RangeError);
    expect(() => buildAuditBundle({ ...base, gateResults: null } as unknown as AuditRun, options)).toThrow(RangeError);
    expect(() =>
      buildAuditBundle({ ...base, gateResults: { length: 0 } } as unknown as AuditRun, options),
    ).toThrow(RangeError);
    const { proxy: revokedArray, revoke: revokeArray } = Proxy.revocable([], {});
    revokeArray();
    expect(() => buildAuditBundle({ ...base, gateResults: revokedArray } as unknown as AuditRun, options)).toThrow(
      RangeError,
    );
    const sparse: unknown[] = [];
    sparse.length = 2;
    sparse[0] = base.gateResults[0];
    expect(() => buildAuditBundle({ ...base, gateResults: sparse as never }, options)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(buildAuditBundle(base, options)).toEqual(signRun(base));
  });

  it('rejects unknown keys and array records in buildAuditBundle runs', () => {
    const base = runAudit(PASSING_SPEC);
    const options: BuildBundleOptions = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    expect(() =>
      buildAuditBundle({ ...base, extra: true } as unknown as AuditRun, options),
    ).toThrow(/unknown key "extra"/);
    const hidden = { ...base } as unknown as Record<string, unknown>;
    Object.defineProperty(hidden, 'extra', { value: true, enumerable: false });
    expect(() => buildAuditBundle(hidden as unknown as AuditRun, options)).toThrow(/unknown key "extra"/);
    const arrayRun = Object.assign([], base);
    expect(() => buildAuditBundle(arrayRun as unknown as AuditRun, options)).toThrow(RangeError);
  });

  it('rejects a run whose gateResults omits a live renderable surface instead of silently dropping its attestation', () => {
    const run = runAudit(PASSING_SPEC);
    expect(run.report.surfaces.some((surface) => !surface.deleted && surface.irHash !== undefined)).toBe(true);
    const options: BuildBundleOptions = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    expect(() => buildAuditBundle({ report: run.report, gateResults: [] }, options)).toThrow(RangeError);
    expect(() =>
      buildAuditBundle({ report: run.report, gateResults: run.gateResults.slice(0, 0) }, options),
    ).toThrow(RangeError);
  });

  it('rejects a gateResult whose signed IR or verdict does not match the report surface', () => {
    const run = runAudit(PASSING_SPEC);
    const other = runAudit(MULTI_SURFACE_SPEC);
    const options: BuildBundleOptions = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    expect(run.gateResults[0]).toBeDefined();
    expect(other.gateResults[0]).toBeDefined();
    expect(() =>
      buildAuditBundle({ report: run.report, gateResults: [other.gateResults[0]] }, options),
    ).toThrow(RangeError);
    const forged = { ...run.gateResults[0]!, verdict: 'block' as const };
    expect(() =>
      buildAuditBundle({ report: run.report, gateResults: [forged] }, options),
    ).toThrow(RangeError);
  });

  it('snapshots the report in verifyBundleAgainstReport without running getters', () => {
    const run = runAudit(PASSING_SPEC);
    const bundle = signRun(run);
    let reads = 0;
    for (const field of ['inputSha256', 'surfaces'] as const) {
      const hostile = structuredClone(run.report);
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          reads += 1;
          return run.report[field];
        },
      });
      expect(() => verifyBundleAgainstReport(bundle, hostile)).toThrow(RangeError);
    }
    const { proxy: revoked, revoke } = Proxy.revocable(run.report, {});
    revoke();
    expect(() => verifyBundleAgainstReport(bundle, revoked as unknown as typeof run.report)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(verifyBundleAgainstReport({} as AuditAttestationBundle, run.report)).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    expect(verifyBundleAgainstReport(bundle, run.report)).toMatchObject({ ok: true, verifiedCount: 1 });
  });
  it('rejects bundles and entries whose fields are only inherited from a prototype', () => {
    const signed = signRun(runAudit(PASSING_SPEC));
    expect(isAuditBundle(Object.create(signed))).toBe(false);
    expect(verifyAuditBundle(Object.create(signed), { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    const base = signed as unknown as Record<string, unknown>;
    const validEntry = (base['attestations'] as Array<Record<string, unknown>>)[0]!;
    const inheritedEntry = Object.create(validEntry);
    expect(isAuditBundle({ ...signed, attestations: [inheritedEntry] })).toBe(false);
  });

  it('rejects malformed attestation entries with bad-format', () => {
    const base = signRun(runAudit(PASSING_SPEC)) as unknown as Record<string, unknown>;
    const validEntry = (base['attestations'] as Array<Record<string, unknown>>)[0]!;
    const validAttestation = validEntry['attestation'] as Record<string, unknown>;
    const malformedEntries: unknown[] = [
      null,
      42,
      {},
      { surfaceId: 's', irHash: 'x', attestation: null },
      { ...validEntry, irHash: 42 },
      { ...validEntry, irHash: '' },
      { ...validEntry, surfaceId: '' },
      { ...validEntry, surfaceId: '   ' },
      { ...validEntry, surfaceId: '\u00a0' },
      { ...validEntry, attestation: { ...validAttestation, formatVersion: 2 } },
    ];
    for (const entry of malformedEntries) {
      const candidate = { ...base, attestations: [entry] };
      const check = verifyAuditBundle(candidate, { publicKeyPem: pair.publicKeyPem });
      expect(check).toMatchObject({ ok: false, reason: 'bad-format' });
    }
  });

  it('rejects bundles with duplicate surfaceId entries as bad-format (KAN-476)', () => {
    const run = runAudit(PASSING_SPEC);
    const base = signRun(run);
    const good = base.attestations[0]!;
    const conflictingAttestation = signVerdict(
      { ...run.gateResults[0]!, verdict: 'block' },
      { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem },
    );
    const conflicting: AuditAttestationBundle = {
      ...base,
      attestations: [
        good,
        { surfaceId: good.surfaceId, irHash: good.irHash, attestation: conflictingAttestation },
      ],
    };
    expect(isAuditBundle(conflicting)).toBe(false);
    expect(verifyAuditBundle(conflicting, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    expect(verifyBundleAgainstReport(conflicting, run.report)).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    const identical = {
      ...base,
      attestations: [good, JSON.parse(JSON.stringify(good)) as typeof good],
    };
    expect(isAuditBundle(identical)).toBe(false);
    expect(verifyAuditBundle(identical, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('skips deleted surfaces when verifying coverage against a re-run report', () => {
    const bundle = signRun(runAudit(DELETED_SURFACE_SPEC));
    const check = verifyAuditBundle(bundle, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: DELETED_SURFACE_SPEC,
    });
    expect(check).toMatchObject({ ok: true, verifiedCount: 1 });
  });

  it('rejects wrapper/attestation inconsistencies with bad-format', () => {
    const base = signRun(runAudit(PASSING_SPEC));

    const wrongIrMirror = JSON.parse(JSON.stringify(base)) as AuditAttestationBundle;
    wrongIrMirror.attestations[0]!.irHash = '0'.repeat(64);
    expect(verifyAuditBundle(wrongIrMirror, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const wrongGateVersion = JSON.parse(JSON.stringify(base)) as AuditAttestationBundle;
    wrongGateVersion.gateVersion = 'other-gate';
    expect(verifyAuditBundle(wrongGateVersion, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });

    const wrongPolicyMirror = JSON.parse(JSON.stringify(base)) as AuditAttestationBundle;
    wrongPolicyMirror.policyHash = 'a'.repeat(64);
    expect(verifyAuditBundle(wrongPolicyMirror, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('rejects entries whose attestation IR hash disagrees with the unsigned entry mirror', () => {
    const run = runAudit(PASSING_SPEC);
    const tampered = JSON.parse(JSON.stringify(signRun(run))) as AuditAttestationBundle;
    tampered.attestations[0]!.attestation.irHash = '0'.repeat(64);
    expect(verifyBundleAgainstReport(tampered, run.report)).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('rejects a spec other than the signed one with input-mismatch', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const check = verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, rawSpec: MULTI_SURFACE_SPEC });
    expect(check).toMatchObject({ ok: false, reason: 'input-mismatch' });
  });

  it('rejects a bundle that dropped a live surface with missing-surface', () => {
    const bundle = signRun(runAudit(MULTI_SURFACE_SPEC));
    const trimmed = JSON.parse(JSON.stringify(bundle)) as AuditAttestationBundle;
    trimmed.attestations.pop();
    const check = verifyAuditBundle(trimmed, { publicKeyPem: pair.publicKeyPem, rawSpec: MULTI_SURFACE_SPEC });
    expect(check).toMatchObject({ ok: false, reason: 'missing-surface' });
  });

  it('verifies a bundle whose surfaces share an identical IR hash (duplicate trees)', () => {
    const duplicateSpec = JSON.stringify([
      {
        version: '1.0',
        createSurface: { surfaceId: 'a', components: [{ id: 'root', component: 'Text', text: 'same' }] },
      },
      {
        version: '1.0',
        createSurface: { surfaceId: 'b', components: [{ id: 'root', component: 'Text', text: 'same' }] },
      },
    ]);
    const run = runAudit(duplicateSpec);
    expect(run.report.surfaces[0]!.irHash).toBe(run.report.surfaces[1]!.irHash);
    const bundle = signRun(run);
    expect(bundle.attestations).toHaveLength(2);
    expect(verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, rawSpec: duplicateSpec })).toMatchObject({
      ok: true,
      verifiedCount: 2,
    });
    // Extra duplicate attestation for an already-covered surface is malformed input.
    const extra = JSON.parse(JSON.stringify(bundle)) as AuditAttestationBundle;
    extra.attestations.push(JSON.parse(JSON.stringify(bundle.attestations[0]!)));
    expect(verifyAuditBundle(extra, { publicKeyPem: pair.publicKeyPem, rawSpec: duplicateSpec })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
  });

  it('rejects attestations for IR that is not in the spec with extra-attestation', () => {
    const single = signRun(runAudit(PASSING_SPEC));
    const extra = signRun(runAudit(MULTI_SURFACE_SPEC));
    const combined = JSON.parse(JSON.stringify(single)) as AuditAttestationBundle;
    combined.attestations.push(JSON.parse(JSON.stringify(extra.attestations[0]!)));
    const check = verifyAuditBundle(combined, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC });
    expect(check).toMatchObject({ ok: false, reason: 'extra-attestation' });
  });

  it('rejects a report whose verdict drifted from the signed one with verdict-mismatch', () => {
    const run = runAudit(PASSING_SPEC);
    const bundle = signRun(run);
    const drifted = JSON.parse(JSON.stringify(run.report)) as typeof run.report;
    drifted.surfaces[0]!.verdict = 'block';
    drifted.surfaces[0]!.blocked = true;
    drifted.blockedSurfaceCount = 1;
    const check = verifyBundleAgainstReport(bundle, drifted);
    expect(check).toMatchObject({ ok: false, reason: 'verdict-mismatch' });
  });

  it('rejects an attestation relabeled to another surfaceId with missing-surface', () => {
    const bundle = signRun(runAudit(PASSING_SPEC));
    const relabeled = JSON.parse(JSON.stringify(bundle)) as AuditAttestationBundle;
    relabeled.attestations[0]!.surfaceId = 'login';
    expect(verifyAuditBundle(relabeled, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC })).toMatchObject({
      ok: false,
      reason: 'missing-surface',
    });
  });

  it('requires the policy pack when verifying a policy-signed bundle against a spec', () => {
    const compiled = compilePolicy(BASELINE_A11Y);
    const run = runAudit(PASSING_SPEC, {
      policy: (ir) => evaluatePolicy(compiled, ir),
      policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
    });
    const bundle = signRun(run, compiled.policyHash);
    const check = verifyAuditBundle(bundle, { publicKeyPem: pair.publicKeyPem, rawSpec: PASSING_SPEC });
    expect(check).toMatchObject({ ok: false, reason: 'policy-required' });

    // Metadata alone must not satisfy the policy gate: without an evaluator the
    // re-run would silently skip policy enforcement while still reporting the hash.
    const metaWithoutEvaluator = verifyAuditBundle(bundle, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: PASSING_SPEC,
      policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
    });
    expect(metaWithoutEvaluator).toMatchObject({ ok: false, reason: 'policy-required' });

    const withPolicy = verifyAuditBundle(bundle, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: PASSING_SPEC,
      policy: (ir) => evaluatePolicy(compiled, ir),
      policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
    });
    expect(withPolicy.ok).toBe(true);
  });

  it('rejects policy expectation mismatches with policy-mismatch', () => {
    const plain = signRun(runAudit(PASSING_SPEC));
    const compiled = compilePolicy(BASELINE_A11Y);
    const policyMeta = { policyHash: compiled.policyHash, ruleCount: compiled.rules.length };
    const expectedPolicy = verifyAuditBundle(plain, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: PASSING_SPEC,
      policy: (ir) => evaluatePolicy(compiled, ir),
      policyMeta,
    });
    expect(expectedPolicy).toMatchObject({ ok: false, reason: 'policy-mismatch' });

    const evaluatorOnly = verifyAuditBundle(plain, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: PASSING_SPEC,
      policy: (ir) => evaluatePolicy(compiled, ir),
    });
    expect(evaluatorOnly).toMatchObject({ ok: false, reason: 'policy-mismatch' });

    const signedWithA11y = signRun(
      runAudit(PASSING_SPEC, {
        policy: (ir) => evaluatePolicy(compiled, ir),
        policyMeta,
      }),
      compiled.policyHash,
    );
    const otherCompiled = compilePolicy(BASELINE_A11Y);
    const otherMeta = { policyHash: 'b'.repeat(64), ruleCount: otherCompiled.rules.length };
    const differentPolicy = verifyAuditBundle(signedWithA11y, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: PASSING_SPEC,
      policy: (ir) => evaluatePolicy(otherCompiled, ir),
      policyMeta: otherMeta,
    });
    expect(differentPolicy).toMatchObject({ ok: false, reason: 'policy-mismatch' });
  });

  it('validates the public key even when the bundle has no attestations', () => {
    const empty: AuditAttestationBundle = {
      formatVersion: 1,
      gateVersion: 'v-test',
      inputSha256: 'a'.repeat(64),
      policyHash: null,
      attestations: [],
    };
    expect(() => verifyAuditBundle(empty, { publicKeyPem: 'not a key' })).toThrow(RangeError);
    expect(() => verifyAuditBundle(empty, {} as VerifyBundleOptions)).toThrow(RangeError);
    expect(() => verifyAuditBundle(empty, { publicKeyPem: 42 as unknown as string })).toThrow(RangeError);
    expect(verifyAuditBundle(empty, { publicKeyPem: pair.publicKeyPem })).toEqual({
      ok: true,
      verifiedCount: 0,
      gateVersion: 'v-test',
      inputSha256: null,
      verdictChecked: false,
    });
    for (const blank of ['   ', '\u00a0', '\u2003']) {
      const malformed = { ...empty, gateVersion: blank };
      expect(isAuditBundle(malformed)).toBe(false);
      expect(verifyAuditBundle(malformed, { publicKeyPem: pair.publicKeyPem })).toMatchObject({
        ok: false,
        reason: 'bad-format',
      });
    }
  });

  it('validates build options when a run has only deleted surfaces to sign', () => {
    const deletedOnlyRun = runAudit(DELETED_ONLY_SPEC);
    expect(deletedOnlyRun.report.surfaceCount).toBe(1);
    expect(deletedOnlyRun.report.liveSurfaceCount).toBe(0);
    const valid = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    const deletedOnlyBundle = buildAuditBundle(deletedOnlyRun, valid);
    expect(deletedOnlyBundle.attestations).toEqual([]);
    expect(verifyAuditBundle(deletedOnlyBundle, {
      publicKeyPem: pair.publicKeyPem,
      rawSpec: DELETED_ONLY_SPEC,
    })).toMatchObject({ ok: true, verifiedCount: 0, verdictChecked: true });
    expect(() => buildAuditBundle(deletedOnlyRun, { gateVersion: '', privateKeyPem: pair.privateKeyPem })).toThrow(
      RangeError,
    );
    expect(() => buildAuditBundle(deletedOnlyRun, { gateVersion: '   ', privateKeyPem: pair.privateKeyPem })).toThrow(
      RangeError,
    );
    expect(() => buildAuditBundle(deletedOnlyRun, { gateVersion: '\u00a0', privateKeyPem: pair.privateKeyPem })).toThrow(
      RangeError,
    );
    expect(() => buildAuditBundle(deletedOnlyRun, { gateVersion: 'v-test', privateKeyPem: 'not a key' })).toThrow(
      RangeError,
    );
    expect(() => buildAuditBundle(deletedOnlyRun, { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem, policyHash: 'bad' })).toThrow(
      RangeError,
    );
    expect(() => buildAuditBundle(deletedOnlyRun, { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem, policyHash: null as unknown as string })).toThrow(
      RangeError,
    );
    const arrayOptions = Object.assign([], valid);
    expect(() => buildAuditBundle(deletedOnlyRun, arrayOptions as unknown as BuildBundleOptions)).toThrow(RangeError);
  });

  it('fails closed when a report has a parse error or an unsigned live surface', () => {
    const options: BuildBundleOptions = { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem };
    const malformedSpec = '{';
    const malformedRun = runAudit(malformedSpec);
    const malformedBundle: AuditAttestationBundle = {
      formatVersion: AUDIT_BUNDLE_FORMAT_VERSION,
      gateVersion: 'v-test',
      inputSha256: malformedRun.report.inputSha256,
      policyHash: null,
      attestations: [],
    };
    expect(verifyAuditBundle(malformedBundle, { publicKeyPem: pair.publicKeyPem, rawSpec: malformedSpec })).toMatchObject({
      ok: false,
      reason: 'bad-format',
    });
    expect(() => buildAuditBundle(malformedRun, options)).toThrow(/parse error/);

    const emptyRun = runAudit(EMPTY_SPEC);
    const emptyBundle: AuditAttestationBundle = {
      formatVersion: AUDIT_BUNDLE_FORMAT_VERSION,
      gateVersion: 'v-test',
      inputSha256: emptyRun.report.inputSha256,
      policyHash: null,
      attestations: [],
    };
    expect(emptyRun.report.surfaceCount).toBe(0);
    expect(verifyAuditBundle(emptyBundle, { publicKeyPem: pair.publicKeyPem, rawSpec: EMPTY_SPEC })).toMatchObject({
      ok: false,
      reason: 'missing-surface',
    });
    expect(() => buildAuditBundle(emptyRun, options)).toThrow(/no surfaces/);

    let value: unknown = { leaf: true };
    for (let index = 0; index < 254; index += 1) value = { a: value };
    const deepSpec = JSON.stringify([{
      version: '1.0',
      createSurface: { surfaceId: 'deep', components: [{ id: 'root', component: 'Text', value }] },
    }]);
    const deepRun = runAudit(deepSpec);
    expect(deepRun.report.surfaces[0]?.irHash).toBeUndefined();
    const deepBundle: AuditAttestationBundle = {
      formatVersion: AUDIT_BUNDLE_FORMAT_VERSION,
      gateVersion: 'v-test',
      inputSha256: deepRun.report.inputSha256,
      policyHash: null,
      attestations: [],
    };
    expect(verifyAuditBundle(deepBundle, { publicKeyPem: pair.publicKeyPem, rawSpec: deepSpec })).toMatchObject({
      ok: false,
      reason: 'missing-surface',
    });
    expect(() => buildAuditBundle(deepRun, options)).toThrow(/cannot attest live surface/);
  });
});

describe('KAN-210 policy provenance boundary', () => {
  it('derives policyHash from the report and rejects a conflicting override', () => {
    const pair = generateAttestationKeyPair();
    const compiled = compilePolicy(BASELINE_A11Y);
    const meta = { policyHash: compiled.policyHash, ruleCount: compiled.rules.length };
    const run = runAudit(PASSING_SPEC, {
      policy: (ir) => evaluatePolicy(compiled, ir),
      policyMeta: meta,
    });
    const derived = buildAuditBundle(run, { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem });
    expect(derived.policyHash).toBe(compiled.policyHash);
    expect(() => buildAuditBundle(run, { gateVersion: 'v-test', privateKeyPem: pair.privateKeyPem, policyHash: 'b'.repeat(64) })).toThrow(RangeError);
    expect(verifyBundleAgainstReport(derived, run.report)).toMatchObject({ ok: true });
    const driftedReport = { ...run.report, policy: { ...meta, policyHash: 'c'.repeat(64) } };
    expect(verifyBundleAgainstReport(derived, driftedReport)).toMatchObject({
      ok: false,
      reason: 'policy-mismatch',
    });
    // A policy-signed bundle must not verify against a re-run report that has
    // no policy provenance at all (missing policy is a mismatch, not a pass).
    expect(verifyBundleAgainstReport(derived, runAudit(PASSING_SPEC).report)).toMatchObject({
      ok: false,
      reason: 'policy-mismatch',
    });
    const evaluatorWithoutMeta = buildAuditBundle(runAudit(PASSING_SPEC, { policy: (ir) => evaluatePolicy(compiled, ir) }), {
      gateVersion: 'v-test',
      privateKeyPem: pair.privateKeyPem,
      policyHash: compiled.policyHash,
    });
    expect(evaluatorWithoutMeta.policyHash).toBe(compiled.policyHash);
  });

  it('rejects RSA keys at the audit bundle API boundary', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const run = runAudit(PASSING_SPEC);
    expect(() => buildAuditBundle(run, { gateVersion: 'v-test', privateKeyPem })).toThrow(RangeError);
    const bundle = buildAuditBundle(run, { gateVersion: 'v-test', privateKeyPem: generateAttestationKeyPair().privateKeyPem });
    expect(() => verifyAuditBundle(bundle, { publicKeyPem })).toThrow(RangeError);
  });
});

describe('KAN-495 build run gateResults length alignment', () => {
  it('rejects extra gateResults entries beyond report surfaces', () => {
    const kp = generateAttestationKeyPair();
    const run = runAudit(PASSING_SPEC);
    const extra = [...run.gateResults, run.gateResults[0]];
    expect(() => buildAuditBundle({ report: run.report, gateResults: extra }, {
      gateVersion: 'v-test',
      privateKeyPem: kp.privateKeyPem,
    })).toThrow(RangeError);
    expect(() => buildAuditBundle({ report: run.report, gateResults: extra }, {
      gateVersion: 'v-test',
      privateKeyPem: kp.privateKeyPem,
    })).toThrow(/gateResults length/);
  });
});

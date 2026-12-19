import { describe, expect, it } from 'vitest';
import { inspectLedger, TxLedger } from '@genui/tx';
import {
  generateAttestationKeyPair,
  isLedgerAnchor,
  ledgerAnchorSigningPayload,
  LEDGER_ANCHOR_KIND,
  signLedgerAnchor,
  verifyLedgerAnchor,
  type LedgerAnchor,
} from '../src';

const KEY = generateAttestationKeyPair();
const OTHER_KEY = generateAttestationKeyPair();

function buildLedger(count: number): string {
  const ledger = new TxLedger();
  for (let i = 0; i < count; i += 1) {
    ledger.append('stage', { seq: i + 1, zone: 'main' });
  }
  return ledger.tip();
}

const TIP = buildLedger(5);

function anchor(): LedgerAnchor {
  return signLedgerAnchor(TIP, 5, { gateVersion: '0.2.0', privateKeyPem: KEY.privateKeyPem });
}

describe('ledgerAnchorSigningPayload', () => {
  it('is the positional array of every signed field', () => {
    expect(JSON.parse(ledgerAnchorSigningPayload(anchor()))).toEqual([
      1,
      LEDGER_ANCHOR_KIND,
      '0.2.0',
      TIP,
      5,
    ]);
  });
});

describe('signLedgerAnchor', () => {
  it('binds tip hash, entry count and gate version into a verifiable anchor', () => {
    const signed = anchor();
    expect(signed.formatVersion).toBe(1);
    expect(signed.kind).toBe('ledger-anchor');
    expect(signed.tipHash).toBe(TIP);
    expect(signed.entryCount).toBe(5);
    expect(signed.signature).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
  });

  it('anchors an empty ledger: tip "", count 0', () => {
    const signed = signLedgerAnchor('', 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem });
    expect(signed.tipHash).toBe('');
    expect(signed.entryCount).toBe(0);
    expect(verifyLedgerAnchor(signed, KEY.publicKeyPem).ok).toBe(true);
  });

  it('rejects malformed tip hashes (sign path is fail-loud)', () => {
    for (const bad of ['XYZ', 'abc', 'A'.repeat(64), 'f'.repeat(63), 'f'.repeat(65), 42, null]) {
      expect(() => signLedgerAnchor(bad as string, 1, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem })).toThrow(RangeError);
    }
  });

  it('rejects malformed entry counts', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
      expect(() => signLedgerAnchor(TIP, bad as number, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem })).toThrow(RangeError);
    }
    for (const unsafe of [Number.MAX_SAFE_INTEGER + 1, 1e20]) {
      expect(() => signLedgerAnchor(TIP, unsafe, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem })).toThrow(RangeError);
    }
  });

  it('rejects mismatched tipHash/entryCount pairs', () => {
    expect(() => signLedgerAnchor('', 1, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem })).toThrow(RangeError);
    expect(() => signLedgerAnchor(TIP, 0, { gateVersion: 'v', privateKeyPem: KEY.privateKeyPem })).toThrow(RangeError);
  });

  it('rejects empty gate versions and unparseable signing keys', () => {
    expect(() => signLedgerAnchor(TIP, 5, { gateVersion: '', privateKeyPem: KEY.privateKeyPem })).toThrow(RangeError);
    expect(() => signLedgerAnchor(TIP, 5, { gateVersion: 'v', privateKeyPem: 'not a pem' })).toThrow(RangeError);
  });

  it('rejects null or missing options with RangeError', () => {
    for (const bad of [null, undefined]) {
      expect(() =>
        signLedgerAnchor(TIP, 5, bad as unknown as Parameters<typeof signLedgerAnchor>[2]),
      ).toThrow(RangeError);
    }
  });
});

describe('isLedgerAnchor', () => {
  it('accepts a real anchor', () => {
    expect(isLedgerAnchor(anchor())).toBe(true);
  });

  it('rejects anchors carrying extra own fields', () => {
    const withExtra = { ...anchor(), extra: true };
    expect(isLedgerAnchor(withExtra)).toBe(false);
    expect(verifyLedgerAnchor(withExtra, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const hidden: Record<string, unknown> = { ...anchor() };
    Object.defineProperty(hidden, 'extra', { value: true, enumerable: false });
    expect(isLedgerAnchor(hidden)).toBe(false);
    expect(verifyLedgerAnchor(hidden, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });
  });

  it('rejects non-anchors, wrong kinds, and shape drift', () => {
    expect(isLedgerAnchor(null)).toBe(false);
    expect(isLedgerAnchor({})).toBe(false);
    expect(isLedgerAnchor('anchor')).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), kind: 'verdict' })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), formatVersion: 2 })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), entryCount: -1 })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), entryCount: 1.5 })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), entryCount: 1e20 })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), entryCount: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), signature: '' })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), tipHash: 'XYZ' })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), tipHash: 'A'.repeat(64) })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), tipHash: '', entryCount: 0 })).toBe(true);
    expect(isLedgerAnchor({ ...anchor(), tipHash: '' })).toBe(false);
    expect(isLedgerAnchor({ ...anchor(), entryCount: 0 })).toBe(false);
  });
});

describe('verifyLedgerAnchor', () => {
  it('verifies a genuine anchor', () => {
    const check = verifyLedgerAnchor(anchor(), KEY.publicKeyPem, { tipHash: TIP, entryCount: 5 });
    expect(check).toMatchObject({ ok: true });
  });

  it('rejects a wrong key with bad-signature', () => {
    const check = verifyLedgerAnchor(anchor(), OTHER_KEY.publicKeyPem);
    expect(check).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('detects tampering with every signed field', () => {
    const base = anchor();
    const tampered: Array<[string, LedgerAnchor]> = [
      ['tipHash', { ...base, tipHash: 'a'.repeat(64) }],
      ['entryCount', { ...base, entryCount: 4 }],
      ['gateVersion', { ...base, gateVersion: '9.9.9' }],
      ['kind', { ...base, kind: 'other' as LedgerAnchor['kind'] }],
      ['signature', { ...base, signature: Buffer.from('garbage').toString('base64') }],
    ];
    for (const [field, value] of tampered) {
      const check = verifyLedgerAnchor(value, KEY.publicKeyPem);
      if (field === 'kind') {
        expect(check).toMatchObject({ ok: false, reason: 'bad-format' });
      } else {
        expect(check).toMatchObject({ ok: false, reason: 'bad-signature' });
      }
    }
  });

  it('rejects non-anchor values with bad-format', () => {
    for (const bad of [null, 42, 'x', {}, { formatVersion: 1 }]) {
      expect(verifyLedgerAnchor(bad, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });
    }
  });

  it('rejects anchors whose fields are only inherited from a prototype', () => {
    const inherited = Object.create(anchor());
    expect(verifyLedgerAnchor(inherited, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });
  });

  it('rejects hostile getters and proxies with bad-format without throwing', () => {
    let reads = 0;
    const withGetter = { ...anchor() };
    Object.defineProperty(withGetter, 'gateVersion', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('boom');
      },
    });
    expect(isLedgerAnchor(withGetter)).toBe(false);
    expect(reads).toBe(0);
    expect(verifyLedgerAnchor(withGetter, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const badPrototype = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('proto boom');
      },
    });
    expect(isLedgerAnchor(badPrototype)).toBe(false);
    expect(verifyLedgerAnchor(badPrototype, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });

    const badDescriptor = new Proxy(anchor(), {
      getOwnPropertyDescriptor() {
        throw new Error('descriptor boom');
      },
    });
    expect(isLedgerAnchor(badDescriptor)).toBe(false);
    expect(verifyLedgerAnchor(badDescriptor, KEY.publicKeyPem)).toMatchObject({ ok: false, reason: 'bad-format' });
  });

  it('checks expected bindings after the signature', () => {
    const signed = anchor();
    expect(verifyLedgerAnchor(signed, KEY.publicKeyPem, { tipHash: 'b'.repeat(64) })).toMatchObject({
      ok: false,
      reason: 'binding-mismatch',
    });
    expect(verifyLedgerAnchor(signed, KEY.publicKeyPem, { entryCount: 99 })).toMatchObject({
      ok: false,
      reason: 'binding-mismatch',
    });
    expect(verifyLedgerAnchor(signed, KEY.publicKeyPem, { gateVersion: 'other' })).toMatchObject({
      ok: false,
      reason: 'binding-mismatch',
    });
  });

  it('throws only for an unparseable public key (caller-side bug)', () => {
    expect(() => verifyLedgerAnchor(anchor(), 'not a pem')).toThrow(RangeError);
  });
});

describe('ledger loop (session → inspect → anchor → verify)', () => {
  it('anchors and verifies a real TxLedger tip', () => {
    const ledger = new TxLedger();
    ledger.append('staged', { kind: 'staged', zone: 'main', proposalId: 'p1', seq: 1, verdict: 'pass' });
    ledger.append('committed', { kind: 'committed', zone: 'main', proposalId: 'p1', committedSeq: 2 });
    const entries = ledger.getEntries();
    const inspection = inspectLedger(entries);
    expect(inspection.status).toBe('ok');
    if (inspection.status !== 'ok') return;
    const signed = signLedgerAnchor(inspection.tipHash, inspection.entryCount, {
      gateVersion: '0.2.0',
      privateKeyPem: KEY.privateKeyPem,
    });
    const check = verifyLedgerAnchor(
      JSON.parse(JSON.stringify(signed)),
      KEY.publicKeyPem,
      { tipHash: inspection.tipHash, entryCount: inspection.entryCount },
    );
    expect(check).toMatchObject({ ok: true });
  });

  it('an anchor over a truncated chain fails the binding check against the full chain', () => {
    const ledger = new TxLedger();
    ledger.append('a', { n: 1 });
    ledger.append('b', { n: 2 });
    const full = inspectLedger(ledger.getEntries());
    if (full.status !== 'ok') throw new Error('unreachable');
    const signed = signLedgerAnchor(full.tipHash, full.entryCount, {
      gateVersion: 'v',
      privateKeyPem: KEY.privateKeyPem,
    });
    // 伪造：锚定全链的 anchor 拿去对截断链（tip 相同、entryCount 少 1）
    const truncated = inspectLedger(ledger.getEntries().slice(0, 1));
    if (truncated.status !== 'ok') throw new Error('unreachable');
    const check = verifyLedgerAnchor(signed, KEY.publicKeyPem, {
      tipHash: truncated.tipHash,
      entryCount: truncated.entryCount,
    });
    expect(check).toMatchObject({ ok: false, reason: 'binding-mismatch' });
  });
});

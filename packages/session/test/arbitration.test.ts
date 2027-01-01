import { arbitrate } from '../src/arbitration';
import type { ConfirmationPolicy } from '../src/arbitration';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const POLICIES: ConfirmationPolicy[] = ['user-confirm', 'auto', 'never'];

describe('arbitrate (v2 §9.2 fixed evaluation order)', () => {
  it('level 1 user-lock denies regardless of every other input', () => {
    for (const userPreference of [undefined, ...POLICIES]) {
      for (const platformPolicy of [undefined, ...POLICIES]) {
        for (const agentRequest of [undefined, ...POLICIES]) {
          const result = arbitrate({ userLock: true, userPreference, platformPolicy, agentRequest });
          expect(result.allowed).toBe(false);
          expect(result.decidedBy).toBe('user-lock');
          expect(result.trace).toEqual([
            { level: 'user-lock', outcome: 'deny', detail: 'zone-level user lock is active' },
          ]);
        }
      }
    }
  });

  it('user preference outranks platform policy and agent request', () => {
    for (const loser of POLICIES) {
      const result = arbitrate({
        userLock: false,
        userPreference: 'never',
        platformPolicy: loser,
        agentRequest: loser,
      });
      expect(result).toMatchObject({ allowed: true, confirmation: 'never', decidedBy: 'user-preference' });
      expect(result.trace.map((entry) => entry.level)).toEqual(['user-lock', 'user-preference']);
      expect(result.trace[0]).toMatchObject({ outcome: 'skip' });
      expect(result.trace[1]).toMatchObject({ outcome: 'decide' });
    }
  });

  it('platform policy outranks agent request', () => {
    const result = arbitrate({ userLock: false, platformPolicy: 'auto', agentRequest: 'never' });
    expect(result).toMatchObject({ allowed: true, confirmation: 'auto', decidedBy: 'platform-policy' });
    expect(result.trace.map((entry) => entry.level)).toEqual(['user-lock', 'user-preference', 'platform-policy']);
  });

  it('agent request applies when no higher input exists', () => {
    const result = arbitrate({ userLock: false, agentRequest: 'auto' });
    expect(result).toMatchObject({ allowed: true, confirmation: 'auto', decidedBy: 'agent-proposal' });
    expect(result.trace.map((entry) => entry.level)).toEqual([
      'user-lock',
      'user-preference',
      'platform-policy',
      'agent-proposal',
    ]);
  });

  it('falls back to the conservative default user-confirm', () => {
    const result = arbitrate({ userLock: false });
    expect(result).toMatchObject({ allowed: true, confirmation: 'user-confirm', decidedBy: 'default' });
    expect(result.trace.map((entry) => entry.level)).toEqual([
      'user-lock',
      'user-preference',
      'platform-policy',
      'agent-proposal',
      'default',
    ]);
    expect(result.trace.every((entry) => entry.outcome === 'skip' || entry.level === 'default')).toBe(true);
  });

  it('rejects invalid confirmation policies fail-loud instead of leaking them to commit', () => {
    for (const field of ['userPreference', 'platformPolicy', 'agentRequest'] as const) {
      for (const bad of ['AUTO', 'manual', '', 1, null, true]) {
        expect(() =>
          arbitrate({ userLock: false, [field]: bad } as unknown as Parameters<typeof arbitrate>[0]),
        ).toThrow(RangeError);
      }
    }
  });

  it('is deterministic: same inputs, same result and trace (200 runs)', () => {
    const requestArb = fc.record({
      userLock: fc.boolean(),
      userPreference: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
      platformPolicy: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
      agentRequest: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
    });
    fc.assert(
      fc.property(requestArb, (inputs) => {
        expect(arbitrate(inputs)).toEqual(arbitrate(inputs));
      }),
      { numRuns: 200 },
    );
  });

  it('respects the priority order for every input combination (300 runs)', () => {
    const requestArb = fc.record({
      userLock: fc.boolean(),
      userPreference: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
      platformPolicy: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
      agentRequest: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
    });
    fc.assert(
      fc.property(requestArb, (inputs) => {
        const result = arbitrate(inputs);
        if (inputs.userLock) {
          expect(result.allowed).toBe(false);
          expect(result.decidedBy).toBe('user-lock');
          return;
        }
        expect(result.allowed).toBe(true);
        if (inputs.userPreference !== undefined) {
          expect(result.confirmation).toBe(inputs.userPreference);
          expect(result.decidedBy).toBe('user-preference');
        } else if (inputs.platformPolicy !== undefined) {
          expect(result.confirmation).toBe(inputs.platformPolicy);
          expect(result.decidedBy).toBe('platform-policy');
        } else if (inputs.agentRequest !== undefined) {
          expect(result.confirmation).toBe(inputs.agentRequest);
          expect(result.decidedBy).toBe('agent-proposal');
        } else {
          expect(result.confirmation).toBe('user-confirm');
          expect(result.decidedBy).toBe('default');
        }
        // trace 以固定层序排列且终于决定层
        const levels = result.trace.map((entry) => entry.level);
        const expected = ['user-lock', 'user-preference', 'platform-policy', 'agent-proposal', 'default'];
        expect(expected.join(',').startsWith(levels.join(','))).toBe(true);
        expect(levels[levels.length - 1]).toBe(result.decidedBy);
      }),
      { numRuns: 300 },
    );
  });

  it('reads arbitration inputs via own data descriptors without running getters', () => {
    let reads = 0;
    const accessorPolicy: Record<string, unknown> = { userLock: false, agentRequest: 'auto' };
    Object.defineProperty(accessorPolicy, 'userPreference', {
      enumerable: true,
      get() {
        reads += 1;
        return 'never';
      },
    });
    expect(() =>
      arbitrate(accessorPolicy as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(RangeError);

    const accessorLock: Record<string, unknown> = { userPreference: 'auto' };
    Object.defineProperty(accessorLock, 'userLock', {
      enumerable: true,
      get() {
        reads += 1;
        return false;
      },
    });
    expect(() =>
      arbitrate(accessorLock as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() =>
      arbitrate(revoked as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects a listed arbitration policy key whose descriptor vanishes before reading', () => {
    const target = { userLock: false, userPreference: 'never', platformPolicy: 'auto' };
    const listedButVanishing = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'userPreference' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() =>
      arbitrate(listedButVanishing as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(/userPreference must be an own data property/);
  });

  it('rejects non-enumerable unknown arbitration input keys', () => {
    const hiddenInputs: Record<string, unknown> = { userLock: false };
    Object.defineProperty(hiddenInputs, 'userPrefernce', { value: 'auto', enumerable: false });
    expect(() =>
      arbitrate(hiddenInputs as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(/unknown key "userPrefernce"/);
  });

  it('rejects missing or non-boolean userLock instead of treating falsy values as unlocked', () => {
    expect(() =>
      arbitrate({} as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(RangeError);
    for (const userLock of [undefined, 0, 1, '', 'false', null, {}, []]) {
      expect(() =>
        arbitrate({ userLock } as unknown as Parameters<typeof arbitrate>[0]),
      ).toThrow(RangeError);
    }
    expect(arbitrate({ userLock: false }).allowed).toBe(true);
    expect(arbitrate({ userLock: true }).allowed).toBe(false);
  });

  it('rejects unknown input keys and array inputs instead of silently ignoring typos', () => {
    expect(() =>
      arbitrate({ userLock: false, userPrefernce: 'auto' } as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(/unknown key "userPrefernce"/);
    expect(() =>
      arbitrate(Object.assign([], { userLock: false }) as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(/arbitration inputs must be an object/);
  });

  it('rejects non-plain arbitration inputs instead of silently dropping inherited preferences', () => {
    const inherited = Object.assign(Object.create({ userPreference: 'auto' }), { userLock: false });
    expect(() => arbitrate(inherited as unknown as Parameters<typeof arbitrate>[0])).toThrow(
      /arbitration inputs must be a plain object/,
    );
    const date = Object.assign(new Date(), { userLock: false });
    expect(() => arbitrate(date as unknown as Parameters<typeof arbitrate>[0])).toThrow(
      /arbitration inputs must be a plain object/,
    );
    const hostileProto = new Proxy(
      { userLock: false },
      {
        getPrototypeOf(): never {
          throw new Error('proto trap');
        },
      },
    );
    expect(() => arbitrate(hostileProto as unknown as Parameters<typeof arbitrate>[0])).toThrow(
      /arbitration inputs must be an object/,
    );
    const nullProto = Object.assign(Object.create(null), { userLock: false, userPreference: 'auto' });
    const result = arbitrate(nullProto as unknown as Parameters<typeof arbitrate>[0]);
    expect(result.confirmation).toBe('auto');
    expect(result.decidedBy).toBe('user-preference');
  });

  it('rejects symbol own keys on arbitration inputs', () => {
    const inputs: Record<PropertyKey, unknown> = { userLock: false };
    inputs[Symbol('extra')] = 'auto';
    expect(() =>
      arbitrate(inputs as unknown as Parameters<typeof arbitrate>[0]),
    ).toThrow(/unknown key "Symbol\(extra\)"/);
  });
});

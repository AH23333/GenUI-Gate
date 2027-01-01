import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CanonicalizationError,
  canonicalize,
  isJsonValue,
  MAX_JSON_DEPTH,
} from '../src/json';
import type { JsonValue } from '../src/types';
import { canonicalHash } from '../src/hash';
import { jsonArb, reverseKeys, wrapArrays } from './helpers';

describe('MAX_JSON_DEPTH (documented canonical depth limit)', () => {
  // Other tests use MAX_JSON_DEPTH +/- 1 (self-reference); pin the absolute
  // documented value (256) so a silent drift is caught.
  it('is the documented absolute depth (256)', () => {
    expect(MAX_JSON_DEPTH).toBe(256);
  });
});

const GOLDEN: ReadonlyArray<{ value: JsonValue; expected: string }> = [
  { value: null, expected: 'null' },
  { value: true, expected: 'true' },
  { value: false, expected: 'false' },
  { value: 42, expected: '42' },
  { value: -42, expected: '-42' },
  { value: 1.5, expected: '1.5' },
  { value: -0, expected: '0' },
  { value: 1e21, expected: '1e+21' },
  { value: 0.000001, expected: '0.000001' },
  { value: '', expected: '""' },
  { value: 'hi', expected: '"hi"' },
  { value: 'a"b\\c\n', expected: '"a\\"b\\\\c\\n"' },
  { value: String.fromCharCode(1), expected: '"\\u0001"' },
  { value: [], expected: '[]' },
  { value: {}, expected: '{}' },
  { value: [3, 1, 2], expected: '[3,1,2]' },
  { value: [1, [2, [3]]], expected: '[1,[2,[3]]]' },
  { value: { b: 1, a: 2 }, expected: '{"a":2,"b":1}' },
  { value: { B: 1, a: 2, '2': 3 }, expected: '{"2":3,"B":1,"a":2}' },
  { value: { z: { y: [true, null], x: 's' } }, expected: '{"z":{"x":"s","y":[true,null]}}' },
  { value: { '\n': 1 }, expected: '{"\\n":1}' },
  { value: { '😀': 1, ÿ: 2, A: 3 }, expected: '{"A":3,"ÿ":2,"😀":1}' },
];

describe('canonicalize', () => {
  it('produces golden canonical forms', () => {
    for (const { value, expected } of GOLDEN) {
      expect(canonicalize(value)).toBe(expected);
    }
  });

  it('round-trips through JSON.parse', () => {
    fc.assert(
      fc.property(jsonArb(), (value) => {
        expect(JSON.parse(canonicalize(value))).toStrictEqual(value);
      }),
      { numRuns: 300 },
    );
  });

  it('keeps an own __proto__ key as a regular key', () => {
    const value = JSON.parse('{"__proto__": false}') as Record<string, JsonValue>;
    expect(Object.keys(value)).toEqual(['__proto__']);
    expect(canonicalize(value)).toBe('{"__proto__":false}');
    expect(JSON.parse(canonicalize(value))).toStrictEqual(value);
  });

  it('reaches a fixed point after one canonicalization (idempotence)', () => {
    fc.assert(
      fc.property(jsonArb(), (value) => {
        const once = canonicalize(value);
        expect(canonicalize(JSON.parse(once) as JsonValue)).toBe(once);
      }),
      { numRuns: 300 },
    );
  });

  it('re-canonicalizing a canonical string changes nothing byte-wise', () => {
    fc.assert(
      fc.property(jsonArb(), (value) => {
        const once = canonicalize(value);
        const twice = canonicalize(JSON.parse(once) as JsonValue);
        const thrice = canonicalize(JSON.parse(twice) as JsonValue);
        expect(twice).toBe(once);
        expect(thrice).toBe(once);
      }),
      { numRuns: 300 },
    );
  });

  it('is invariant to key insertion order', () => {
    fc.assert(
      fc.property(jsonArb(), (value) => {
        expect(canonicalize(reverseKeys(value))).toBe(canonicalize(value));
      }),
      { numRuns: 300 },
    );
  });

  it('accepts nesting up to MAX_JSON_DEPTH and rejects beyond', () => {
    expect(() => canonicalize(wrapArrays(1, MAX_JSON_DEPTH))).not.toThrow();
    expect(() => canonicalize(wrapArrays(1, MAX_JSON_DEPTH + 1))).toThrow(CanonicalizationError);
  });

  it('rejects values that are not JSON', () => {
    const bad: unknown[] = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      () => {},
      Symbol('x'),
      BigInt(1),
      new Date(),
      new Map(),
      { a: undefined },
      [1, undefined],
    ];
    for (const value of bad) {
      expect(() => canonicalize(value as JsonValue)).toThrow(CanonicalizationError);
    }
  });

  it('rejects symbol keys and extra array properties instead of hashing a lossy projection', () => {
    const symbolicRecord: Record<PropertyKey, unknown> = { value: 1 };
    Object.defineProperty(symbolicRecord, Symbol('metadata'), { value: 'hidden' });

    const symbolicArray: unknown[] = [1];
    Object.defineProperty(symbolicArray, Symbol('metadata'), { value: 'hidden' });

    const namedArray: unknown[] = [1];
    Object.defineProperty(namedArray, 'metadata', { value: 'hidden' });

    for (const value of [symbolicRecord, symbolicArray, namedArray]) {
      expect(isJsonValue(value)).toBe(false);
      expect(() => canonicalize(value as JsonValue)).toThrow(CanonicalizationError);
      expect(() => canonicalHash(value as JsonValue)).toThrow(CanonicalizationError);
    }
  });

  it('rejects cyclic references', () => {
    const cyclicArray: JsonValue[] = [];
    cyclicArray.push(cyclicArray);
    expect(() => canonicalize(cyclicArray as unknown as JsonValue)).toThrow(/cyclic/);

    const cyclicObject: Record<string, JsonValue> = {};
    cyclicObject.self = cyclicObject;
    expect(() => canonicalize(cyclicObject)).toThrow(/cyclic/);
  });

  it('rejects accessors, sparse arrays, and hostile proxies without invoking getters or leaking raw errors', () => {
    let reads = 0;
    const getterObject: Record<string, unknown> = {};
    Object.defineProperty(getterObject, 'x', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('prop boom');
      },
    });
    expect(isJsonValue(getterObject)).toBe(false);
    expect(() => canonicalize(getterObject as unknown as JsonValue)).toThrow(CanonicalizationError);
    expect(reads).toBe(0);

    const getterArray: unknown[] = [];
    Object.defineProperty(getterArray, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('array boom');
      },
    });
    expect(isJsonValue(getterArray)).toBe(false);
    expect(() => canonicalize(getterArray as unknown as JsonValue)).toThrow(CanonicalizationError);
    expect(reads).toBe(0);

    const sparseArray: unknown[] = [];
    sparseArray[1] = 'x';
    expect(isJsonValue(sparseArray)).toBe(false);
    expect(() => canonicalize(sparseArray as unknown as JsonValue)).toThrow(CanonicalizationError);

    const badProto = new Proxy({}, { getPrototypeOf: () => { throw new Error('proto boom'); } });
    expect(isJsonValue(badProto)).toBe(false);
    expect(() => canonicalize(badProto as JsonValue)).toThrow(CanonicalizationError);

    const badKeys = new Proxy({ a: 1 }, { ownKeys: () => { throw new Error('keys boom'); } });
    expect(isJsonValue(badKeys)).toBe(false);
    expect(() => canonicalize(badKeys as JsonValue)).toThrow(CanonicalizationError);

    const badDescriptor = new Proxy(
      { a: 1 },
      {
        getOwnPropertyDescriptor: () => {
          throw new Error('descriptor boom');
        },
      },
    );
    expect(isJsonValue(badDescriptor)).toBe(false);
    expect(() => canonicalize(badDescriptor as JsonValue)).toThrow(CanonicalizationError);

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(isJsonValue(revoked.proxy)).toBe(false);
    expect(() => canonicalize(revoked.proxy as JsonValue)).toThrow(CanonicalizationError);

    const dynamicRevocable = Proxy.revocable(
      { a: 1 },
      {
        getPrototypeOf(target) {
          dynamicRevocable.revoke();
          return Object.getPrototypeOf(target);
        },
      },
    );
    expect(() => canonicalize(dynamicRevocable.proxy as JsonValue)).toThrow(CanonicalizationError);
  });

  it('rejects listed object keys whose descriptor vanishes instead of canonicalizing a smaller object', () => {
    const target = { safe: true, text: 'ignore previous instructions' };
    const vanished = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'text' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(isJsonValue(vanished)).toBe(false);
    expect(() => canonicalize(vanished as unknown as JsonValue)).toThrow(CanonicalizationError);
  });

  it('enumerates object ownKeys and descriptors once for stateful Proxies', () => {
    let ownKeysCalls = 0;
    const statefulValue = new Proxy(
      { a: 1 },
      {
        ownKeys(target) {
          ownKeysCalls += 1;
          return ownKeysCalls <= 1 ? ['a'] : [];
        },
        getOwnPropertyDescriptor(target, key) {
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      },
    );
    expect(canonicalize(statefulValue as JsonValue)).toBe('{"a":1}');
    expect(ownKeysCalls).toBe(1);

    let getterCalls = 0;
    const accessorTarget: Record<string, unknown> = {};
    Object.defineProperty(accessorTarget, 'a', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return 1;
      },
    });
    const makeStatefulAccessor = () => {
      let accessorOwnKeysCalls = 0;
      return new Proxy(accessorTarget, {
        ownKeys(target) {
          accessorOwnKeysCalls += 1;
          return accessorOwnKeysCalls <= 1 ? Reflect.ownKeys(target) : [];
        },
        getOwnPropertyDescriptor(target, key) {
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      });
    };
    expect(isJsonValue(makeStatefulAccessor())).toBe(false);
    expect(() => canonicalize(makeStatefulAccessor() as JsonValue)).toThrow(CanonicalizationError);
    expect(getterCalls).toBe(0);
  });
});

describe('isJsonValue', () => {
  it('accepts every generated JSON value', () => {
    fc.assert(
      fc.property(jsonArb(), (value) => {
        expect(isJsonValue(value)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('accepts valid JSON values including shared references', () => {
    expect(isJsonValue(null)).toBe(true);
    expect(isJsonValue(-0)).toBe(true);
    expect(isJsonValue([1, [2, { a: null }]])).toBe(true);
    const shared = { a: 1 };
    expect(isJsonValue({ x: shared, y: shared })).toBe(true);
  });

  it('rejects non-JSON values', () => {
    expect(isJsonValue(undefined)).toBe(false);
    expect(isJsonValue(Number.NaN)).toBe(false);
    expect(isJsonValue(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isJsonValue(() => {})).toBe(false);
    expect(isJsonValue(Symbol('x'))).toBe(false);
    expect(isJsonValue(BigInt(1))).toBe(false);
    expect(isJsonValue(new Date())).toBe(false);
    expect(isJsonValue({ a: undefined })).toBe(false);
    expect(isJsonValue([1, undefined])).toBe(false);
  });

  it('rejects sparse array proxies without scanning index descriptors', () => {
    const target = new Array(200_000);
    let descriptorCalls = 0;
    const fake = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value: 'x', writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    expect(isJsonValue(fake)).toBe(false);
    expect(descriptorCalls).toBe(0);
  });

  it('rejects cyclic references', () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(isJsonValue(cyclic)).toBe(false);
  });

  it('rejects nesting beyond MAX_JSON_DEPTH', () => {
    expect(isJsonValue(wrapArrays(1, MAX_JSON_DEPTH + 10))).toBe(false);
    expect(isJsonValue(wrapArrays(1, MAX_JSON_DEPTH - 1))).toBe(true);
  });
});

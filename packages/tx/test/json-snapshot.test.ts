import { describe, expect, it } from 'vitest';
import { cloneJsonValue } from '../src/json-snapshot';

describe('cloneJsonValue', () => {
  it('rejects accessor, revoked, and non-plain objects instead of dropping fields', () => {
    let reads = 0;
    const accessor: Record<string, unknown> = { ok: 1 };
    Object.defineProperty(accessor, 'bad', {
      enumerable: true,
      get() {
        reads += 1;
        return 2;
      },
    });
    expect(() => cloneJsonValue(accessor as never)).toThrow(RangeError);

    class Box {
      value = 1;
    }
    expect(() => cloneJsonValue(new Box() as never)).toThrow(RangeError);
    expect(() => cloneJsonValue(new Date() as never)).toThrow(RangeError);
    expect(() => cloneJsonValue(new Map() as never)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => cloneJsonValue(revoked as never)).toThrow(RangeError);
    expect(reads).toBe(0);

    const nullProto = Object.assign(Object.create(null), { nested: { list: [1, 'x', true, null] } });
    expect(cloneJsonValue(nullProto as never)).toEqual({ nested: { list: [1, 'x', true, null] } });
  });

  it('rejects arrays carrying extra own named or symbol properties', () => {
    const decorate = (array: unknown[], kind: 'named' | 'symbol', enumerable = true): void => {
      if (kind === 'named') {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      } else {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      }
    };
    for (const kind of ['named', 'symbol'] as const) {
      for (const enumerable of kind === 'named' ? [true, false] : [true]) {
        const top = ['x'];
        decorate(top, kind, enumerable);
        expect(() => cloneJsonValue(top as never)).toThrow(RangeError);

        const nested = { list: [1, 'x'] };
        decorate(nested.list, kind, enumerable);
        expect(() => cloneJsonValue(nested as never)).toThrow(RangeError);
      }
    }
    expect(cloneJsonValue({ list: [1, 'x'] } as never)).toEqual({ list: [1, 'x'] });
  });

  it('rejects object records carrying extra symbol own properties', () => {
    const top: Record<string | symbol, unknown> = { ok: 1 };
    top[Symbol('extra')] = 'hidden';
    expect(() => cloneJsonValue(top as never)).toThrow(RangeError);

    const nested: { inner: Record<string | symbol, unknown> } = { inner: { ok: 1 } };
    nested.inner[Symbol('extra')] = 'hidden';
    expect(() => cloneJsonValue(nested as never)).toThrow(RangeError);
    expect(cloneJsonValue({ nested: { ok: 1 } } as never)).toEqual({ nested: { ok: 1 } });
  });

  it('rejects listed object records whose descriptor vanishes instead of dropping the field', () => {
    const target = { op: 'safe', hidden: 'delete-all' };
    const vanished = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'hidden' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() => cloneJsonValue(vanished as never)).toThrow(RangeError);
  });

  it('rejects cycles and over-deep nesting while allowing shared references', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => cloneJsonValue(cyclic as never)).toThrow(RangeError);
    let deep: unknown = 1;
    for (let i = 0; i < 300; i += 1) deep = { child: deep };
    expect(() => cloneJsonValue(deep as never)).toThrow(RangeError);
    const shared = { x: 1 };
    expect(cloneJsonValue({ a: shared, b: shared } as never)).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it('rejects a sparse array proxy before scanning length index descriptors', () => {
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: 'x' };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => cloneJsonValue(forged as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('reads object ownKeys and descriptors once for stateful Proxies', () => {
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
    expect(cloneJsonValue(statefulValue as never)).toEqual({ a: 1 });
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
    let accessorOwnKeysCalls = 0;
    const statefulAccessor = new Proxy(accessorTarget, {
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
    expect(() => cloneJsonValue(statefulAccessor as never)).toThrow(RangeError);
    expect(getterCalls).toBe(0);
  });

  it('preserves hidden non-enumerable data fields while ignoring hidden toJSON getters', () => {
    const payload: Record<string, unknown> = { visible: 'ok' };
    Object.defineProperty(payload, 'hidden', { value: 'secret', enumerable: false, configurable: true });
    const copied = cloneJsonValue(payload as never) as Record<string, unknown>;
    expect(Object.keys(copied)).toEqual(['visible', 'hidden']);
    expect(copied['hidden']).toBe('secret');

    let toJSONReads = 0;
    const helper: Record<string, unknown> = { visible: 'ok' };
    Object.defineProperty(helper, 'toJSON', {
      enumerable: false,
      configurable: true,
      get() {
        toJSONReads += 1;
        throw new Error('hidden toJSON getter must not run');
      },
    });
    const helperCopied = cloneJsonValue(helper as never) as Record<string, unknown>;
    expect(Object.keys(helperCopied)).toEqual(['visible']);
    expect(Object.prototype.hasOwnProperty.call(helperCopied, 'toJSON')).toBe(false);
    expect(toJSONReads).toBe(0);
  });
});
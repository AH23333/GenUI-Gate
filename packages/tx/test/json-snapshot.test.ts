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
});
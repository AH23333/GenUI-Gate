import { describe, expect, it } from 'vitest';
import { POINTER_MAX_ARRAY_LENGTH, PointerError, pointerGet, pointerSet, pointerTokens } from '../src/pointer';

describe('POINTER_MAX_ARRAY_LENGTH (exact value)', () => {
  // The boundary test uses the literal 100_000 (upper-bound check only); pin the
  // exact exported value so a downward drift (e.g. 100_000 -> 50_000) is caught.
  it('is 100 000', () => {
    expect(POINTER_MAX_ARRAY_LENGTH).toBe(100_000);
  });
});

function model(): Record<string, unknown> {
  return {
    user: { name: 'Ada', tags: ['x', 'y'] },
    items: [
      { id: 1, label: 'one' },
      { id: 2, label: 'two' },
    ],
    'a/b': 'escaped',
    'c~d': 'tilde',
  };
}

describe('pointerTokens', () => {
  it('splits and unescapes tokens', () => {
    expect(pointerTokens('')).toEqual([]);
    expect(pointerTokens('/user/name')).toEqual(['user', 'name']);
    expect(pointerTokens('/a~1b/c~0d')).toEqual(['a/b', 'c~d']);
    expect(pointerTokens('/items/0/label')).toEqual(['items', '0', 'label']);
  });

  it('rejects non-pointer strings', () => {
    expect(() => pointerTokens('user/name')).toThrow(PointerError);
    expect(() => pointerTokens('noslash')).toThrow(PointerError);
  });

  it('rejects non-string pointer values without coercing them', () => {
    let reads = 0;
    const hostile = {
      startsWith() {
        reads += 1;
        return true;
      },
      toString() {
        reads += 1;
        return '/a';
      },
      valueOf() {
        reads += 1;
        return '/a';
      },
    };
    for (const value of [null, undefined, 42, new String('/a'), hostile]) {
      expect(() => pointerTokens(value as unknown as string)).toThrow(PointerError);
    }
    expect(() => pointerGet({}, hostile as unknown as string)).toThrow(PointerError);
    expect(() => pointerSet({}, hostile as unknown as string, 1)).toThrow(PointerError);
    expect(reads).toBe(0);
  });

  it('rejects malformed RFC 6901 escape sequences instead of preserving them literally', () => {
    expect(() => pointerTokens('/a~2b')).toThrow(PointerError);
    expect(() => pointerTokens('/a~')).toThrow(PointerError);
    expect(() => pointerTokens('/~~0')).toThrow(PointerError);
    expect(() => pointerGet({}, '/a~2b')).toThrow(PointerError);
    expect(() => pointerSet({}, '/a~2b', 1)).toThrow(PointerError);
  });
});

describe('pointerGet', () => {
  it('reads objects, arrays and the whole document', () => {
    const root = model();
    expect(pointerGet(root, '/user/name')).toBe('Ada');
    expect(pointerGet(root, '/items/1/label')).toBe('two');
    expect(pointerGet(root, '/a~1b')).toBe('escaped');
    expect(pointerGet(root, '/c~0d')).toBe('tilde');
    expect(pointerGet(root, '')).toBe(root);
  });

  it('returns undefined for missing paths', () => {
    expect(pointerGet(model(), '/missing/key')).toBeUndefined();
    expect(pointerGet(model(), '/user/name/deep')).toBeUndefined();
  });

  it('returns undefined for array indexes at or past a forged array length', () => {
    const forged = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(target, key) {
        if (key === '5') {
          return { value: 'smuggled', writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(pointerGet({ arr: forged }, '/arr/5')).toBeUndefined();
    expect(pointerGet({ arr: forged }, '/arr/0')).toBeUndefined();
    expect(pointerGet({ arr: ['present'] }, '/arr/0')).toBe('present');
  });

  it('fails closed on hostile accessors and revoked proxies without invoking getters', () => {
    let reads = 0;
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, 'x', {
      enumerable: true,
      get() {
        reads += 1;
        return { y: 1 };
      },
    });
    expect(pointerGet(accessor, '/x/y')).toBeUndefined();
    expect(reads).toBe(0);

    const arr = [{ y: 1 }];
    Object.defineProperty(arr, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return { y: 1 };
      },
    });
    expect(pointerGet({ arr }, '/arr/0/y')).toBeUndefined();
    expect(reads).toBe(0);

    const revoked = Proxy.revocable({ a: 1 }, {});
    revoked.revoke();
    expect(pointerGet(revoked.proxy, '/a')).toBeUndefined();
    expect(pointerGet(revoked.proxy, '')).toBe(revoked.proxy);

    expect(() => pointerSet(null as unknown as Record<string, unknown>, '/a', 1)).toThrow(PointerError);
    const accessorRoot: Record<string, unknown> = {};
    Object.defineProperty(accessorRoot, 'a', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    expect(() => pointerSet(accessorRoot, '/a/b', 1)).toThrow(PointerError);
    expect(() => pointerSet(accessorRoot, '/a', null)).toThrow(PointerError);
    expect(reads).toBe(0);

    const revokedRoot = Proxy.revocable({}, {});
    revokedRoot.revoke();
    expect(() => pointerSet(revokedRoot.proxy, '/a', 1)).toThrow(PointerError);

    const arrRoot: unknown[] = [1];
    Object.defineProperty(arrRoot, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    expect(() => pointerSet(arrRoot as unknown as Record<string, unknown>, '/0/x', 1)).toThrow(
      PointerError,
    );
    expect(() =>
      pointerSet(arrRoot as unknown as Record<string, unknown>, '/0', null),
    ).toThrow(PointerError);
    expect(reads).toBe(0);
  });
});

describe('pointerSet', () => {
  it('replaces existing values', () => {
    const root = model();
    pointerSet(root, '/user/name', 'Grace');
    expect(root['user']).toEqual({ name: 'Grace', tags: ['x', 'y'] });
  });

  it('upserts nested objects that do not exist yet', () => {
    const root: Record<string, unknown> = {};
    pointerSet(root, '/contact/email', 'a@b.c');
    expect(root['contact']).toEqual({ email: 'a@b.c' });
  });

  it('replaces values inside arrays', () => {
    const root = model();
    pointerSet(root, '/items/1', { id: 3, label: 'three' });
    expect((root['items'] as Array<Record<string, unknown>>)[1]).toEqual({ id: 3, label: 'three' });
    expect((root['items'] as unknown[]).length).toBe(2);
  });

  it('appends past the array end by padding with null', () => {
    const root = model();
    pointerSet(root, '/items/3', { id: 4, label: 'four' });
    const items = root['items'] as unknown[];
    expect(items.length).toBe(4);
    expect(items[2]).toBeNull();
    expect(items[3]).toEqual({ id: 4, label: 'four' });
  });

  it('pads intermediate array holes with null when upserting through a sparse index', () => {
    const root: Record<string, unknown> = { items: [] };
    pointerSet(root, '/items/2/name', 'x');
    const items = root['items'] as unknown[];
    expect(items).toHaveLength(3);
    expect(Object.hasOwn(items, 0)).toBe(true);
    expect(Object.hasOwn(items, 1)).toBe(true);
    expect(items[0]).toBeNull();
    expect(items[1]).toBeNull();
    expect(items[2]).toEqual({ name: 'x' });
  });

  it('deletes the key when value is null', () => {
    const root = model();
    pointerSet(root, '/user/name', null);
    expect(root['user']).toEqual({ tags: ['x', 'y'] });
    pointerSet(root, '/user', null);
    expect(root).not.toHaveProperty('user');
  });

  it('splices arrays on null delete', () => {
    const root = model();
    pointerSet(root, '/items/0', null);
    const items = root['items'] as unknown[];
    expect(items.length).toBe(1);
    expect(items[0]).toEqual({ id: 2, label: 'two' });
  });

  it('deleting through missing or null ancestors is a no-op without creating containers or padding arrays', () => {
    const empty: Record<string, unknown> = {};
    pointerSet(empty, '/a/b', null);
    expect(empty).toEqual({});

    const nullParent: Record<string, unknown> = { a: null };
    pointerSet(nullParent, '/a/b/c', null);
    expect(nullParent).toEqual({ a: null });

    const emptyItems: Record<string, unknown> = { items: [] };
    pointerSet(emptyItems, '/items/0/x', null);
    pointerSet(emptyItems, '/items/2/x', null);
    expect(emptyItems).toEqual({ items: [] });

    const nullItem: Record<string, unknown> = { items: [null] };
    pointerSet(nullItem, '/items/0/x', null);
    expect(nullItem).toEqual({ items: [null] });

    const existingItem: Record<string, unknown> = { items: [{ x: 1, y: 2 }] };
    pointerSet(existingItem, '/items/0/x', null);
    expect(existingItem).toEqual({ items: [{ y: 2 }] });

    const scalar: Record<string, unknown> = { a: 1 };
    expect(() => pointerSet(scalar, '/a/b', null)).toThrow(PointerError);
    expect(scalar).toEqual({ a: 1 });
  });

  it('creates intermediate containers over nulls', () => {
    const root: Record<string, unknown> = { a: null };
    pointerSet(root, '/a/b/c', 1);
    expect(root['a']).toEqual({ b: { c: 1 } });
  });

  it('rejects invalid targets instead of throwing raw TypeError', () => {
    const root = model();
    expect(() => pointerSet(root, '/user/name/first', 'x')).toThrow(PointerError);
    expect(() => pointerSet(root, '/items/notanindex', 1)).toThrow(PointerError);
    expect(() => pointerSet(root, '', 'x')).toThrow(PointerError);
  });

  it('rejects array indices beyond the pointer array limit instead of unbounded padding', () => {
    const root = model();
    expect(() => pointerSet(root, '/items/9007199254740991', 'x')).toThrow(PointerError);
    expect(() => pointerSet(root, '/items/9007199254740991', 'x')).toThrow(
      /exceeds the pointer array limit/,
    );
    expect(() => pointerSet(root, `/items/${100_000}`, 'x')).toThrow(PointerError);
    expect(() => pointerSet(root, `/items/${100_000}/deep`, 1)).toThrow(PointerError);
    expect((root['items'] as unknown[]).length).toBe(2);
  });

  it('rejects a forged array length above the pointer array limit before splicing', () => {
    const makeForged = () => {
      let reads = 0;
      const forged = new Proxy([] as unknown[], {
        getOwnPropertyDescriptor(_target, prop) {
          if (prop === 'length') {
            return { value: 200_000, writable: true, enumerable: false, configurable: false };
          }
          reads += 1;
          return undefined;
        },
        ownKeys() {
          return ['length'];
        },
      });
      return { forged, reads: () => reads };
    };

    const root = makeForged();
    expect(() =>
      pointerSet(root.forged as unknown as Record<string, unknown>, '/0', null),
    ).toThrow(/array length exceeds the pointer array limit/);
    expect(root.reads()).toBe(0);

    const nested = makeForged();
    expect(() => pointerSet({ items: nested.forged }, '/items/0', null)).toThrow(
      /array length exceeds the pointer array limit/,
    );
    expect(nested.reads()).toBe(0);
  });

  it('never pollutes Object.prototype through a "__proto__" pointer (PIT-009 regression)', () => {
    const doc: Record<string, unknown> = {};
    pointerSet(doc, '/__proto__/polluted', 'x');
    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(doc, '__proto__')).toBe(true);
    expect(pointerGet(doc, '/__proto__/polluted')).toBe('x');

    const deleted: Record<string, unknown> = {};
    pointerSet(deleted, '/__proto__/polluted', 'x');
    pointerSet(deleted, '/__proto__/polluted', null);
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('treats inherited properties as absent and writes own keys only (PIT-009 regression)', () => {
    const doc: Record<string, unknown> = {};
    expect(pointerGet(doc, '/toString')).toBeUndefined();
    expect(pointerGet(doc, '/constructor')).toBeUndefined();
    expect(pointerGet(doc, '/hasOwnProperty')).toBeUndefined();

    pointerSet(doc, '/toString/', 0);
    expect(Object.hasOwn(doc, 'toString')).toBe(true);
    expect(pointerGet(doc, '/toString/')).toBe(0);

    pointerSet(doc, '/a/constructor', 'own');
    expect(Object.prototype).not.toHaveProperty('a');
    expect(pointerGet(doc, '/a/constructor')).toBe('own');
  });

  it('throws without half-splicing when a later array entry is an accessor', () => {
    let reads = 0;
    const items: unknown[] = ['a', 'b', 'c', 'd'];
    Object.defineProperty(items, '3', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 'hostile';
      },
    });
    const root: Record<string, unknown> = { items };
    expect(() => pointerSet(root, '/items/1', null)).toThrow(PointerError);
    expect(reads).toBe(0);
    expect(items.length).toBe(4);
    expect([items[0], items[1], items[2]]).toEqual(['a', 'b', 'c']);
    const descriptor = Object.getOwnPropertyDescriptor(items, '3');
    expect(descriptor !== undefined && !('value' in descriptor)).toBe(true);
  });

  it('throws without half-splicing when a later target slot is non-configurable', () => {
    const items: unknown[] = ['a', 'b', 'c', 'd'];
    Object.defineProperty(items, '2', {
      value: 'c',
      writable: true,
      enumerable: true,
      configurable: false,
    });
    const root: Record<string, unknown> = { items };
    expect(() => pointerSet(root, '/items/1', null)).toThrow(PointerError);
    expect(items.length).toBe(4);
    expect([items[0], items[1], items[2], items[3]]).toEqual(['a', 'b', 'c', 'd']);
  });

  it('throws without half-splicing when the array length cannot be shrunk', () => {
    const items: unknown[] = ['a', 'b', 'c'];
    Object.defineProperty(items, 'length', { writable: false });
    const root: Record<string, unknown> = { items };
    expect(() => pointerSet(root, '/items/0', null)).toThrow(/cannot shrink array length/);
    expect(items.length).toBe(3);
    expect([items[0], items[1], items[2]]).toEqual(['a', 'b', 'c']);
  });
});

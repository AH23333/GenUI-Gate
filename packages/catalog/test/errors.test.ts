import { describe, expect, it, vi } from 'vitest';
import { CatalogGenerateError, generateCatalog } from '../src';
import type { GenerateOptions } from '../src';
import { generateFromSource } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

describe('catalog generation errors', () => {
  it('lists available type aliases when the map name is missing', () => {
    expect(() =>
      generateFromSource(`
        export type OtherMap = { Text: { text: string } };
      `),
    ).toThrowError(CatalogGenerateError);
    expect(() =>
      generateFromSource(`
        export type OtherMap = { Text: { text: string } };
      `),
    ).toThrowError(/available: OtherMap/);
  });

  it('rejects a non-object map type', () => {
    expect(() =>
      generateFromSource('export type GenuiCatalogProps = string;'),
    ).toThrowError(/must be an object type mapping component ids/);
  });

  it('rejects an empty map', () => {
    expect(() => generateFromSource('export type GenuiCatalogProps = {};')).toThrowError(/maps no components/);
  });

  it('requires either source or entryPath', () => {
    expect(() => generateCatalog({})).toThrowError(/either entryPath or source is required/);
  });

  it('rejects a missing entry file', () => {
    expect(() => generateCatalog({ entryPath: 'does/not/exist.ts' })).toThrowError(/entry file not found/);
  });

  it('rejects directory entry and tsconfig paths as catalog errors instead of raw EISDIR failures', () => {
    expect(() => generateCatalog({ entryPath: '.' })).toThrowError(CatalogGenerateError);
    expect(() => generateCatalog({ entryPath: '.' })).toThrowError(/entry path is not a file/);
    expect(() =>
      generateCatalog({
        source: 'export type GenuiCatalogProps = {};',
        tsconfigPath: '.',
      }),
    ).toThrowError(CatalogGenerateError);
    expect(() =>
      generateCatalog({
        source: 'export type GenuiCatalogProps = {};',
        tsconfigPath: '.',
      }),
    ).toThrowError(/tsconfig is not a file/);
  });

  it('reads generate options via own data descriptors without running getters', () => {
    let reads = 0;
    const options: Record<string, unknown> = {
      source: 'export type GenuiCatalogProps = { Text: { text: string } };',
    };
    for (const field of ['mapName', 'strict', 'source', 'entryPath', 'tsconfigPath'] as const) {
      const hostile: Record<string, unknown> = { ...options };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          reads += 1;
          return options[field];
        },
      });
      expect(() => generateCatalog(hostile as unknown as GenerateOptions)).toThrow(RangeError);
    }
    const { proxy: revoked, revoke } = Proxy.revocable(options, {});
    revoke();
    expect(() => generateCatalog(revoked as unknown as GenerateOptions)).toThrow(RangeError);
    expect(() => generateCatalog(null as unknown as GenerateOptions)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(generateCatalog(options as unknown as GenerateOptions).catalog.Text).toBeDefined();
  });
  it('rejects listed generate option keys whose descriptor vanishes instead of defaulting', () => {
    const source = 'export type GenuiCatalogProps = { Text: { text: string } };';
    const values: Record<string, unknown> = {
      source,
      entryPath: 'unused-entry.ts',
      mapName: 'GenuiCatalogProps',
      strict: false,
      tsconfigPath: 'does/not/exist.json',
    };
    for (const field of ['source', 'entryPath', 'mapName', 'strict', 'tsconfigPath'] as const) {
      const vanished = new Proxy(values, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === field ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
      expect(() => generateCatalog(vanished as unknown as GenerateOptions), field).toThrow(
        `catalog options.${field} must be an own data property`,
      );
    }
    const explicitUndefined = generateCatalog({
      source,
      strict: undefined,
      tsconfigPath: undefined,
    } as unknown as GenerateOptions);
    expect(explicitUndefined.catalog.Text).toBeDefined();
  });

  it('rejects null and wrong-typed option values instead of defaulting or coercing', () => {
    const source = 'export type GenuiCatalogProps = { Text: { text: string } };';
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ source, mapName: null }, /catalog options\.mapName must be a string when provided/],
      [{ source, strict: null }, /catalog options\.strict must be a boolean when provided/],
      [{ source, strict: 'false' }, /catalog options\.strict must be a boolean when provided/],
      [{ source: 123 }, /catalog options\.source must be a string when provided/],
      [{ entryPath: 123 }, /catalog options\.entryPath must be a string when provided/],
      [{ tsconfigPath: null }, /catalog options\.tsconfigPath must be a string when provided/],
      [{ source, mapName: 7 }, /catalog options\.mapName must be a string when provided/],
    ];
    for (const [options, pattern] of cases) {
      expect(() => generateCatalog(options as unknown as GenerateOptions), JSON.stringify(options)).toThrow(pattern);
    }
    expect(generateCatalog({ source, strict: false }).catalog.Text).toBeDefined();
  });

  it('rejects blank string options before touching the filesystem or TypeScript', () => {
    const source = 'export type GenuiCatalogProps = { Text: { text: string } };';
    for (const key of ['source', 'entryPath', 'mapName', 'tsconfigPath'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
        const options = key === 'source' || key === 'entryPath' ? { [key]: blank } : { source, [key]: blank };
        expect(() => generateCatalog(options as unknown as GenerateOptions), `${key}=${JSON.stringify(blank)}`).toThrow(
          `catalog options.${key} must be a non-empty string when provided`,
        );
      }
    }
  });

  it('rejects unknown option keys instead of silently ignoring them', () => {
    const source = 'export type GenuiCatalogProps = { Text: { text: string } };';
    // "tsconfig" / "strictMode" typos used to be ignored: generation silently
    // proceeded without the tsconfig paths or with default strictness.
    expect(() => generateCatalog({ source, tsconfig: 'tsconfig.json' } as unknown as GenerateOptions)).toThrow(
      RangeError,
    );
    expect(() => generateCatalog({ source, strictMode: false } as unknown as GenerateOptions)).toThrow(RangeError);
    expect(() => generateCatalog({ source, entrypath: 'x.ts' } as unknown as GenerateOptions)).toThrow(RangeError);
  });

  it('rejects non-enumerable unknown generate option keys', () => {
    const options: Record<string, unknown> = {
      source: 'export type GenuiCatalogProps = { Text: { text: string } };',
    };
    Object.defineProperty(options, 'tsconfig', { value: 'tsconfig.json', enumerable: false });
    expect(() => generateCatalog(options as unknown as GenerateOptions)).toThrow(/unknown key "tsconfig"/);
  });

  it('rejects symbol generate option keys', () => {
    const options: Record<PropertyKey, unknown> = {
      source: 'export type GenuiCatalogProps = { Text: { text: string } };',
    };
    options[Symbol('unknown')] = true;
    expect(() => generateCatalog(options as unknown as GenerateOptions)).toThrow(RangeError);
  });

  it('rejects non-plain generate options instead of silently ignoring inherited mapName and strictness', () => {
    const source = `
      export type GenuiCatalogProps = { Text: { text: string } };
      export type CustomMap = { Image: { src: string } };
    `;
    const inherited = Object.create({ mapName: 'CustomMap', strict: false });
    inherited.source = source;
    expect(() => generateCatalog(inherited as GenerateOptions)).toThrow(
      /catalog options must be a plain object/,
    );
    const date = Object.assign(new Date(), { source });
    expect(() => generateCatalog(date as never)).toThrow(/catalog options must be a plain object/);
    const hostileProto = new Proxy(
      { source },
      {
        getPrototypeOf(): never {
          throw new Error('options proto trap');
        },
      },
    );
    expect(() => generateCatalog(hostileProto as never)).toThrow(/catalog options must be an object/);
    const nullProto = Object.assign(Object.create(null), { source, mapName: 'CustomMap' });
    expect(Object.keys(generateCatalog(nullProto as never).catalog)).toEqual(['Image']);
  });

  it('rejects a missing tsconfig', () => {
    expect(() =>
      generateCatalog({ source: 'export type GenuiCatalogProps = {};', tsconfigPath: 'does/not/exist.json' }),
    ).toThrowError(/tsconfig not found/);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { CatalogGenerateError, generateCatalog } from '../src';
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

  it('rejects a missing tsconfig', () => {
    expect(() =>
      generateCatalog({ source: 'export type GenuiCatalogProps = {};', tsconfigPath: 'does/not/exist.json' }),
    ).toThrowError(/tsconfig not found/);
  });
});

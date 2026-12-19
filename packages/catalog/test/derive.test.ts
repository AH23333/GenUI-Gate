import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCatalog, type Catalog } from '@genui/gate';
import { renderCatalogJson } from '../src';
import { CORE, cleanupTempDirs, generateFromSource } from './helpers';

// ts-morph spins up a full TypeScript project per test case; coverage
// instrumentation multiplies that cost past the default 5s timeout.
vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupTempDirs);

describe('catalog derivation', () => {
  it('derives primitive props with optional/required split', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Column).toEqual({
      propsSchema: {
        type: 'object',
        properties: {
          gap: { type: 'number' },
          align: { enum: ['start', 'center', 'end'] },
          ariaLabel: { type: 'string' },
        },
        additionalProperties: false,
      },
    });
  });

  it('derives literal unions as enum and tracks required props', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Text).toEqual({
      propsSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          tone: { enum: ['default', 'muted', 'danger'] },
          lines: { enum: [1, 2, 3] },
        },
        required: ['text', 'tone'],
        additionalProperties: false,
      },
    });
  });

  it('derives arrays, booleans, and single boolean literals', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Row).toEqual({
      propsSchema: {
        type: 'object',
        properties: {
          columns: { type: 'array' },
          wrap: { type: 'boolean' },
          disabled: { const: true },
        },
        required: ['columns', 'wrap'],
        additionalProperties: false,
      },
    });
  });

  it('includes inherited members from interface extends', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Banner).toEqual({
      propsSchema: {
        type: 'object',
        properties: {
          gap: { type: 'number' },
          align: { enum: ['start', 'center', 'end'] },
          ariaLabel: { type: 'string' },
          variant: { enum: ['info', 'warn'] },
        },
        required: ['variant'],
        additionalProperties: false,
      },
    });
  });

  it('merges intersections of object types', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Mixed).toEqual(catalog.Banner);
  });

  it('omits method props with a warning but keeps data props', () => {
    const { catalog, warnings } = generateFromSource(CORE);
    expect(catalog.Callback).toEqual({
      propsSchema: {
        type: 'object',
        properties: { label: { type: 'string' } },
        required: ['label'],
        additionalProperties: false,
      },
    });
    expect(warnings.join('\n')).toContain('method props (onClick)');
  });

  it('omits additionalProperties when a string index signature is present', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Loose).toEqual({
      propsSchema: {
        type: 'object',
        properties: { known: { type: 'string' } },
      },
    });
  });

  it('leaves all-methods object props unconstrained with a warning', () => {
    const { catalog, warnings } = generateFromSource(CORE);
    expect(catalog.Clock).toEqual({
      propsSchema: {
        type: 'object',
        properties: { clock: {} },
        required: ['clock'],
        additionalProperties: false,
      },
    });
    expect(warnings.join('\n')).toContain('method props (getTime, toISO)');
  });

  it('derives enums from member values and numeric literal unions', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.Nav).toEqual({
      propsSchema: {
        type: 'object',
        properties: {
          direction: { enum: ['up', 'down'] },
          count: { enum: [1, 2] },
        },
        required: ['direction', 'count'],
        additionalProperties: false,
      },
    });
  });

  it('leaves null unions unconstrained with a warning', () => {
    const { catalog, warnings } = generateFromSource(CORE);
    expect(catalog.NullUnion).toEqual({
      propsSchema: {
        type: 'object',
        properties: { value: {} },
        required: ['value'],
        additionalProperties: false,
      },
    });
    expect(warnings.join('\n')).toContain('unions with null cannot be expressed');
  });

  it('warns on unknown and any props', () => {
    const { catalog, warnings } = generateFromSource(CORE);
    expect(catalog.Any).toEqual({
      propsSchema: {
        type: 'object',
        properties: { payload: {}, raw: {} },
        required: ['payload', 'raw'],
        additionalProperties: false,
      },
    });
    const text = warnings.join('\n');
    expect(text).toContain('unknown leaves the schema unconstrained');
    expect(text).toContain('any leaves the schema unconstrained');
  });

  it('skips undefined-only optional props', () => {
    const { catalog } = generateFromSource(CORE);
    expect(catalog.NeverShow).toEqual({
      propsSchema: {
        type: 'object',
        properties: { keep: { type: 'boolean' } },
        required: ['keep'],
        additionalProperties: false,
      },
    });
  });

  it('reports the component count and passes gate validateCatalog (dogfood)', () => {
    const result = generateFromSource(CORE);
    expect(result.componentCount).toBe(12);
    expect(() => validateCatalog(result.catalog)).not.toThrow();
  });

  it('shallows out schemas nested deeper than the gate depth limit', () => {
    const { catalog, warnings } = generateFromSource(`
      export interface DeepProps { a: { b: { c: { d: { e: { f: { g: { h: { i: string } } } } } } } } }
      export type GenuiCatalogProps = { Deep: DeepProps };
    `);
    const schema = catalog.Deep!.propsSchema;
    const g = schema.properties!.a!.properties!.b!.properties!.c!.properties!.d!.properties!.e!.properties!.f!.properties!.g!;
    expect(g).toEqual({ type: 'object' });
    expect(warnings.join('\n')).toContain('nesting exceeds the schema depth limit');
    expect(() => validateCatalog(catalog)).not.toThrow();
  });

  it('keeps schemas nested exactly at the depth limit intact', () => {
    const { catalog, warnings } = generateFromSource(`
      export interface OkProps { a: { b: { c: { d: { e: { f: { g: string } } } } } } }
      export type GenuiCatalogProps = { Ok: OkProps };
    `);
    const schema = catalog.Ok!.propsSchema;
    const g = schema.properties!.a!.properties!.b!.properties!.c!.properties!.d!.properties!.e!.properties!.f!.properties!.g!;
    expect(g).toEqual({ type: 'string' });
    expect(warnings.join('\n')).not.toContain('nesting exceeds');
  });

  it('treats number-indexed types as arrays', () => {
    const { catalog } = generateFromSource(`
      export interface PointProps { points: { [index: number]: string }; grid: readonly number[] }
      export type GenuiCatalogProps = { Point: PointProps };
    `);
    const properties = catalog.Point!.propsSchema.properties!;
    expect(properties.points).toEqual({ type: 'array' });
    expect(properties.grid).toEqual({ type: 'array' });
  });

  it('falls back to an unconstrained object schema for non-object props types', () => {
    const { catalog, warnings } = generateFromSource(`
      export type GenuiCatalogProps = { Text: string };
    `);
    expect(catalog.Text).toEqual({ propsSchema: { type: 'object' } });
    expect(warnings.join('\n')).toContain('props type must be object-like');
  });

  it('omits additionalProperties entirely in non-strict mode', () => {
    const { catalog } = generateFromSource(CORE, { strict: false });
    expect(catalog.Column!.propsSchema.additionalProperties).toBeUndefined();
    expect(catalog.Column!.propsSchema.properties).toBeDefined();
  });

  it('emits computed enums as unconstrained with a warning', () => {
    const { catalog, warnings } = generateFromSource(`
      declare function compute(): number;
      export enum Broken { A = compute() }
      export interface BrokenProps { flag: Broken }
      export type GenuiCatalogProps = { Broken: BrokenProps };
    `);
    expect(catalog.Broken!.propsSchema.properties!.flag).toEqual({});
    expect(warnings.join('\n')).toContain('computed members');
  });

  it('handles hostile __proto__ keys without prototype pollution', () => {
    const { catalog } = generateFromSource(`
      export interface HostileProps { '__proto__': string; normal: number }
      export type GenuiCatalogProps = { '__proto__': HostileProps };
    `);
    expect(Object.keys(catalog)).toEqual(['__proto__']);
    expect(Object.hasOwn(catalog, '__proto__')).toBe(true);
    const entry = catalog['__proto__']!;
    expect(Object.hasOwn(entry.propsSchema.properties!, '__proto__')).toBe(true);
    expect(({} as { propsSchema?: unknown }).propsSchema).toBeUndefined();
    const roundTripped = JSON.parse(JSON.stringify(catalog)) as Catalog;
    expect(Object.hasOwn(roundTripped, '__proto__')).toBe(true);
    expect(() => validateCatalog(catalog)).not.toThrow();
  });

  it('is deterministic across runs', () => {
    const first = generateFromSource(CORE);
    const second = generateFromSource(CORE);
    expect(renderCatalogJson(second.catalog)).toBe(renderCatalogJson(first.catalog));
    expect(second.warnings).toEqual(first.warnings);
  });

  it('resolves Partial<T> optionality through symbol flags', () => {
    const { catalog } = generateFromSource(`
      export interface BaseProps { text: string; tone: 'a' | 'b'; count: number }
      export interface PartialProps { rest: Partial<BaseProps> }
      export type GenuiCatalogProps = { Partial: PartialProps };
    `);
    expect(catalog.Partial!.propsSchema.properties!.rest).toEqual({
      type: 'object',
      properties: {
        text: { type: 'string' },
        tone: { enum: ['a', 'b'] },
        count: { type: 'number' },
      },
      additionalProperties: false,
    });
    expect(catalog.Partial!.propsSchema.properties!.rest!.required).toBeUndefined();
  });

  it('resolves Pick<T, K> to the selected required subset', () => {
    const { catalog } = generateFromSource(`
      export interface BaseProps { text: string; tone: 'a' | 'b'; count: number }
      export interface PickProps { picked: Pick<BaseProps, 'text' | 'count'> }
      export type GenuiCatalogProps = { Pick: PickProps };
    `);
    expect(catalog.Pick!.propsSchema.properties!.picked).toEqual({
      type: 'object',
      properties: { text: { type: 'string' }, count: { type: 'number' } },
      required: ['text', 'count'],
      additionalProperties: false,
    });
  });

  it('uses the mapped (instantiated) property type, not the original declaration type', () => {
    const { catalog, warnings } = generateFromSource(`
      interface BaseProps { a: string; b: string }
      type Doubled = { [K in keyof BaseProps]: number };
      export interface WrapperProps { mapped: Doubled; optional: Partial<BaseProps> }
      export type GenuiCatalogProps = { Mapped: WrapperProps };
    `);
    expect(warnings).toEqual([]);
    expect(catalog.Mapped!.propsSchema.properties!.mapped).toEqual({
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
      additionalProperties: false,
    });
    expect(catalog.Mapped!.propsSchema.properties!.optional).toEqual({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      additionalProperties: false,
    });
  });

  it('uses instantiated map-level props types for mapped component maps', () => {
    const transformed = generateFromSource(`
      interface BaseProps { Card: { text: string }; Badge: { count: number } }
      export type GenuiCatalogProps = { [K in keyof BaseProps]: { n: number } };
    `);
    expect(transformed.warnings).toEqual([]);
    for (const id of ['Card', 'Badge'] as const) {
      expect(transformed.catalog[id]!.propsSchema).toEqual({
        type: 'object',
        properties: { n: { type: 'number' } },
        required: ['n'],
        additionalProperties: false,
      });
    }
    const synthetic = generateFromSource(`
      export type GenuiCatalogProps = { [K in 'Card' | 'Badge']: { text: number } };
    `);
    expect(synthetic.warnings).toEqual([]);
    for (const id of ['Card', 'Badge'] as const) {
      expect(synthetic.catalog[id]!.propsSchema).toEqual({
        type: 'object',
        properties: { text: { type: 'number' } },
        required: ['text'],
        additionalProperties: false,
      });
    }
  });

  it('treats Record<string, number> as an indexed object without additionalProperties', () => {
    const { catalog } = generateFromSource(`
      export interface RecProps { dict: Record<string, number> }
      export type GenuiCatalogProps = { Rec: RecProps };
    `);
    expect(catalog.Rec!.propsSchema.properties!.dict).toEqual({ type: 'object' });
  });

  it('derives single false and true literals as consts', () => {
    const { catalog } = generateFromSource(`
      export interface BoolProps { off: false; on: true }
      export type GenuiCatalogProps = { Bool: BoolProps };
    `);
    const properties = catalog.Bool!.propsSchema.properties!;
    expect(properties.off).toEqual({ const: false });
    expect(properties.on).toEqual({ const: true });
  });

  it('derives null props as { type: "null" }', () => {
    const { catalog } = generateFromSource(`
      export interface NullProps { nothing: null }
      export type GenuiCatalogProps = { Null: NullProps };
    `);
    expect(catalog.Null!.propsSchema.properties!.nothing).toEqual({ type: 'null' });
  });

  it('leaves never, symbol, and bigint props unconstrained with warnings', () => {
    const { catalog, warnings } = generateFromSource(`
      export interface OddProps { neverFlag: never; sym: symbol; big: bigint }
      export type GenuiCatalogProps = { Odd: OddProps };
    `);
    const properties = catalog.Odd!.propsSchema.properties!;
    expect(properties.neverFlag).toEqual({});
    expect(properties.sym).toEqual({});
    expect(properties.big).toEqual({});
    const text = warnings.join('\n');
    expect(text).toContain('never type');
    expect(text).toContain('is not representable in the JSON Schema subset');
  });

  it('leaves primitive-only and bigint literal unions unconstrained', () => {
    const { catalog, warnings } = generateFromSource(`
      export interface MixedUnionProps { value: string | number; bigs: 1n | 2n }
      export type GenuiCatalogProps = { MixedUnion: MixedUnionProps };
    `);
    const properties = catalog.MixedUnion!.propsSchema.properties!;
    expect(properties.value).toEqual({});
    expect(properties.bigs).toEqual({});
    expect(warnings.join('\n')).toContain('union type cannot be narrowed');
  });

  it('omits class getter accessors like methods', () => {
    const { catalog, warnings } = generateFromSource(`
      export class Widget { name: string = ''; get length(): number { return this.name.length; } }
      export type GenuiCatalogProps = { Widget: Widget };
    `);
    expect(catalog.Widget!.propsSchema).toEqual({
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    });
    expect(warnings.join('\n')).toContain('method props (length)');
  });

  it('warns on mapped-type object properties without resolvable declarations', () => {
    const { catalog, warnings } = generateFromSource(`
      export interface MappedProps { grid: { [K in 'a' | 'b']: number } }
      export type GenuiCatalogProps = { Mapped: MappedProps };
    `);
    expect(catalog.Mapped!.propsSchema.properties!.grid).toEqual({});
    const text = warnings.join('\n');
    expect(text).toContain('unresolvable property declaration');
    expect(text).toContain('no JSON-representable properties');
  });

  it('strips undefined from map-level props unions', () => {
    const { catalog } = generateFromSource(`
      export interface TextProps { text: string }
      export type GenuiCatalogProps = { Text: TextProps | undefined };
    `);
    expect(catalog.Text).toEqual({
      propsSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    });
  });

  it('falls back to an unconstrained object for undefined-only props types', () => {
    const { catalog, warnings } = generateFromSource(`
      export type GenuiCatalogProps = { Undefined: undefined };
    `);
    expect(catalog.Undefined).toEqual({ propsSchema: { type: 'object' } });
    const text = warnings.join('\n');
    expect(text).toContain('undefined is not a JSON value');
    expect(text).toContain('props type must be object-like');
  });

  it('falls back to an unconstrained object for function props types', () => {
    const { catalog, warnings } = generateFromSource(`
      export type GenuiCatalogProps = { Fn: () => void };
    `);
    expect(catalog.Fn).toEqual({ propsSchema: { type: 'object' } });
    const text = warnings.join('\n');
    expect(text).toContain('function types are not JSON-representable');
    expect(text).toContain('props type must be object-like');
  });

  it('leaves intersections with primitive members unconstrained', () => {
    const { catalog, warnings } = generateFromSource(`
      export interface TextProps { text: string }
      export type GenuiCatalogProps = { Weird: TextProps & string };
    `);
    expect(catalog.Weird).toEqual({ propsSchema: { type: 'object' } });
    expect(warnings.join('\n')).toContain('intersection with non-object members');
  });

  it('leaves conflicting intersection properties unconstrained with a warning', () => {
    const { catalog, warnings } = generateFromSource(`
      export type ConflictProps = { label: string; shared: boolean } & { label: number; shared: boolean };
      export type GenuiCatalogProps = { Conflict: ConflictProps };
    `);
    expect(catalog.Conflict).toEqual({
      propsSchema: {
        type: 'object',
        properties: { label: {}, shared: { type: 'boolean' } },
        required: ['label', 'shared'],
        additionalProperties: false,
      },
    });
    const text = warnings.join('\n');
    expect(text).toContain('Conflict.label');
    expect(text).toContain('conflicting property');
  });

  it('warns on empty enums', () => {
    const { catalog, warnings } = generateFromSource(`
      export enum Empty {}
      export interface EmptyProps { e: Empty }
      export type GenuiCatalogProps = { Empty: EmptyProps };
    `);
    expect(catalog.Empty!.propsSchema.properties!.e).toEqual({});
    expect(warnings.join('\n')).toContain('has no members');
  });
});

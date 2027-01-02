import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { gate } from '../src/gate';
import {
  MAX_SCHEMA_DEPTH,
  SchemaManifestError,
  checkSchema,
  schemaShapeErrors,
  validateCatalog,
  validateProps,
  type Catalog,
  type JsonSchemaSubset,
} from '../src/schema';

describe('MAX_SCHEMA_DEPTH (catalog README: gate MAX_SCHEMA_DEPTH(8))', () => {
  // schema.test uses MAX_SCHEMA_DEPTH +/- 1 (self-reference); pin the absolute
  // documented value so a silent drift is caught.
  it('is the documented absolute depth (8)', () => {
    expect(MAX_SCHEMA_DEPTH).toBe(8);
  });
});

function leaf(id: string, type: string, props: JsonObject): IRNode {
  return { id, type, props, slots: {} };
}

describe('schemaShapeErrors / validateCatalog (manifest compile, fail-closed)', () => {
  it('accepts the full supported subset at max depth', () => {
    let schema: JsonSchemaSubset = { type: 'string', minLength: 1, maxLength: 10 };
    for (let i = 0; i < MAX_SCHEMA_DEPTH - 1; i++) {
      schema = { type: 'object', required: ['v'], properties: { v: schema } };
    }
    expect(schemaShapeErrors(schema)).toEqual([]);
    expect(() => validateCatalog({ Deep: { propsSchema: schema } })).not.toThrow();
  });

  it('rejects schemas nesting deeper than the max depth', () => {
    let schema: JsonSchemaSubset = { type: 'string' };
    for (let i = 0; i < MAX_SCHEMA_DEPTH; i++) {
      schema = { type: 'object', properties: { v: schema } };
    }
    const errors = schemaShapeErrors(schema);
    expect(errors.some((error) => error.includes('max depth'))).toBe(true);
    expect(() => validateCatalog({ TooDeep: { propsSchema: schema } })).toThrow(SchemaManifestError);
  });

  it('rejects unsupported keywords ($ref / format / pattern / items)', () => {
    for (const extra of [{ $ref: '#/x' }, { format: 'email' }, { pattern: '^a' }, { items: { type: 'string' } }]) {
      const schema = { type: 'object', ...extra } as unknown as JsonSchemaSubset;
      const errors = schemaShapeErrors(schema);
      expect(errors.some((error) => error.includes('unsupported keyword'))).toBe(true);
      expect(() => validateCatalog({ Bad: { propsSchema: schema } })).toThrow(SchemaManifestError);
    }
  });

  it('rejects non-enumerable unsupported keywords, property schemas, and catalog entries', () => {
    const hiddenSchema: Record<string, unknown> = { type: 'object' };
    Object.defineProperty(hiddenSchema, 'pattern', { value: '^a', enumerable: false });
    expect(
      schemaShapeErrors(hiddenSchema as unknown as JsonSchemaSubset).some((error) =>
        error.includes('unsupported keyword "pattern"'),
      ),
    ).toBe(true);
    expect(
      validateProps(hiddenSchema as unknown as JsonSchemaSubset, {}).some((issue) =>
        issue.message.includes('unsupported keyword "pattern"'),
      ),
    ).toBe(true);
    expect(() =>
      validateCatalog({ Text: { propsSchema: hiddenSchema as unknown as JsonSchemaSubset } }),
    ).toThrow(SchemaManifestError);

    const hiddenProps: Record<string, unknown> = {};
    Object.defineProperty(hiddenProps, 'bad', { value: { pattern: '^a' }, enumerable: false });
    const nestedSchema = { type: 'object', properties: hiddenProps } as unknown as JsonSchemaSubset;
    expect(
      schemaShapeErrors(nestedSchema).some((error) =>
        error.includes('properties.bad: unsupported keyword "pattern"'),
      ),
    ).toBe(true);
    expect(
      validateProps(nestedSchema, {}).some((issue) =>
        issue.message.includes('unsupported keyword "pattern"'),
      ),
    ).toBe(true);

    const hiddenCatalog: Record<string, unknown> = {};
    Object.defineProperty(hiddenCatalog, 'Hidden', {
      value: { propsSchema: hiddenSchema },
      enumerable: false,
    });
    expect(() => validateCatalog(hiddenCatalog as unknown as Catalog)).toThrow(SchemaManifestError);
  });

  it('rejects additionalProperties: true (only false is supported)', () => {
    const schema = { type: 'object', additionalProperties: true } as unknown as JsonSchemaSubset;
    expect(schemaShapeErrors(schema).some((error) => error.includes('additionalProperties'))).toBe(true);
  });

  it('rejects malformed keyword values', () => {
    const cases: JsonSchemaSubset[] = [
      { type: 'widget' } as unknown as JsonSchemaSubset,
      { required: [42] } as unknown as JsonSchemaSubset,
      { minLength: -1 },
      { maxItems: 1.5 },
      { enum: [] },
    ];
    for (const schema of cases) {
      expect(schemaShapeErrors(schema).length).toBeGreaterThan(0);
    }
  });

  it('rejects unsafe integer count keywords', () => {
    for (const keyword of ['minLength', 'maxLength', 'maxItems'] as const) {
      const schema = { [keyword]: Number.MAX_SAFE_INTEGER + 1 } as unknown as JsonSchemaSubset;
      expect(schemaShapeErrors(schema).some((error) => error.includes(`.${keyword}:`)), keyword).toBe(true);
    }
    expect(schemaShapeErrors({ maxLength: Number.MAX_SAFE_INTEGER } as JsonSchemaSubset)).toEqual([]);
  });

  it('rejects non-JSON const values at manifest validation (instead of crashing later in canonicalize)', () => {
    const badValues: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, () => 1, Symbol('s'), { a: undefined }];
    for (const bad of badValues) {
      const schema = { const: bad } as unknown as JsonSchemaSubset;
      const errors = schemaShapeErrors(schema);
      expect(errors.some((error) => error.includes('.const: must be a JSON value'))).toBe(true);
      expect(() => validateCatalog({ Bad: { propsSchema: schema } })).toThrow(SchemaManifestError);
      expect(() =>
        gate(leaf('n', 'Bad', { a: 1 }), { catalog: { Bad: { propsSchema: schema } } }),
      ).toThrow(SchemaManifestError);
    }
    for (const good of [null, false, 0, 'x', [1, 'a'], { k: 'v' }]) {
      const schema = { const: good } as JsonSchemaSubset;
      expect(schemaShapeErrors(schema)).toEqual([]);
      expect(() => validateCatalog({ Good: { propsSchema: schema } })).not.toThrow();
    }
  });

  it('rejects explicit undefined schema keywords instead of silently treating them as absent', () => {
    const schemas: Array<Record<string, unknown>> = [
      { const: undefined },
      { type: undefined },
      { enum: undefined },
      { required: undefined },
      { minimum: undefined },
      { properties: { x: undefined } },
    ];
    for (const schema of schemas) {
      expect(schemaShapeErrors(schema as unknown as JsonSchemaSubset).length, JSON.stringify(Object.keys(schema))).toBeGreaterThan(0);
      expect(() => validateCatalog({ Bad: { propsSchema: schema as unknown as JsonSchemaSubset } })).toThrow(SchemaManifestError);
      expect(validateProps(schema as unknown as JsonSchemaSubset, { x: 1, any: 'ok' }).length).toBeGreaterThan(0);
      expect(() =>
        gate(leaf('root', 'Bad', { x: 1, any: 'ok' }), {
          catalog: { Bad: { propsSchema: schema as unknown as JsonSchemaSubset } },
        }),
      ).toThrow(SchemaManifestError);
    }
  });

  it('validateCatalog collects all component errors into one message', () => {
    const catalog: Catalog = {
      Good: { propsSchema: { type: 'object', properties: { a: { type: 'string' } } } },
      Bad1: { propsSchema: { $ref: '#/x' } as unknown as JsonSchemaSubset },
      Bad2: { propsSchema: { minLength: 'nope' } as unknown as JsonSchemaSubset },
    };
    try {
      validateCatalog(catalog);
      expect.unreachable('validateCatalog should have thrown');
    } catch (error) {
      const message = (error as SchemaManifestError).message;
      expect(message).toContain('Bad1');
      expect(message).toContain('Bad2');
      expect(message).not.toContain('Good');
    }
  });

  it('rejects catalog entries missing propsSchema', () => {
    expect(() => validateCatalog({ NoSchema: {} as never })).toThrow(/missing propsSchema/);
  });

  it('rejects empty and whitespace-only catalog component ids', () => {
    for (const componentId of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() =>
        validateCatalog({ [componentId]: { propsSchema: { type: 'object' } } } as never),
      ).toThrow(/catalog component id must be a non-empty string/);
    }
  });

  it('rejects catalog entries carrying unknown own keys, including hidden ones', () => {
    expect(() =>
      validateCatalog({ Text: { propsSchema: { type: 'string' }, descripton: 'typo' } as never }),
    ).toThrow(/unknown key "descripton"/);
    const hiddenExtra: Record<string, unknown> = { propsSchema: { type: 'string' } };
    Object.defineProperty(hiddenExtra, 'extra', { value: true, enumerable: false });
    expect(() => validateCatalog({ Text: hiddenExtra as never })).toThrow(/unknown key "extra"/);
  });

  it('rejects symbol own keys in catalog and schema records', () => {
    const extra = Symbol('extra');

    const entry: Record<PropertyKey, unknown> = { propsSchema: { type: 'string' } };
    Object.defineProperty(entry, extra, { value: true });
    expect(() => validateCatalog({ Text: entry as never })).toThrow(/unknown key "Symbol\(extra\)"/);

    const catalog: Record<PropertyKey, unknown> = { Text: { propsSchema: { type: 'string' } } };
    Object.defineProperty(catalog, extra, { value: { propsSchema: { type: 'string' } } });
    expect(() => validateCatalog(catalog as never)).toThrow(/Symbol\(extra\)/);

    const schema: Record<PropertyKey, unknown> = { type: 'string' };
    Object.defineProperty(schema, extra, { value: true });
    expect(schemaShapeErrors(schema as never).some((error) => error.includes('Symbol(extra)'))).toBe(true);
    expect(validateProps(schema as never, {}).length).toBeGreaterThan(0);

    const properties: Record<PropertyKey, unknown> = { known: { type: 'string' } };
    Object.defineProperty(properties, extra, { value: { type: 'number' } });
    const nested = { type: 'object', properties } as unknown as JsonSchemaSubset;
    expect(schemaShapeErrors(nested).some((error) => error.includes('Symbol(extra)'))).toBe(true);

    const constValue: Record<PropertyKey, unknown> = { value: 1 };
    Object.defineProperty(constValue, extra, { value: 'metadata' });
    const constSchema = { const: constValue } as unknown as JsonSchemaSubset;
    expect(schemaShapeErrors(constSchema).some((error) => error.includes('.const: must be a JSON value'))).toBe(true);
    expect(() => validateCatalog({ Text: { propsSchema: constSchema } })).toThrow(SchemaManifestError);
    const constPropSchema = { type: 'object', properties: { value: constSchema } } as JsonSchemaSubset;
    expect(validateProps(constPropSchema, { value: { value: 1 } }).length).toBeGreaterThan(0);
  });

  it('rejects catalog entries that are not objects (hostile catalog)', () => {
    expect(() => validateCatalog({ NotAnObject: null as never })).toThrow(/entry must be an object/);
    expect(() => validateCatalog({ AlsoBad: 'nope' as never })).toThrow(/entry must be an object/);
  });

  it('rejects sparse enum and required arrays (holes are not entries)', () => {
    const sparseEnum: unknown[] = [];
    sparseEnum[1] = 'x';
    expect(() => validateCatalog({ X: { propsSchema: { enum: sparseEnum as never } } })).toThrow(
      /enum: entries must be JSON values/,
    );
    const sparseRequired: unknown[] = [];
    sparseRequired[1] = 'label';
    expect(() => validateCatalog({ X: { propsSchema: { required: sparseRequired as never } } })).toThrow(
      /required: entries must be non-empty strings/,
    );
  });

  it('rejects schema enum, required, and const arrays carrying extra own named or symbol properties', () => {
    const decorate = (array: unknown[], kind: 'named' | 'symbol', enumerable = true): void => {
      if (kind === 'named') {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      } else {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      }
    };
    for (const kind of ['named', 'symbol'] as const) {
      for (const enumerable of kind === 'named' ? [true, false] : [true]) {
        const enumValues = ['x'];
        decorate(enumValues, kind, enumerable);
        expect(() => validateCatalog({ X: { propsSchema: { enum: enumValues as never } } })).toThrow(
          SchemaManifestError,
        );
        const enumIssues = validateProps(
          { type: 'object', properties: { v: { enum: enumValues } } } as unknown as JsonSchemaSubset,
          { v: 'x' },
        );
        expect(enumIssues).toHaveLength(1);
        expect(enumIssues[0]!.message).toContain('schema is not readable');

        const required = ['v'];
        decorate(required, kind, enumerable);
        expect(() => validateCatalog({ X: { propsSchema: { required: required as never } } })).toThrow(
          SchemaManifestError,
        );
        const requiredIssues = validateProps(
          { type: 'object', required } as unknown as JsonSchemaSubset,
          {},
        );
        expect(requiredIssues).toHaveLength(1);
        expect(requiredIssues[0]!.message).toContain('schema is not readable');

        const cleanConst = ['x'];
        const constIssues = validateProps(
          { type: 'object', properties: { v: { const: cleanConst } } } as unknown as JsonSchemaSubset,
          { v: ['x'] },
        );
        const decoratedConst = ['x'];
        decorate(decoratedConst, kind, enumerable);
        const constArrayIssues = validateProps(
          { type: 'object', properties: { v: { const: decoratedConst } } } as unknown as JsonSchemaSubset,
          { v: ['x'] },
        );
        expect(constIssues).toHaveLength(0);
        expect(constArrayIssues).toHaveLength(1);
        expect(constArrayIssues[0]!.message).toContain('schema is not readable');
      }
    }
  });

  it('const/enum object literals include non-enumerable own data properties and reject hidden accessors', () => {
    const literal: Record<string, unknown> = { a: 1 };
    Object.defineProperty(literal, 'secret', {
      value: 2,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    const constSchema = { type: 'object', properties: { v: { const: literal } } } as unknown as JsonSchemaSubset;
    const enumSchema = { type: 'object', properties: { v: { enum: [literal] } } } as unknown as JsonSchemaSubset;
    const constIssues = validateProps(constSchema, { v: { a: 1 } });
    expect(constIssues).toHaveLength(1);
    expect(constIssues[0]!.message).toContain('does not match const');
    const enumIssues = validateProps(enumSchema, { v: { a: 1 } });
    expect(enumIssues).toHaveLength(1);
    expect(enumIssues[0]!.message).toContain('does not match any enum entry');
    expect(validateProps(constSchema, { v: { a: 1, secret: 2 } })).toEqual([]);

    let getterCalls = 0;
    const hiddenAccessor: Record<string, unknown> = {};
    Object.defineProperty(hiddenAccessor, 'ghost', {
      enumerable: false,
      get() {
        getterCalls += 1;
        return 1;
      },
    });
    const accessorIssues = validateProps(
      { type: 'object', properties: { v: { const: hiddenAccessor } } } as unknown as JsonSchemaSubset,
      { v: {} },
    );
    expect(accessorIssues).toHaveLength(1);
    expect(accessorIssues[0]!.message).toContain('schema.const.ghost must be an own data property');
    expect(getterCalls).toBe(0);
  });

  it('rejects custom-prototype catalog, entry, and schema objects', () => {
    const inheritedSchema = Object.create({ type: 'string' }) as JsonSchemaSubset;
    expect(schemaShapeErrors(inheritedSchema).length).toBeGreaterThan(0);
    const inheritedCatalog = Object.create({ Gadget: { propsSchema: { type: 'string' } } }) as Catalog;
    expect(() => validateCatalog(inheritedCatalog)).toThrow(SchemaManifestError);
    const inheritedEntry = Object.create({ propsSchema: { type: 'string' } });
    expect(() => validateCatalog({ Gadget: inheritedEntry as never })).toThrow(SchemaManifestError);
    expect(() =>
      validateCatalog({ Gadget: { propsSchema: Object.create({ type: 'string' }) as never } }),
    ).toThrow(SchemaManifestError);
  });

  it('rejects unreadable catalog entry and propsSchema descriptors during one-pass snapshot', () => {
    let getterReads = 0;
    const catalogWithAccessorEntry: Record<string, unknown> = {};
    Object.defineProperty(catalogWithAccessorEntry, 'Text', {
      enumerable: true,
      get() {
        getterReads += 1;
        return { propsSchema: { type: 'object' } };
      },
    });
    expect(() => validateCatalog(catalogWithAccessorEntry as unknown as Catalog)).toThrow(
      /entry must be an own data property/,
    );

    const entryWithUnkeysAccessor = new Proxy(
      { propsSchema: { type: 'object' } },
      {
        ownKeys() {
          throw new Error('entry ownKeys trap');
        },
      },
    );
    expect(() => validateCatalog({ Text: entryWithUnkeysAccessor } as unknown as Catalog)).toThrow(
      /entry keys are not readable/,
    );

    const getterSchema: Record<string, unknown> = {};
    Object.defineProperty(getterSchema, 'propsSchema', {
      enumerable: true,
      get() {
        getterReads += 1;
        return { type: 'object' };
      },
    });
    expect(() => validateCatalog({ Text: getterSchema } as unknown as Catalog)).toThrow(
      /propsSchema must be an own data property/,
    );
    expect(getterReads).toBe(0);
  });

  it('fails closed on hostile manifests and props without invoking getters or leaking raw errors', () => {
    let schemaReads = 0;
    const getterSchema: Record<string, unknown> = {};
    Object.defineProperty(getterSchema, 'type', {
      enumerable: true,
      get() {
        schemaReads += 1;
        throw new Error('schema boom');
      },
    });
    expect(() => validateCatalog({ X: { propsSchema: getterSchema as never } })).toThrow(SchemaManifestError);
    expect(schemaShapeErrors(getterSchema as never).length).toBeGreaterThan(0);
    expect(schemaReads).toBe(0);

    const badProtoCatalog = new Proxy({}, { getPrototypeOf: () => { throw new Error('proto boom'); } });
    expect(() => validateCatalog(badProtoCatalog as Catalog)).toThrow(SchemaManifestError);
    const badKeysCatalog = new Proxy({}, { ownKeys: () => { throw new Error('keys boom'); } });
    expect(() => validateCatalog(badKeysCatalog as Catalog)).toThrow(SchemaManifestError);
    const badProtoEntry = new Proxy({}, { getPrototypeOf: () => { throw new Error('entry proto boom'); } });
    expect(() => validateCatalog({ X: badProtoEntry as never })).toThrow(SchemaManifestError);
    const badProtoSchema = new Proxy({}, { getPrototypeOf: () => { throw new Error('schema proto boom'); } });
    expect(() => validateCatalog({ X: { propsSchema: badProtoSchema as never } })).toThrow(SchemaManifestError);

    const revokedCatalog = Proxy.revocable({}, {});
    revokedCatalog.revoke();
    expect(() => validateCatalog(revokedCatalog.proxy as Catalog)).toThrow(SchemaManifestError);
    const revokedEntry = Proxy.revocable({}, {});
    revokedEntry.revoke();
    expect(() => validateCatalog({ X: revokedEntry.proxy as never })).toThrow(SchemaManifestError);
    const revokedSchema = Proxy.revocable({}, {});
    revokedSchema.revoke();
    expect(() => validateCatalog({ X: { propsSchema: revokedSchema.proxy as never } })).toThrow(
      SchemaManifestError,
    );
    const revokedEnum = Proxy.revocable([], {});
    revokedEnum.revoke();
    expect(() =>
      validateCatalog({ X: { propsSchema: { enum: revokedEnum.proxy as never } } }),
    ).toThrow(SchemaManifestError);
    const revokedRequired = Proxy.revocable([], {});
    revokedRequired.revoke();
    expect(() =>
      validateCatalog({ X: { propsSchema: { required: revokedRequired.proxy as never } } }),
    ).toThrow(SchemaManifestError);

    let enumReads = 0;
    const accessorEnum: unknown[] = [];
    Object.defineProperty(accessorEnum, '0', {
      enumerable: true,
      get() {
        enumReads += 1;
        throw new Error('enum entry getter boom');
      },
    });
    accessorEnum.length = 1;
    expect(() =>
      validateCatalog({ X: { propsSchema: { enum: accessorEnum as never } } }),
    ).toThrow(SchemaManifestError);
    const accessorRequired: unknown[] = [];
    Object.defineProperty(accessorRequired, '0', {
      enumerable: true,
      get() {
        enumReads += 1;
        throw new Error('required entry getter boom');
      },
    });
    accessorRequired.length = 1;
    expect(() =>
      validateCatalog({ X: { propsSchema: { required: accessorRequired as never } } }),
    ).toThrow(SchemaManifestError);
    expect(enumReads).toBe(0);

    let propReads = 0;
    const props: Record<string, unknown> = {};
    Object.defineProperty(props, 'label', {
      enumerable: true,
      get() {
        propReads += 1;
        throw new Error('prop boom');
      },
    });
    const issues = validateProps(
      { type: 'object', required: ['label'], properties: { label: { type: 'string' } } },
      props as JsonObject,
    );
    expect(propReads).toBe(0);
    expect(issues.some((issue) => issue.path === 'label')).toBe(true);
  });

  it('validateProps stays fail-safe on an unvalidated overly deep schema (no stack overflow)', () => {
    let schema: JsonSchemaSubset = { type: 'string' };
    for (let i = 0; i < MAX_SCHEMA_DEPTH * 20; i++) {
      schema = { type: 'object', properties: { v: schema } };
    }
    const issues = validateProps(schema, {});
    expect(issues).toEqual([]);
    let value: { v?: unknown } = {};
    const head: { v?: unknown } = value;
    for (let i = 0; i <= MAX_SCHEMA_DEPTH; i++) {
      const next: { v?: unknown } = {};
      value.v = next;
      value = next;
    }
    const nestedIssues = validateProps(schema, (head as unknown) as JsonObject);
    expect(nestedIssues.some((issue) => issue.message.includes('max depth'))).toBe(true);
  });
});

describe('validateProps (JSON Schema subset)', () => {
  it('flags missing required properties', () => {
    const schema: JsonSchemaSubset = { type: 'object', required: ['label'], properties: { label: { type: 'string' } } };
    expect(validateProps(schema, {})).toEqual([
      { path: 'label', keyword: 'required', message: 'missing required property "label"' },
    ]);
  });

  it('checks required keys against the same ownKeys view used to enumerate props', () => {
    let ownKeysCalls = 0;
    let descriptorCalls = 0;
    const props = new Proxy({} as Record<string, unknown>, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        descriptorCalls += 1;
        if (key === 'label') {
          return { value: 'ok', enumerable: true, writable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    const schema: JsonSchemaSubset = { type: 'object', required: ['label'], properties: { label: { type: 'string' } } };
    const issues = validateProps(schema, props as unknown as JsonObject);
    expect(ownKeysCalls).toBe(1);
    expect(descriptorCalls).toBe(0);
    expect(issues).toEqual([
      { path: 'label', keyword: 'required', message: 'missing required property "label"' },
    ]);
  });

  it('flags type mismatches', () => {
    const schema: JsonSchemaSubset = { type: 'object', properties: { count: { type: 'number' }, tags: { type: 'array' } } };
    const issues = validateProps(schema, { count: 'three', tags: [] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: 'count', keyword: 'type' });
  });

  it('matches const and enum via canonical equality (key-order insensitive)', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        mode: { const: 'fast' },
        style: { enum: [{ color: 'red', bold: true }, 'plain'] },
      },
    };
    expect(validateProps(schema, { mode: 'fast', style: { bold: true, color: 'red' } })).toEqual([]);
    expect(validateProps(schema, { mode: 'slow', style: { color: 'red', bold: false } })).toHaveLength(2);
  });

  it('enforces numeric bounds', () => {
    const schema: JsonSchemaSubset = { type: 'object', properties: { gap: { type: 'number', minimum: 0, maximum: 64 } } };
    expect(validateProps(schema, { gap: 0 })).toEqual([]);
    expect(validateProps(schema, { gap: 64 })).toEqual([]);
    expect(validateProps(schema, { gap: -1 })[0]).toMatchObject({ keyword: 'minimum' });
    expect(validateProps(schema, { gap: 65 })[0]).toMatchObject({ keyword: 'maximum' });
  });

  it('fails closed on non-finite numeric keywords instead of silently disabling the check', () => {
    // NaN/Infinity 进「未校验 catalog」时，`size > NaN` 恒 false——修复前直接放行（fail-open）。
    const nonFinite = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const bad of nonFinite) {
      const bounds = validateProps(
        { type: 'object', properties: { gap: { type: 'number', minimum: bad } } },
        { gap: -100 },
      );
      expect(bounds.length, String(bad)).toBeGreaterThan(0);
      expect(bounds[0]!.message).toContain('schema is not readable');

      const counts = validateProps(
        { type: 'object', properties: { tags: { type: 'array', maxItems: bad } } },
        { tags: [1, 2, 3] },
      );
      expect(counts.length, String(bad)).toBeGreaterThan(0);

      const lengths = validateProps(
        { type: 'object', properties: { label: { type: 'string', minLength: bad } } },
        { label: '' },
      );
      expect(lengths.length, String(bad)).toBeGreaterThan(0);
    }
    expect(validateProps({ type: 'object', properties: { gap: { type: 'number', minimum: 0 } } }, { gap: 1 })).toEqual([]);
  });

  it('rejects negative, fractional, and unsafe count keywords on unvalidated schemas', () => {
    const badCounts = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const bad of badCounts) {
      const cases: Array<[JsonSchemaSubset, JsonObject]> = [
        [{ type: 'object', properties: { label: { type: 'string', minLength: bad } } }, { label: '' }],
        [{ type: 'object', properties: { label: { type: 'string', maxLength: bad } } }, { label: 'a' }],
        [{ type: 'object', properties: { tags: { type: 'array', maxItems: bad } } }, { tags: [] }],
      ];
      for (const [schema, props] of cases) {
        const issues = validateProps(schema, props);
        expect(issues.length, `${String(bad)} ${JSON.stringify(schema)}`).toBeGreaterThan(0);
        expect(issues[0]!.message, String(bad)).toContain('schema is not readable');
      }
    }
  });

  it('enforces string length bounds by code points (surrogate pair counts once)', () => {
    const schema: JsonSchemaSubset = { type: 'object', properties: { label: { type: 'string', minLength: 2, maxLength: 4 } } };
    expect(validateProps(schema, { label: '😀😀' })).toEqual([]);
    expect(validateProps(schema, { label: '😀' })[0]).toMatchObject({ keyword: 'minLength' });
    expect(validateProps(schema, { label: '😀😀😀' })).toEqual([]);
    expect(validateProps(schema, { label: 'abcde' })[0]).toMatchObject({ keyword: 'maxLength' });
  });

  it('enforces maxItems on arrays', () => {
    const schema: JsonSchemaSubset = { type: 'object', properties: { tags: { type: 'array', maxItems: 2 } } };
    expect(validateProps(schema, { tags: ['a', 'b'] })).toEqual([]);
    expect(validateProps(schema, { tags: ['a', 'b', 'c'] })[0]).toMatchObject({ keyword: 'maxItems' });
  });

  it('rejects array props carrying extra own properties as non-JSON values', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        tags: { type: 'array', maxItems: 2 },
        style: { type: 'object', properties: { tags: { type: 'array' } } },
      },
    };
    const named: unknown[] = ['a'];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedIssues = validateProps(schema, { tags: named as never });
    expect(namedIssues).toEqual([
      expect.objectContaining({ path: 'tags', keyword: 'type', message: 'value is not a JSON value' }),
    ]);
    const nestedIssues = validateProps(schema, { style: { tags: named as never } } as never);
    expect(nestedIssues).toEqual([
      expect.objectContaining({ path: 'style', keyword: 'type', message: 'value is not a JSON value' }),
    ]);

    const symbolic: unknown[] = ['a'];
    (symbolic as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
    const symbolIssues = validateProps(schema, { tags: symbolic as never });
    expect(symbolIssues).toEqual([
      expect.objectContaining({ path: 'tags', keyword: 'type', message: 'value is not a JSON value' }),
    ]);
    expect(validateProps(schema, { tags: ['a'] })).toEqual([]);
  });

  it('reads array length for maxItems via own descriptor without proxy get traps', () => {
    let reads = 0;
    const proxied = new Proxy([1, 2], {
      get(target, prop, receiver) {
        if (prop === 'length') reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const lying = new Proxy([1, 2], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          reads += 1;
          return 100;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const schema: JsonSchemaSubset = { type: 'object', properties: { tags: { type: 'array', maxItems: 3 } } };
    expect(validateProps(schema, { tags: proxied as unknown as JsonValue })).toEqual([]);
    expect(validateProps(schema, { tags: lying as unknown as JsonValue })).toEqual([]);
    expect(reads).toBe(0);
  });

  it('rejects unknown properties only when additionalProperties is false', () => {
    const strict: JsonSchemaSubset = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false };
    const lax: JsonSchemaSubset = { type: 'object', properties: { a: { type: 'string' } } };
    expect(validateProps(strict, { b: 1 })[0]).toMatchObject({ keyword: 'additionalProperties' });
    expect(validateProps(lax, { b: 1 })).toEqual([]);
  });

  it('KAN-464：additionalProperties 允许的未知 props 仍然必须是 JSON 值', () => {
    const lax: JsonSchemaSubset = { type: 'object', properties: { a: { type: 'string' } } };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const hiddenAccessor: Record<string, unknown> = {};
    Object.defineProperty(hiddenAccessor, 'secret', {
      enumerable: false,
      configurable: true,
      get: () => 'must-not-be-invoked',
    });
    const symbolProps: Record<PropertyKey, unknown> = { a: 'ok' };
    symbolProps[Symbol('extra')] = true;

    for (const bad of [undefined, () => 1, 1n, new Date(0), cyclic]) {
      const issues = validateProps(lax, { a: 'ok', extra: bad } as unknown as JsonObject);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ path: 'extra', keyword: 'type', message: 'value is not a JSON value' });
    }
    const hiddenIssues = validateProps(lax, { a: 'ok', extra: hiddenAccessor } as unknown as JsonObject);
    expect(hiddenIssues).toEqual([
      { path: 'extra.secret', keyword: 'type', message: 'value is not an own data property' },
    ]);
    const symbolIssues = validateProps(lax, symbolProps as JsonObject);
    expect(symbolIssues).toEqual([
      { path: 'Symbol(extra)', keyword: 'type', message: 'value is not a JSON value' },
    ]);
    expect(validateProps(lax, { a: 'ok', extra: { nested: [1, 'x', null] } })).toEqual([]);
  });

  it('validates nested objects recursively', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        style: {
          type: 'object',
          required: ['color'],
          properties: { color: { type: 'string' } },
        },
      },
    };
    expect(validateProps(schema, { style: { color: 'red' } })).toEqual([]);
    expect(validateProps(schema, { style: { bold: true } })[0]).toMatchObject({ keyword: 'required' });
  });

  it('flags non-finite numbers as type violations (JSON has no NaN/Infinity)', () => {
    const schema: JsonSchemaSubset = { type: 'object', properties: { x: { type: 'number' } } };
    const issues = validateProps(schema, { x: Number.NaN });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ keyword: 'type' });
  });

  it('enforces nested required/additionalProperties even when properties is omitted', () => {
    const requiredOnly: JsonSchemaSubset = {
      type: 'object',
      properties: {
        meta: { type: 'object', required: ['id'] },
      },
    };
    expect(validateProps(requiredOnly, { meta: { id: 'x' } })).toEqual([]);
    expect(validateProps(requiredOnly, { meta: {} })).toEqual([
      { path: 'meta', keyword: 'required', message: 'missing required property "id"' },
    ]);

    const closedEmpty: JsonSchemaSubset = {
      type: 'object',
      properties: {
        meta: { type: 'object', additionalProperties: false },
      },
    };
    expect(validateProps(closedEmpty, { meta: {} })).toEqual([]);
    expect(validateProps(closedEmpty, { meta: { extra: 1 } })).toEqual([
      { path: 'meta.extra', keyword: 'additionalProperties', message: 'property "extra" is not allowed' },
    ]);
  });

  it('rejects unknown keys in nested objects when additionalProperties is false', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        style: {
          type: 'object',
          properties: { color: { type: 'string' } },
          additionalProperties: false,
        },
      },
    };
    expect(validateProps(schema, { style: { color: 'red', bold: true } })).toEqual([
      { path: 'style.bold', keyword: 'additionalProperties', message: 'property "bold" is not allowed' },
    ]);
  });

  it('rejects non-enumerable unknown props at top level and nested objects when additionalProperties is false', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        nested: {
          type: 'object',
          properties: { b: { type: 'string' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    };
    const hiddenTop: Record<string, unknown> = { a: 'ok', nested: { b: 'ok' } };
    Object.defineProperty(hiddenTop, 'hiddenTop', { value: 1, enumerable: false });
    expect(validateProps(schema, hiddenTop as unknown as JsonObject)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ keyword: 'additionalProperties', path: 'hiddenTop' }),
      ]),
    );
    const hiddenNested: Record<string, unknown> = { a: 'ok', nested: {} };
    Object.defineProperty(hiddenNested.nested as object, 'hiddenNested', {
      value: 1,
      enumerable: false,
    });
    expect(validateProps(schema, hiddenNested as unknown as JsonObject)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ keyword: 'additionalProperties', path: 'nested.hiddenNested' }),
      ]),
    );
  });

  it('rejects symbol own props at top level and nested objects when additionalProperties is false', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        nested: {
          type: 'object',
          properties: { b: { type: 'string' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    };
    const symbolicTop: Record<PropertyKey, unknown> = { a: 'ok', nested: { b: 'ok' } };
    symbolicTop[Symbol('extra')] = true;
    expect(validateProps(schema, symbolicTop as unknown as JsonObject)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: 'additionalProperties',
          path: 'Symbol(extra)',
          message: 'property "Symbol(extra)" is not allowed',
        }),
      ]),
    );
    const symbolicNested: Record<PropertyKey, unknown> = { a: 'ok', nested: {} };
    (symbolicNested['nested'] as Record<PropertyKey, unknown>)[Symbol('extra')] = true;
    expect(validateProps(schema, symbolicNested as unknown as JsonObject)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: 'type',
          path: 'nested',
          message: 'value is not a JSON value',
        }),
      ]),
    );
  });

  it('rejects non-enumerable accessor props on nested objects without invoking them', () => {
    let reads = 0;
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, 'danger', {
      enumerable: false,
      get() {
        reads += 1;
        return 'ok';
      },
    });
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        nested: { type: 'object', properties: { danger: { type: 'string' } } },
      },
    };
    const issues = validateProps(schema, { nested } as unknown as JsonObject);
    expect(reads).toBe(0);
    expect(issues).toEqual([
      expect.objectContaining({ path: 'nested.danger', keyword: 'type' }),
    ]);
  });

  it('snapshots a stateful nested props object once instead of validating then traversing a second view', () => {
    const small = { name: 'ok' };
    const bad = { name: () => 1 };
    let ownKeysCalls = 0;
    const stateful = new Proxy(small, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(ownKeysCalls <= 1 ? target : bad);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 1 ? target : bad, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    const schema: JsonSchemaSubset = {
      type: 'object',
      properties: {
        profile: {
          type: 'object',
          properties: { name: { type: 'string' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    };
    const issues = validateProps(schema, { profile: stateful } as unknown as JsonObject);
    expect(ownKeysCalls).toBe(1);
    expect(issues).toEqual([]);
  });

  it('fails closed on hostile schema descriptors without running getters', () => {
    let reads = 0;
    const propertiesGetter: Record<string, unknown> = { type: 'object' };
    Object.defineProperty(propertiesGetter, 'properties', {
      enumerable: true,
      get() {
        reads += 1;
        return { a: { type: 'string' } };
      },
    });
    const first = validateProps(propertiesGetter as unknown as JsonSchemaSubset, { a: 'x' });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ path: '', keyword: 'type' });
    expect(first[0]!.message).toContain('schema is not readable');

    const propertiesObject: Record<string, unknown> = {};
    Object.defineProperty(propertiesObject, 'a', {
      enumerable: true,
      get() {
        reads += 1;
        return { type: 'string' };
      },
    });
    const second = validateProps(
      { type: 'object', properties: propertiesObject } as unknown as JsonSchemaSubset,
      { a: 'x' },
    );
    expect(second).toHaveLength(1);
    expect(second[0]!.message).toContain('schema is not readable');

    const required: unknown[] = ['a'];
    Object.defineProperty(required, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return 'a';
      },
    });
    const third = validateProps(
      { type: 'object', required } as unknown as JsonSchemaSubset,
      {},
    );
    expect(third).toHaveLength(1);
    expect(third[0]!.message).toContain('schema is not readable');

    const enumValues: unknown[] = ['x'];
    Object.defineProperty(enumValues, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return 'x';
      },
    });
    const fourth = validateProps(
      { type: 'object', properties: { a: { enum: enumValues } } } as unknown as JsonSchemaSubset,
      { a: 'x' },
    );
    expect(fourth).toHaveLength(1);
    expect(fourth[0]!.message).toContain('schema is not readable');

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const fifth = validateProps(revoked as unknown as JsonSchemaSubset, { a: 'x' });
    expect(fifth).toHaveLength(1);
    expect(fifth[0]!.message).toContain('schema is not readable');
    expect(reads).toBe(0);
  });
  it('snapshots a stateful schema Proxy once so properties cannot hide after shape checks', () => {
    const source = { type: 'object', properties: { a: { type: 'string' } } };
    let propertyReads = 0;
    const schema = new Proxy(source, {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'properties') {
          propertyReads += 1;
          if (propertyReads > 1) return undefined;
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    const issues = validateProps(schema as unknown as JsonSchemaSubset, { a: 123 });
    expect(propertyReads).toBe(1);
    expect(issues).toEqual([{ path: 'a', keyword: 'type', message: 'expected string, got number' }]);
  });

  it('snapshots hostile schema keyword literals without running getters or scanning indices', () => {
    const unreadableLength = new Proxy(['x'], {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') throw new Error('length trap');
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
    });
    const lengthIssues = validateProps(
      { type: 'object', properties: { v: { const: unreadableLength } } } as unknown as JsonSchemaSubset,
      { v: 'x' },
    );
    expect(lengthIssues).toHaveLength(1);
    expect(lengthIssues[0]!.message).toContain('schema.const has an unreadable length descriptor');

    const unkeysArray = new Proxy(['x'], {
      ownKeys() {
        throw new Error('array ownKeys trap');
      },
    });
    const arrayKeysIssues = validateProps({ type: 'object', required: unkeysArray } as unknown as JsonSchemaSubset, {});
    expect(arrayKeysIssues).toHaveLength(1);
    expect(arrayKeysIssues[0]!.message).toContain('schema.required keys are not readable');

    const dateIssues = validateProps(
      { type: 'object', properties: { v: { const: new Date(0) } } } as unknown as JsonSchemaSubset,
      { v: 'x' },
    );
    expect(dateIssues).toHaveLength(1);
    expect(dateIssues[0]!.message).toContain('schema.const');

    const unkeysObject = new Proxy({}, {
      ownKeys() {
        throw new Error('literal ownKeys trap');
      },
    });
    const objectKeysIssues = validateProps(
      { type: 'object', properties: { v: { const: unkeysObject } } } as unknown as JsonSchemaSubset,
      { v: {} },
    );
    expect(objectKeysIssues).toHaveLength(1);
    expect(objectKeysIssues[0]!.message).toContain('schema.const keys are not readable');

    const throwingDescriptor = new Proxy({}, {
      ownKeys() {
        return ['a'];
      },
      getOwnPropertyDescriptor() {
        throw new Error('descriptor trap');
      },
    });
    const descriptorIssues = validateProps(
      { type: 'object', properties: { v: { const: throwingDescriptor } } } as unknown as JsonSchemaSubset,
      { v: {} },
    );
    expect(descriptorIssues).toHaveLength(1);
    expect(descriptorIssues[0]!.message).toContain('schema.const.a must be an own data property');

    const missingDescriptor = new Proxy({}, {
      ownKeys() {
        return ['ghost'];
      },
      getOwnPropertyDescriptor() {
        return undefined;
      },
    });
    expect(
      validateProps(
        { type: 'object', properties: { v: { const: missingDescriptor } } } as unknown as JsonSchemaSubset,
        { v: {} },
      ),
    ).toEqual([]);

    let getterCalls = 0;
    const accessorConst: Record<string, unknown> = {};
    Object.defineProperty(accessorConst, 'a', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 1;
      },
    });
    const accessorIssues = validateProps(
      { type: 'object', properties: { v: { const: accessorConst } } } as unknown as JsonSchemaSubset,
      { v: { a: 1 } },
    );
    expect(accessorIssues).toHaveLength(1);
    expect(accessorIssues[0]!.message).toContain('schema.const.a must be an own data property');
    expect(getterCalls).toBe(0);

    let deepLiteral: unknown = 1;
    for (let i = 0; i < 66; i += 1) deepLiteral = { a: deepLiteral };
    const deepIssues = validateProps(
      { type: 'object', properties: { v: { const: deepLiteral } } } as unknown as JsonSchemaSubset,
      { v: 1 },
    );
    expect(deepIssues).toHaveLength(1);
    expect(deepIssues[0]!.message).toContain('nesting exceeds limit');
  });

  it('snapshots hostile root and properties proxies once and rejects unreadable views', () => {
    const rootOwnKeys = new Proxy({ type: 'object' }, {
      ownKeys() {
        throw new Error('root ownKeys trap');
      },
    });
    const rootIssues = validateProps(rootOwnKeys as unknown as JsonSchemaSubset, {});
    expect(rootIssues).toHaveLength(1);
    expect(rootIssues[0]!.message).toContain('schema is not readable (schema keys are not readable)');

    const propsOwnKeys = new Proxy({}, {
      ownKeys() {
        throw new Error('properties ownKeys trap');
      },
      getOwnPropertyDescriptor() {
        return undefined;
      },
    });
    const propsIssues = validateProps(
      { type: 'object', properties: propsOwnKeys } as unknown as JsonSchemaSubset,
      {},
    );
    expect(propsIssues).toHaveLength(1);
    expect(propsIssues[0]!.message).toContain('schema.properties keys are not readable');

    const propsWithSymbol = new Proxy({}, {
      ownKeys() {
        return [Symbol('extra')];
      },
      getOwnPropertyDescriptor() {
        return undefined;
      },
    });
    const symbolIssues = validateProps(
      { type: 'object', properties: propsWithSymbol } as unknown as JsonSchemaSubset,
      {},
    );
    expect(symbolIssues).toHaveLength(1);
    expect(symbolIssues[0]!.message).toContain('schema.properties has unsupported key "Symbol(extra)"');

    const nonObjectProperties = validateProps(
      { type: 'object', properties: [] } as unknown as JsonSchemaSubset,
      {},
    );
    expect(nonObjectProperties).toHaveLength(1);
    expect(nonObjectProperties[0]!.message).toContain('schema.properties must be an object');

    const nullProperties = validateProps(
      { type: 'object', properties: null } as unknown as JsonSchemaSubset,
      { a: 1 },
    );
    expect(nullProperties).toHaveLength(1);
    expect(nullProperties[0]!.message).toContain('schema.properties must be an object');
    const nullRequired = validateProps(
      { type: 'object', required: null } as unknown as JsonSchemaSubset,
      {},
    );
    expect(nullRequired).toHaveLength(1);
    expect(nullRequired[0]!.message).toContain('schema.required must be an array');

    const rootDateSchema = validateProps(new Date() as unknown as JsonSchemaSubset, { a: 1 });
    expect(rootDateSchema).toHaveLength(1);
    expect(rootDateSchema[0]!.message).toContain('schema must be an object');
    const childDateSchema = validateProps(
      { type: 'object', properties: { a: new Date() } } as unknown as JsonSchemaSubset,
      { a: 1 },
    );
    expect(childDateSchema).toHaveLength(1);
    expect(childDateSchema[0]!.message).toContain('schema must be an object');
    const childMapSchema = validateProps(
      { type: 'object', properties: { a: new Map() } } as unknown as JsonSchemaSubset,
      { a: 1 },
    );
    expect(childMapSchema).toHaveLength(1);
    expect(childMapSchema[0]!.message).toContain('schema must be an object');

    let deepSchema: JsonSchemaSubset = { type: 'string' };
    for (let i = 0; i < 514; i += 1) deepSchema = { type: 'object', properties: { v: deepSchema } };
    const deepIssues = validateProps(deepSchema, {});
    expect(deepIssues).toHaveLength(1);
    expect(deepIssues[0]!.message).toContain('schema nesting exceeds snapshot limit');
  });
});

describe('checkSchema (IR walk)', () => {
  const catalog: Catalog = {
    Text: { propsSchema: { type: 'object', required: ['content'], properties: { content: { type: 'string' } } } },
  };

  it('flags schema violations per node with error/block', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: { default: [leaf('t1', 'Text', { content: 42 }), leaf('t2', 'Text', {})] },
    };
    const violations = checkSchema(ir, catalog);
    expect(violations).toHaveLength(2);
    expect(violations[0]).toMatchObject({
      ruleId: 'schema.type',
      severity: 'error',
      action: 'block',
      nodePath: '<root>/slots.default[0].props.content',
    });
    expect(violations[1]).toMatchObject({ ruleId: 'schema.required', nodePath: '<root>/slots.default[1].props.content' });
  });

  it('traverses non-enumerable slots and validates hidden children', () => {
    const slots: Record<string, IRNode[]> = {};
    Object.defineProperty(slots, 'hidden', {
      value: [leaf('h1', 'Text', { content: 42 })],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const ir: IRNode = { id: 'root', type: 'Row', props: {}, slots };
    const violations = checkSchema(ir, catalog);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'schema.type',
      severity: 'error',
      action: 'block',
      nodePath: '<root>/slots.hidden[0].props.content',
    });
  });

  it('skips components without a catalog entry (whitelist stage owns unknowns)', () => {
    expect(checkSchema(leaf('r', 'Row', { anything: 1 }), catalog)).toEqual([]);
  });

  it('never reaches the prototype chain on host-controlled node types (own-catalog lookup only)', () => {
    // 'toString'/'constructor' 等 prototype 键不得从 catalog 原型链取到值：
    // 修复前 entry !== undefined 命中 Object 原型成员 → validateProps(undefined, ...) 抛裸 TypeError
    for (const hostile of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
      expect(checkSchema(leaf('r', hostile, { anything: 1 }), catalog)).toEqual([]);
    }
  });

  it('detects slot cycles instead of looping forever and does not flag shared DAG nodes', () => {
    const a = leaf('a', 'Text', { content: 'ok' });
    a.slots = { default: [a] };
    const cyclic = checkSchema(a, catalog);
    expect(cyclic).toHaveLength(1);
    expect(cyclic[0]).toMatchObject({
      ruleId: 'limits.tree-cycle',
      severity: 'critical',
      action: 'block',
      nodePath: '<root>/slots.default[0]',
    });
    const shared = leaf('shared', 'Text', { content: 'ok' });
    const dag: IRNode = { id: 'root', type: 'Row', props: {}, slots: { default: [shared, shared] } };
    expect(checkSchema(dag, catalog)).toEqual([]);
  });

  it('rejects array and non-plain slots records instead of treating them as empty', () => {
    for (const slots of [[], new Date(), new Map()]) {
      const malformed = {
        id: 'r',
        type: 'Text',
        props: { content: 'ok' },
        slots,
      } as unknown as IRNode;
      const violations = checkSchema(malformed, catalog);
      expect(violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ruleId: 'limits.unreadable-node',
            severity: 'critical',
            action: 'block',
            nodePath: '<root>',
          }),
        ]),
      );
    }
  });
});

describe('gate pipeline with catalog (limits -> schema -> whitelist)', () => {
  const catalog: Catalog = {
    Text: { propsSchema: { type: 'object', required: ['content'], properties: { content: { type: 'string', maxLength: 8 } } } },
    Row: { propsSchema: { type: 'object', properties: { gap: { type: 'number' } }, additionalProperties: false } },
  };

  it('emits trace entries in fixed stage order and blocks', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: { surprise: true, gap: 'x' },
      slots: { default: [leaf('t1', 'Text', { content: 'abcdefghijk' }), leaf('bad', 'Spinner', {})] },
    };
    const result = gate(ir, { catalog });
    expect(result.verdict).toBe('block');
    const stages = result.trace.map((entry) => entry.ruleId.split('.')[0]);
    expect(stages).toEqual(['schema', 'schema', 'schema', 'whitelist']);
    expect(result.trace[0]).toMatchObject({ ruleId: 'schema.additionalProperties' });
    expect(result.trace[1]).toMatchObject({ ruleId: 'schema.type', nodePath: '<root>.props.gap' });
    expect(result.trace[2]).toMatchObject({ ruleId: 'schema.maxLength', nodePath: '<root>/slots.default[0].props.content' });
    expect(result.trace[3]).toMatchObject({ ruleId: 'whitelist.unknown-component', severity: 'critical' });
  });

  it('walks multiple slots and children in document order for schema trace', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: { gap: 8 },
      slots: {
        alpha: [
          leaf('a0', 'Text', { content: '123456789' }),
          leaf('a1', 'Text', {}),
        ],
        beta: [leaf('b0', 'Text', { content: '123456789' })],
      },
    };
    expect(checkSchema(ir, catalog).map((entry) => entry.nodePath)).toEqual([
      '<root>/slots.alpha[0].props.content',
      '<root>/slots.alpha[1].props.content',
      '<root>/slots.beta[0].props.content',
    ]);
  });

  it('encodes exotic slot names in schema trace paths instead of colliding with nested slots', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: {
        a: [
          {
            id: 'mid',
            type: 'Row',
            props: {},
            slots: { b: [leaf('nestedBad', 'Text', {})] },
          },
        ],
        'a[0]/slots.b': [leaf('exoticBad', 'Text', {})],
      },
    };
    expect(
      checkSchema(ir, catalog)
        .filter((entry) => entry.ruleId === 'schema.required')
        .map((entry) => entry.nodePath),
    ).toEqual([
      '<root>/slots.a[0]/slots.b[0].props.content',
      '<root>/slots.a%5B0%5D%2Fslots.b[0].props.content',
    ]);
  });

  it('blocks prototype-chain component types through the whitelist instead of crashing the schema stage', () => {
    // hostile spec: node.type 命中 Object 原型键——修复前 checkSchema 先于 checkWhitelist
    // 在 catalog[type] 原型链取值上崩溃，绕过 whitelist 的 critical+block 语义
    const result = gate(leaf('r', 'constructor', { anything: 1 }), { catalog });
    expect(result.verdict).toBe('block');
    expect(result.trace).toEqual([
      {
        ruleId: 'whitelist.unknown-component',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
        message: 'component type "constructor" is not in the catalog whitelist',
      },
    ]);
  });

  it('passes a clean tree against the catalog', () => {
    const ir: IRNode = {
      id: 'root',
      type: 'Row',
      props: { gap: 8 },
      slots: { default: [leaf('t1', 'Text', { content: 'hi' })] },
    };
    const result = gate(ir, { catalog });
    expect(result.trace).toEqual([]);
    expect(result.verdict).toBe('pass');
  });

  it('without a catalog behaves exactly as before (limits only)', () => {
    const ir: IRNode = leaf('x', 'Unknown', { a: 1 });
    const result = gate(ir);
    expect(result.trace).toEqual([]);
    expect(result.verdict).toBe('pass');
  });

  it('throws SchemaManifestError on a malformed catalog (fail-closed)', () => {
    const badCatalog: Catalog = { X: { propsSchema: { pattern: '^a' } as unknown as JsonSchemaSubset } };
    expect(() => gate(leaf('x', 'X', {}), { catalog: badCatalog })).toThrow(SchemaManifestError);
  });

  it('fails closed on hostile node and slot descriptors without running getters', () => {
    const catalog: Catalog = { Text: { propsSchema: { type: 'object' } } };
    let reads = 0;

    const propGetter: Record<string, unknown> = { id: 'r', type: 'Text', slots: {} };
    Object.defineProperty(propGetter, 'props', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    const propViolations = checkSchema(propGetter as unknown as IRNode, catalog);
    expect(propViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(true);

    const slotsGetter: Record<string, unknown> = { id: 'r2', type: 'Text', props: {} };
    Object.defineProperty(slotsGetter, 'slots', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    const slotsViolations = checkSchema(slotsGetter as unknown as IRNode, catalog);
    expect(slotsViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(true);

    const children: unknown[] = [];
    Object.defineProperty(children, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return leaf('child', 'Text', {});
      },
    });
    const childGetter: IRNode = {
      id: 'r3',
      type: 'Text',
      props: {},
      slots: { default: children as IRNode[] },
    };
    const childViolations = checkSchema(childGetter, catalog);
    expect(
      childViolations.some(
        (v) => v.ruleId === 'limits.unreadable-node' && v.nodePath === '<root>/slots.default[0]',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedViolations = checkSchema(revoked as unknown as IRNode, catalog);
    expect(revokedViolations.some((v) => v.ruleId === 'limits.unreadable-node' && v.action === 'block')).toBe(true);
    expect(reads).toBe(0);
  });

  it('rejects slot children arrays carrying extra own properties in checkSchema', () => {
    const catalog: Catalog = { Text: { propsSchema: { type: 'object' } } };
    const named = [leaf('child', 'Text', {})];
    Object.defineProperty(named, 'extra', { value: 'hidden', enumerable: false });
    const namedViolations = checkSchema(
      { id: 'r1', type: 'Text', props: {}, slots: { default: named } } as IRNode,
      catalog,
    );
    expect(
      namedViolations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.default' &&
          /extra properties/.test(v.message),
      ),
    ).toBe(true);

    const symbolic = [leaf('child', 'Text', {})] as unknown as Record<PropertyKey, unknown>;
    symbolic[Symbol('extra')] = true;
    const symbolViolations = checkSchema(
      { id: 'r2', type: 'Text', props: {}, slots: { default: symbolic as unknown as IRNode[] } } as IRNode,
      catalog,
    );
    expect(
      symbolViolations.some(
        (v) => v.ruleId === 'limits.unreadable-node' && /extra properties/.test(v.message),
      ),
    ).toBe(true);
    expect(
      checkSchema(
        { id: 'r3', type: 'Text', props: {}, slots: { default: [leaf('child', 'Text', {})] } } as IRNode,
        catalog,
      ),
    ).toEqual([]);
  });

  it('fails closed on slots carrying symbol own keys in checkSchema', () => {
    const catalog: Catalog = { Text: { propsSchema: { type: 'object' } } };
    const slots: Record<PropertyKey, IRNode[]> = { default: [leaf('child', 'Text', {})] };
    slots[Symbol('extra')] = [leaf('hidden', 'Text', {})];
    const violations = checkSchema(
      { id: 'r', type: 'Text', props: {}, slots: slots as unknown as Record<string, IRNode[]> } as IRNode,
      catalog,
    );
    expect(
      violations.some(
        (v) =>
          v.ruleId === 'limits.unreadable-node' &&
          v.action === 'block' &&
          v.nodePath === '<root>/slots.Symbol(extra)' &&
          /symbol/.test(v.message),
      ),
    ).toBe(true);
  });

  it('fails closed on hostile catalog lookup descriptors without running getters', () => {
    let reads = 0;
    const hostileCatalog: Record<string, unknown> = {};
    Object.defineProperty(hostileCatalog, 'Text', {
      enumerable: true,
      get() {
        reads += 1;
        return { propsSchema: { type: 'object' } };
      },
    });
    const lookupViolations = checkSchema(leaf('r1', 'Text', {}), hostileCatalog as unknown as Catalog);
    expect(
      lookupViolations.some(
        (v) => v.ruleId === 'schema.unreadable-catalog' && v.severity === 'critical' && v.action === 'block',
      ),
    ).toBe(true);

    const entryWithGetter: Record<string, unknown> = {};
    Object.defineProperty(entryWithGetter, 'propsSchema', {
      enumerable: true,
      get() {
        reads += 1;
        return { type: 'object' };
      },
    });
    const schemaViolations = checkSchema(leaf('r2', 'Text', {}), { Text: entryWithGetter } as unknown as Catalog);
    expect(
      schemaViolations.some(
        (v) => v.ruleId === 'schema.unreadable-catalog' && v.severity === 'critical' && v.action === 'block',
      ),
    ).toBe(true);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedViolations = checkSchema(leaf('r3', 'Text', {}), revoked as unknown as Catalog);
    expect(
      revokedViolations.some(
        (v) => v.ruleId === 'schema.unreadable-catalog' && v.severity === 'critical' && v.action === 'block',
      ),
    ).toBe(true);
    expect(reads).toBe(0);
  });

  it('fails closed when a catalog proxy lists an entry whose descriptor disappears', () => {
    const entry = {
      propsSchema: { type: 'object', properties: { content: { type: 'string' } } },
    };
    const hiddenCatalog = new Proxy(
      { Text: entry },
      {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === 'Text' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      },
    );
    const violations = checkSchema(leaf('r4', 'Text', { content: 42 }), hiddenCatalog as unknown as Catalog);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'schema.unreadable-catalog',
          severity: 'critical',
          action: 'block',
          nodePath: '<root>',
        }),
      ]),
    );
    expect((hiddenCatalog as unknown as Record<string, unknown>).Text).toBe(entry);
    // An entry never listed in ownKeys is still an unknown component owned by
    // the whitelist stage, not an unreadable catalog.
    expect(checkSchema(leaf('r5', 'Row', { content: 42 }), { Text: entry } as unknown as Catalog)).toEqual([]);
  });
});

describe('deep-test properties (fast-check, >=100 runs)', () => {
  const arbitraryJsonValue: fc.Arbitrary<JsonValue> = fc.jsonValue() as fc.Arbitrary<JsonValue>;

  it('validateProps never throws on hostile prop values and is deterministic', () => {
    const schema: JsonSchemaSubset = {
      type: 'object',
      required: ['a'],
      properties: {
        a: { type: 'string', minLength: 1, maxLength: 5 },
        b: { type: 'number', minimum: 0, maximum: 10 },
        c: { type: 'object', required: ['d'], properties: { d: { type: 'array', maxItems: 3 } }, additionalProperties: false },
        e: { const: 'fixed' },
        f: { enum: ['x', 'y', 'z'] },
      },
      additionalProperties: false,
    };
    const arbitraryProps = fc
      .dictionary(fc.string({ minLength: 0, maxLength: 12 }), arbitraryJsonValue)
      .map((dict) => dict as JsonObject);

    fc.assert(
      fc.property(arbitraryProps, (props) => {
        const first = validateProps(schema, props);
        const second = validateProps(schema, props);
        expect(second).toEqual(first);
        for (const issue of first) {
          expect(typeof issue.path).toBe('string');
          expect(typeof issue.keyword).toBe('string');
          expect(typeof issue.message).toBe('string');
        }
      }),
      { numRuns: 200 },
    );
  });

  it('validateProps: non-finite numbers in valid schemas never throw (NaN/Infinity hostile probe)', () => {
    const schema: JsonSchemaSubset = { type: 'object', properties: { x: { type: 'number', minimum: 0 } } };
    for (const hostile of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const issues = validateProps(schema, { x: hostile });
      expect(issues).toHaveLength(1);
      expect(issues[0]!.keyword).toBe('type');
    }
  });

  it('validateProps and checkSchema fail closed on unknown schema keywords that bypassed validateCatalog', () => {
    const schema = {
      type: 'object',
      properties: { a: { typ: 'string' } },
    } as unknown as JsonSchemaSubset;
    const issues = validateProps(schema, { a: 1 });
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.message).toContain('unsupported keyword "typ"');
    const ir: IRNode = { id: 'root', type: 'Widget', props: { a: 1 }, slots: {} };
    const violations = checkSchema(ir, { Widget: { propsSchema: schema } });
    expect(violations.some((v) => v.ruleId === 'schema.type' && v.action === 'block')).toBe(true);
    expect(violations[0]!.message).toContain('unsupported keyword "typ"');
  });

  it('reports a keyword-level schema error for non-finite const/enum on schemas that bypassed validateCatalog', () => {
    // validateCatalog rejects these, but validateProps is a public entry point:
    // cloning NaN/Infinity reached canonicalize and surfaced as an opaque
    // "schema is not readable (canonicalization failed ...)" issue.
    const constSchema = {
      type: 'object',
      properties: { x: { const: Number.NaN } },
    } as unknown as JsonSchemaSubset;
    const constIssues = validateProps(constSchema, { x: 1 });
    expect(constIssues.length).toBeGreaterThan(0);
    expect(constIssues[0]!.message).toContain('schema.const');
    expect(constIssues[0]!.message).not.toContain('canonicalization');

    const enumSchema = {
      type: 'object',
      properties: { x: { enum: [Number.POSITIVE_INFINITY] } },
    } as unknown as JsonSchemaSubset;
    const enumIssues = validateProps(enumSchema, { x: 1 });
    expect(enumIssues.length).toBeGreaterThan(0);
    expect(enumIssues[0]!.message).toContain('schema.enum[0]');
  });

  it('caches each component catalog entry and frozen schema once in checkSchema', () => {
    const strictEntry = {
      propsSchema: {
        type: 'object',
        required: ['content'],
        properties: { content: { type: 'string' } },
        additionalProperties: false,
      },
    };
    const looseEntry = { propsSchema: { type: 'object' } };
    let textReads = 0;
    const catalog = new Proxy(
      { Text: strictEntry },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'Text') {
            textReads += 1;
            return {
              value: textReads <= 1 ? strictEntry : looseEntry,
              writable: true,
              enumerable: true,
              configurable: true,
            };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      },
    );
    const child = (id: string, content: string | number): IRNode => ({ id, type: 'Text', props: { content }, slots: {} });
    const root = {
      id: 'root',
      type: 'Row',
      props: {},
      slots: { default: [child('a', 'ok'), child('b', 123)] },
    };
    const violations = checkSchema(root as unknown as IRNode, catalog as unknown as Catalog);
    expect(textReads).toBe(1);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'schema.type',
      nodePath: '<root>/slots.default[1].props.content',
    });
  });

  it('rejects huge sparse slot child arrays with one violation in checkSchema', () => {
    const ir = {
      id: 'root',
      type: 'Text',
      props: {},
      slots: { default: new Array(100_000) },
    } as unknown as IRNode;
    const catalog: Catalog = { Text: { propsSchema: { type: 'object' } } };
    const started = performance.now();
    const violations = checkSchema(ir, catalog);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      severity: 'critical',
      action: 'block',
      nodePath: '<root>/slots.default',
    });
    expect(violations[0]!.message).toContain('sparse');
  });
});

describe('checkSchema non-plain node guard', () => {
  it('rejects array-shaped root nodes', () => {
    const arrayNode = Object.assign([], { id: 'root', type: 'Text', props: {}, slots: {} });
    const violations = checkSchema(arrayNode as unknown as IRNode, { Text: { propsSchema: { type: 'object' } } });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'limits.unreadable-node',
      action: 'block',
      nodePath: '<root>',
    });
    expect(violations[0]!.message).toContain('plain object');
  });
});

describe('schema sparse array snapshot guard', () => {
  function fakeArray(length: number, value: string): { fake: unknown[]; calls: () => number } {
    let descriptorCalls = 0;
    const target = new Array(length);
    const fake = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return { value, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    return { fake, calls: () => descriptorCalls };
  }

  it('rejects sparse enum/required/const arrays without scanning indices', () => {
    const enumProbe = fakeArray(20_000, 'v');
    const enumErrors = schemaShapeErrors({ type: 'string', enum: enumProbe.fake } as unknown as JsonSchemaSubset);
    expect(enumErrors).toEqual([expect.stringMatching(/enum: entries must be JSON values/)]);
    expect(enumProbe.calls()).toBe(0);

    const requiredProbe = fakeArray(20_000, 'x');
    const requiredIssues = validateProps({ type: 'object', required: requiredProbe.fake } as unknown as JsonSchemaSubset, {});
    expect(requiredIssues).toHaveLength(1);
    expect(requiredIssues[0]!.message).toMatch(/schema\.required must not be sparse/);
    expect(requiredProbe.calls()).toBe(0);

    const constProbe = fakeArray(20_000, 'v');
    const constIssues = validateProps(
      { type: 'object', properties: { v: { type: 'string', const: constProbe.fake } } } as unknown as JsonSchemaSubset,
      { v: 'v' },
    );
    expect(constIssues).toHaveLength(1);
    expect(constIssues[0]!.message).toMatch(/schema\.const must not be sparse/);
    expect(constProbe.calls()).toBe(0);

    const eqEnumProbe = fakeArray(20_000, 'v');
    const eqEnumIssues = validateProps(
      { type: 'object', properties: { v: { type: 'string', enum: eqEnumProbe.fake } } } as unknown as JsonSchemaSubset,
      { v: 'other' },
    );
    expect(eqEnumIssues).toHaveLength(1);
    expect(eqEnumIssues[0]!.message).toMatch(/schema\.enum must not be sparse/);
    expect(eqEnumProbe.calls()).toBe(0);
  });

  it('scans array keys once so a stateful ownKeys proxy is not misclassified as sparse', () => {
    let ownKeysCalls = 0;
    const required = new Proxy(['name'], {
      ownKeys(target) {
        ownKeysCalls += 1;
        if (ownKeysCalls > 1) throw new Error('stateful ownKeys trap');
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(schemaShapeErrors({ type: 'object', required } as unknown as JsonSchemaSubset)).toEqual([]);
    expect(ownKeysCalls).toBe(1);
    ownKeysCalls = 0;
    const issues = validateProps({ type: 'object', required } as unknown as JsonSchemaSubset, { name: 'x' });
    expect(issues).toEqual([]);
    expect(ownKeysCalls).toBe(1);
  });
});

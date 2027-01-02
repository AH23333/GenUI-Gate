import { canonicalize, isJsonValue, type IRNode, type JsonObject, type JsonValue } from '@genui/ir';
import { cloneJsonValueSnapshot } from './json-clone';
import { slotNodePath } from './slot-path';
import type { TraceEntry } from './types';

export type SchemaType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export interface JsonSchemaSubset {
  type?: SchemaType;
  const?: JsonValue;
  enum?: JsonValue[];
  required?: string[];
  properties?: Record<string, JsonSchemaSubset>;
  additionalProperties?: false;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
}

export interface CatalogEntry {
  propsSchema: JsonSchemaSubset;
}

export type Catalog = Record<string, CatalogEntry>;

export const MAX_SCHEMA_DEPTH = 8;

export class SchemaManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaManifestError';
  }
}

export interface SchemaIssue {
  path: string;
  keyword: string;
  message: string;
}

const ALLOWED_KEYWORDS = new Set([
  'type',
  'const',
  'enum',
  'required',
  'properties',
  'additionalProperties',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'maxItems',
]);

const SCHEMA_TYPES = new Set<SchemaType>(['object', 'array', 'string', 'number', 'boolean', 'null']);

const KEYWORD_SUBSET_HINT =
  'subset: type/const/enum/required/properties/additionalProperties/minimum/maximum/minLength/maxLength/maxItems';

function assertKnownSchemaKeywords(schema: unknown, depth = 0): void {
  if (depth > MAX_SCHEMA_DEPTH || !isPlainObject(schema)) return;
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(schema);
  } catch {
    return;
  }
  for (const key of keys) {
    if (typeof key !== 'string') {
      throw new Error(`schema has unsupported keyword "${String(key)}" (${KEYWORD_SUBSET_HINT})`);
    }
    if (!ALLOWED_KEYWORDS.has(key)) {
      // validateCatalog rejects unknown keywords, but validateProps/checkSchema
      // are public entry points: a misspelled keyword ("typ", "requird") must
      // not silently disable validation for callers that bypassed catalog compile.
      throw new Error(`schema has unsupported keyword "${key}" (${KEYWORD_SUBSET_HINT})`);
    }
  }
  const propertiesRead = readOwnDataField(schema, 'properties');
  if (propertiesRead.kind !== 'data' || !isPlainObject(propertiesRead.value)) return;
  let propertyKeys: (string | symbol)[];
  try {
    propertyKeys = Reflect.ownKeys(propertiesRead.value);
  } catch {
    return;
  }
  for (const key of propertyKeys) {
    if (typeof key !== 'string') {
      throw new Error(`schema.properties has unsupported key "${String(key)}"`);
    }
    const child = readOwnDataField(propertiesRead.value, key);
    if (child.kind === 'data') assertKnownSchemaKeywords(child.value, depth + 1);
  }
}

function isArrayValue(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || isArrayValue(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    // Manifests are plain JSON data: Object.keys only sees own keys, so a custom
    // prototype could hide keywords/propsSchema from the closed keyword check.
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

type OwnDataRead =
  | { kind: 'data'; value: unknown }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

function readOwnDataField(target: object, key: string): OwnDataRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined) return { kind: 'missing' };
    if (!('value' in descriptor)) return { kind: 'unreadable' };
    return { kind: 'data', value: descriptor.value };
  } catch {
    return { kind: 'unreadable' };
  }
}

interface ArrayIndexScan {
  hasExtra: boolean;
  isDense: boolean;
}

function scanArrayIndexes(value: object, length: number): ArrayIndexScan | null {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  let count = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        count += 1;
        continue;
      }
    }
    return { hasExtra: true, isDense: false };
  }
  return { hasExtra: false, isDense: count === length };
}

function snapshotDataArray(value: unknown): unknown[] | null {
  if (!isArrayValue(value)) return null;
  const lengthRead = readOwnDataField(value as object, 'length');
  if (
    lengthRead.kind !== 'data' ||
    typeof lengthRead.value !== 'number' ||
    !Number.isSafeInteger(lengthRead.value) ||
    lengthRead.value < 0
  ) {
    return null;
  }
  const scan = scanArrayIndexes(value as object, lengthRead.value);
  if (scan === null || scan.hasExtra) return null;
  if (!scan.isDense) return [undefined];
  const items: unknown[] = [];
  for (let index = 0; index < lengthRead.value; index++) {
    const read = readOwnDataField(value as object, String(index));
    items.push(read.kind === 'data' ? read.value : undefined);
  }
  return items;
}

function checkEnumKeyword(value: unknown, path: string, errors: string[]): void {
  if (value === undefined) return;
  const items = snapshotDataArray(value);
  if (items === null || items.length === 0) {
    errors.push(`${path}.enum: must be a non-empty array`);
  } else if (!items.every((candidate) => isJsonValue(candidate))) {
    errors.push(`${path}.enum: entries must be JSON values`);
  }
}

function checkConstKeyword(value: unknown, path: string, errors: string[]): void {
  if (value === undefined) return;
  if (!isJsonValue(value)) {
    errors.push(`${path}.const: must be a JSON value`);
  }
}

function checkRequiredKeyword(value: unknown, path: string, errors: string[]): void {
  if (value === undefined) return;
  const items = snapshotDataArray(value);
  if (items === null || items.length === 0) {
    errors.push(`${path}.required: must be a non-empty array`);
  } else if (!items.every((key) => typeof key === 'string' && key.length > 0)) {
    errors.push(`${path}.required: entries must be non-empty strings`);
  }
}

function checkFiniteNumberKeyword(value: unknown, keyword: string, path: string, errors: string[]): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
    errors.push(`${path}.${keyword}: must be a finite number`);
  }
}

function checkCountKeyword(value: unknown, keyword: string, path: string, errors: string[]): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    errors.push(`${path}.${keyword}: must be a non-negative safe integer`);
  }
}

function checkSchemaKeywords(schema: JsonSchemaSubset, path: string, errors: string[]): void {
  const type = (schema as Record<string, unknown>)['type'];
  if (type !== undefined && (typeof type !== 'string' || !SCHEMA_TYPES.has(type as SchemaType))) {
    errors.push(`${path}.type: must be one of object|array|string|number|boolean|null`);
  }
  checkEnumKeyword(schema.enum, path, errors);
  checkConstKeyword(schema.const, path, errors);
  checkRequiredKeyword(schema.required, path, errors);
  checkFiniteNumberKeyword(schema.minimum, 'minimum', path, errors);
  checkFiniteNumberKeyword(schema.maximum, 'maximum', path, errors);
  checkCountKeyword(schema.minLength, 'minLength', path, errors);
  checkCountKeyword(schema.maxLength, 'maxLength', path, errors);
  checkCountKeyword(schema.maxItems, 'maxItems', path, errors);
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    errors.push(`${path}.additionalProperties: only "false" is supported`);
  }
}

function checkSchemaShape(schema: JsonSchemaSubset, path: string, depth: number, errors: string[]): void {
  if (!isPlainObject(schema)) {
    errors.push(`${path}: schema must be an object`);
    return;
  }
  let schemaKeys: (string | symbol)[];
  try {
    schemaKeys = Reflect.ownKeys(schema);
  } catch {
    errors.push(`${path}: schema keys are not readable`);
    return;
  }
  const data: Record<string, unknown> = {};
  for (const key of schemaKeys) {
    if (typeof key !== 'string') {
      errors.push(`${path}: unsupported keyword "${String(key)}" (${KEYWORD_SUBSET_HINT})`);
      continue;
    }
    if (!ALLOWED_KEYWORDS.has(key)) {
      errors.push(`${path}: unsupported keyword "${key}" (subset: type/const/enum/required/properties/additionalProperties/minimum/maximum/minLength/maxLength/maxItems)`);
      continue;
    }
    const read = readOwnDataField(schema, key);
    if (read.kind !== 'data') {
      errors.push(`${path}.${key}: schema keyword must be an own data property`);
      continue;
    }
    if (read.value === undefined) {
      errors.push(`${path}.${key}: schema keyword must be a JSON value`);
      continue;
    }
    data[key] = read.value;
  }
  checkSchemaKeywords(data as unknown as JsonSchemaSubset, path, errors);
  if (depth > MAX_SCHEMA_DEPTH) {
    errors.push(`${path}: schema nesting exceeds max depth ${MAX_SCHEMA_DEPTH}`);
    return;
  }
  if (data.properties !== undefined) {
    if (!isPlainObject(data.properties)) {
      errors.push(`${path}.properties: must be an object`);
    } else {
      let propertyKeys: (string | symbol)[];
      try {
        propertyKeys = Reflect.ownKeys(data.properties);
      } catch {
        errors.push(`${path}.properties: keys are not readable`);
        propertyKeys = [];
      }
      for (const key of propertyKeys) {
        if (typeof key !== 'string') {
          errors.push(`${path}.properties: unsupported key "${String(key)}"`);
          continue;
        }
        const child = readOwnDataField(data.properties, key);
        if (child.kind !== 'data' || child.value === undefined) {
          errors.push(`${path}.properties.${key}: schema must be an own data property with a JSON value`);
          continue;
        }
        checkSchemaShape(child.value as JsonSchemaSubset, `${path}.properties.${key}`, depth + 1, errors);
      }
    }
  }
}

export function schemaShapeErrors(schema: JsonSchemaSubset): string[] {
  const errors: string[] = [];
  try {
    checkSchemaShape(schema, '<propsSchema>', 1, errors);
  } catch (error) {
    errors.push(`<propsSchema>: schema is not readable (${error instanceof Error ? error.message : String(error)})`);
  }
  return errors;
}

export function snapshotCatalog(catalog: Catalog): Catalog {
  const errors: string[] = [];
  if (!isPlainObject(catalog)) {
    throw new SchemaManifestError('invalid catalog manifest: catalog must be a plain object');
  }
  let componentIds: (string | symbol)[];
  try {
    componentIds = Reflect.ownKeys(catalog);
  } catch {
    throw new SchemaManifestError('invalid catalog manifest: catalog keys are not readable');
  }
  const snapshot: Record<string, { propsSchema: JsonSchemaSubset }> = {};
  for (const componentId of componentIds) {
    if (typeof componentId !== 'string') {
      errors.push(`catalog has unknown key "${String(componentId)}"`);
      continue;
    }
    if (componentId.trim() === '') {
      errors.push('catalog component id must be a non-empty string');
      continue;
    }
    const entryRead = readOwnDataField(catalog, componentId);
    if (entryRead.kind !== 'data') {
      errors.push(`component "${componentId}": entry must be an own data property`);
      continue;
    }
    const entry = entryRead.value;
    if (!isPlainObject(entry)) {
      errors.push(`component "${componentId}": entry must be an object`);
      continue;
    }
    let entryKeys: (string | symbol)[];
    try {
      entryKeys = Reflect.ownKeys(entry);
    } catch {
      errors.push(`component "${componentId}": entry keys are not readable`);
      continue;
    }
    for (const key of entryKeys) {
      if (typeof key !== 'string') {
        errors.push(`component "${componentId}": unknown key "${String(key)}" (known: propsSchema)`);
        continue;
      }
      if (key !== 'propsSchema') {
        errors.push(`component "${componentId}": unknown key "${key}" (known: propsSchema)`);
      }
    }
    const schemaRead = readOwnDataField(entry, 'propsSchema');
    if (schemaRead.kind === 'missing') {
      errors.push(`component "${componentId}": missing propsSchema`);
      continue;
    }
    if (schemaRead.kind === 'unreadable') {
      errors.push(`component "${componentId}": propsSchema must be an own data property`);
      continue;
    }
    let frozenSchema: JsonSchemaSubset;
    try {
      frozenSchema = snapshotSchemaNode(schemaRead.value, 'schema') as JsonSchemaSubset;
    } catch (error) {
      const fallbackErrors: string[] = [];
      checkSchemaShape(schemaRead.value as JsonSchemaSubset, `${componentId}.propsSchema`, 1, fallbackErrors);
      errors.push(...fallbackErrors);
      errors.push(
        `component "${componentId}": propsSchema is not readable (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }
    checkSchemaShape(frozenSchema, `${componentId}.propsSchema`, 1, errors);
    Object.defineProperty(snapshot, componentId, {
      value: { propsSchema: frozenSchema },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (errors.length > 0) {
    throw new SchemaManifestError(`invalid catalog manifest: ${errors.join('; ')}`);
  }
  return snapshot as Catalog;
}

export function validateCatalog(catalog: Catalog): void {
  snapshotCatalog(catalog);
}

function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function jsonTypeOf(value: JsonValue): SchemaType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const kind = typeof value;
  if (kind === 'object') return 'object';
  return kind as SchemaType;
}

function canonicalEqual(a: JsonValue, b: JsonValue): boolean {
  return canonicalize(a) === canonicalize(b);
}

function readSchemaKeyword(schema: unknown, key: string): { present: boolean; value: unknown } {
  if (!isPlainObject(schema)) {
    throw new Error('schema must be an object');
  }
  const read = readOwnDataField(schema, key);
  if (read.kind === 'unreadable') {
    throw new Error(`schema.${key} must be an own data property`);
  }
  return read.kind === 'data' ? { present: true, value: read.value } : { present: false, value: undefined };
}

function cloneSchemaJsonValue(value: unknown, label: string, depth = 0): JsonValue {
  if (depth > 64) throw new Error(`${label} nesting exceeds limit`);
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value as JsonValue;
  }
  if (typeof value === 'number') {
    // NaN/Infinity are not JSON: cloning them would defer the failure to
    // canonicalize() and surface as an opaque "schema is not readable" issue.
    if (!Number.isFinite(value)) throw new Error(`${label} must be a JSON value`);
    return value;
  }
  if (isArrayValue(value)) {
    const lengthRead = readOwnDataField(value as object, 'length');
    if (
      lengthRead.kind !== 'data' ||
      typeof lengthRead.value !== 'number' ||
      !Number.isSafeInteger(lengthRead.value) ||
      lengthRead.value < 0
    ) {
      throw new Error(`${label} has an unreadable length descriptor`);
    }
    const scan = scanArrayIndexes(value as object, lengthRead.value);
    if (scan === null || scan.hasExtra) {
      throw new Error(`${label} must not carry extra properties`);
    }
    if (!scan.isDense) {
      throw new Error(`${label} must not be sparse`);
    }
    const items: JsonValue[] = [];
    for (let i = 0; i < lengthRead.value; i++) {
      const read = readOwnDataField(value as object, String(i));
      if (read.kind !== 'data') {
        throw new Error(`${label}[${i}] must be an own data property`);
      }
      items.push(cloneSchemaJsonValue(read.value, `${label}[${i}]`, depth + 1));
    }
    return items;
  }
  if (typeof value === 'object') {
    if (!isPlainObject(value)) throw new Error(`${label} must be a JSON value`);
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(value);
    } catch {
      throw new Error(`${label} keys are not readable`);
    }
    if (ownKeys.some((key) => typeof key !== 'string')) {
      throw new Error(`${label} must be a JSON value`);
    }
    const out: Record<string, JsonValue> = {};
    for (const key of ownKeys as string[]) {
      const read = readOwnDataField(value, key);
      if (read.kind === 'missing') continue;
      if (read.kind !== 'data') {
        throw new Error(`${label}.${key} must be an own data property`);
      }
      Object.defineProperty(out, key, {
        value: cloneSchemaJsonValue(read.value, `${label}.${key}`, depth + 1),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  throw new Error(`${label} must be a JSON value`);
}

function schemaKeywordLabel(label: string): string {
  return label.replace(/\.(const|enum|required)(?=$|\[|\.)/, 'schema.$1');
}

function copySchemaLiteral(value: unknown, label: string, depth = 0): unknown {
  if (depth > 64) throw new Error(`${label} nesting exceeds limit`);
  if (typeof value !== 'object' || value === null) return value;
  if (isArrayValue(value)) {
    const lengthRead = readOwnDataField(value as object, 'length');
    if (
      lengthRead.kind !== 'data' ||
      typeof lengthRead.value !== 'number' ||
      !Number.isSafeInteger(lengthRead.value) ||
      lengthRead.value < 0
    ) {
      throw new Error(`${label} has an unreadable length descriptor`);
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value as object);
    } catch {
      throw new Error(`${label} keys are not readable`);
    }
    let count = 0;
    for (const key of keys) {
      if (key === 'length') continue;
      if (typeof key === 'string') {
        const index = Number(key);
        if (Number.isSafeInteger(index) && index >= 0 && index < lengthRead.value && String(index) === key) {
          count += 1;
          continue;
        }
      }
      throw new Error(`${label} must not carry extra properties`);
    }
    if (count !== lengthRead.value) throw new Error(`${label} must not be sparse`);
    const items: unknown[] = [];
    for (let i = 0; i < lengthRead.value; i += 1) {
      const read = readOwnDataField(value as object, String(i));
      if (read.kind !== 'data') throw new Error(`${label}[${i}] must be an own data property`);
      items.push(copySchemaLiteral(read.value, `${label}[${i}]`, depth + 1));
    }
    return items;
  }
  if (!isPlainObject(value)) return value;
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    throw new Error(`${label} keys are not readable`);
  }
  if (ownKeys.some((key) => typeof key !== 'string')) throw new Error(`${label} must be a JSON value`);
  const out: Record<string, unknown> = {};
  for (const key of ownKeys as string[]) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value as object, key);
    } catch {
      throw new Error(`${label}.${key} must be an own data property`);
    }
    if (descriptor === undefined) continue;
    if (!('value' in descriptor)) {
      throw new Error(`${label}.${key} must be an own data property`);
    }
    Object.defineProperty(out, key, {
      value: copySchemaLiteral(descriptor.value, `${label}.${key}`, depth + 1),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

function snapshotSchemaNode(value: unknown, label: string, depth = 0): unknown {
  if (depth > 512) throw new Error('schema nesting exceeds snapshot limit');
  if (typeof value !== 'object' || value === null || !isPlainObject(value)) return value;
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    throw new Error('schema keys are not readable');
  }
  for (const key of ownKeys) {
    if (typeof key !== 'string') {
      throw new Error(`schema has unsupported keyword "${String(key)}" (${KEYWORD_SUBSET_HINT})`);
    }
    if (!ALLOWED_KEYWORDS.has(key)) {
      throw new Error(`schema has unsupported keyword "${key}" (${KEYWORD_SUBSET_HINT})`);
    }
  }
  const out: Record<string, unknown> = {};
  for (const key of ownKeys as string[]) {
    const read = readOwnDataField(value as object, key);
    if (read.kind !== 'data') throw new Error(`schema.${key} must be an own data property`);
    if (read.value === undefined) throw new Error(`schema.${key} must be a JSON value`);
    let copied: unknown;
    if (key === 'properties' && isPlainObject(read.value)) {
      let propKeys: (string | symbol)[];
      try {
        propKeys = Reflect.ownKeys(read.value as object);
      } catch {
        throw new Error('schema.properties keys are not readable');
      }
      for (const propKey of propKeys) {
        if (typeof propKey !== 'string') {
          throw new Error(`schema.properties has unsupported key "${String(propKey)}"`);
        }
      }
      const properties: Record<string, unknown> = {};
      for (const propKey of propKeys as string[]) {
        const child = readOwnDataField(read.value as object, propKey);
        if (child.kind !== 'data' || child.value === undefined) {
          throw new Error(`schema.properties.${propKey} must be an own data property with a JSON value`);
        }
        Object.defineProperty(properties, propKey, {
          value: snapshotSchemaNode(child.value, `${label}.properties.${propKey}`, depth + 1),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      copied = properties;
    } else if (key === 'properties') {
      copied = read.value;
    } else if (key === 'const' || key === 'enum' || key === 'required') {
      copied = copySchemaLiteral(read.value, schemaKeywordLabel(`${label}.${key}`));
    } else {
      copied = read.value;
    }
    Object.defineProperty(out, key, {
      value: copied,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

function schemaPropertiesMap(schema: unknown): Record<string, unknown> {
  const { value } = readSchemaKeyword(schema, 'properties');
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new Error('schema.properties must be an object');
  return value;
}

function schemaChildSchema(properties: Record<string, unknown>, key: string): JsonSchemaSubset | undefined {
  const read = readOwnDataField(properties, key);
  if (read.kind === 'unreadable') {
    throw new Error(`schema.properties.${key} must be an own data property`);
  }
  if (read.kind === 'missing' || read.value === undefined) return undefined;
  return read.value as JsonSchemaSubset;
}

function schemaRequired(schema: unknown): string[] {
  const { value } = readSchemaKeyword(schema, 'required');
  if (value === undefined) return [];
  if (!isArrayValue(value)) throw new Error('schema.required must be an array');
  const lengthRead = readOwnDataField(value as object, 'length');
  if (
    lengthRead.kind !== 'data' ||
    typeof lengthRead.value !== 'number' ||
    !Number.isSafeInteger(lengthRead.value) ||
    lengthRead.value < 0
  ) {
    throw new Error('schema.required has an unreadable length descriptor');
  }
  const scan = scanArrayIndexes(value as object, lengthRead.value);
  if (scan === null || scan.hasExtra) {
    throw new Error('schema.required must not carry extra properties');
  }
  if (!scan.isDense) {
    throw new Error('schema.required must not be sparse');
  }
  const required: string[] = [];
  for (let i = 0; i < lengthRead.value; i++) {
    const read = readOwnDataField(value as object, String(i));
    if (read.kind !== 'data' || typeof read.value !== 'string') {
      throw new Error(`schema.required[${i}] must be an own data string`);
    }
    required.push(read.value);
  }
  return required;
}

function schemaNumberKeyword(schema: unknown, key: string): number | undefined {
  const { value } = readSchemaKeyword(schema, key);
  if (value === undefined) return undefined;
  // 未过 validateCatalog 的 catalog（validateProps/checkSchema 是公开入口）里
  // NaN/Infinity 会让 `size > limit` 恒 false——静默关闭长度/边界检查（fail-open）。
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`schema.${key} must be a finite number`);
  }
  return value;
}

function schemaCountKeyword(schema: unknown, key: string): number | undefined {
  const { value } = readSchemaKeyword(schema, key);
  if (value === undefined) return undefined;
  // Count keywords (minLength/maxLength/maxItems) are non-negative safe integers
  // in JSON Schema and in validateCatalog. Accepting -1 or 1.5 here made an
  // unvalidated schema silently skip or distort its length checks.
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`schema.${key} must be a non-negative safe integer`);
  }
  return value;
}

function schemaAdditionalPropertiesFalse(schema: unknown): boolean {
  return readSchemaKeyword(schema, 'additionalProperties').value === false;
}

function validateEqualityKeywords(schema: JsonSchemaSubset, value: JsonValue, path: string, issues: SchemaIssue[]): void {
  const constValue = readSchemaKeyword(schema, 'const').value;
  if (constValue !== undefined && !canonicalEqual(value, cloneSchemaJsonValue(constValue, 'schema.const'))) {
    issues.push({ path, keyword: 'const', message: 'value does not match const' });
  }
  const enumRead = readSchemaKeyword(schema, 'enum');
  if (enumRead.value !== undefined) {
    if (!isArrayValue(enumRead.value)) throw new Error('schema.enum must be an array');
    const lengthRead = readOwnDataField(enumRead.value as object, 'length');
    if (
      lengthRead.kind !== 'data' ||
      typeof lengthRead.value !== 'number' ||
      !Number.isSafeInteger(lengthRead.value) ||
      lengthRead.value < 0
    ) {
      throw new Error('schema.enum has an unreadable length descriptor');
    }
    const enumScan = scanArrayIndexes(enumRead.value as object, lengthRead.value);
    if (enumScan === null || enumScan.hasExtra) {
      throw new Error('schema.enum must not carry extra properties');
    }
    if (!enumScan.isDense) {
      throw new Error('schema.enum must not be sparse');
    }
    let matched = false;
    for (let i = 0; i < lengthRead.value && !matched; i++) {
      const read = readOwnDataField(enumRead.value as object, String(i));
      if (read.kind !== 'data') {
        throw new Error(`schema.enum[${i}] must be an own data property`);
      }
      if (canonicalEqual(value, cloneSchemaJsonValue(read.value, `schema.enum[${i}]`))) {
        matched = true;
      }
    }
    if (!matched) {
      issues.push({ path, keyword: 'enum', message: 'value does not match any enum entry' });
    }
  }
}

function validateNumberBounds(schema: JsonSchemaSubset, value: number, path: string, issues: SchemaIssue[]): void {
  const minimum = schemaNumberKeyword(schema, 'minimum');
  if (minimum !== undefined && value < minimum) {
    issues.push({ path, keyword: 'minimum', message: `value ${value} is below minimum ${minimum}` });
  }
  const maximum = schemaNumberKeyword(schema, 'maximum');
  if (maximum !== undefined && value > maximum) {
    issues.push({ path, keyword: 'maximum', message: `value ${value} is above maximum ${maximum}` });
  }
}

function validateStringLengths(schema: JsonSchemaSubset, value: string, path: string, issues: SchemaIssue[]): void {
  const length = codePointLength(value);
  const minLength = schemaCountKeyword(schema, 'minLength');
  if (minLength !== undefined && length < minLength) {
    issues.push({ path, keyword: 'minLength', message: `string length ${length} is below minLength ${minLength}` });
  }
  const maxLength = schemaCountKeyword(schema, 'maxLength');
  if (maxLength !== undefined && length > maxLength) {
    issues.push({ path, keyword: 'maxLength', message: `string length ${length} is above maxLength ${maxLength}` });
  }
}

function validateObjectProperties(schema: JsonSchemaSubset, value: Record<string, unknown>, path: string, issues: SchemaIssue[], depth: number): void {
  const properties = schemaPropertiesMap(schema);
  for (const key of schemaRequired(schema)) {
    if (!Object.hasOwn(value, key)) {
      issues.push({ path, keyword: 'required', message: `missing required property "${key}"` });
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') {
      if (schemaAdditionalPropertiesFalse(schema)) {
        issues.push({
          path: `${path}.${String(key)}`,
          keyword: 'additionalProperties',
          message: `property "${String(key)}" is not allowed`,
        });
      }
      continue;
    }
    const read = readOwnDataField(value, key);
    if (read.kind === 'unreadable') {
      issues.push({ path: `${path}.${key}`, keyword: 'type', message: 'value is not an own data property' });
      continue;
    }
    if (read.kind === 'missing') continue;
    const childSchema = schemaChildSchema(properties, key);
    if (childSchema === undefined) {
      if (schemaAdditionalPropertiesFalse(schema)) {
        issues.push({ path: `${path}.${key}`, keyword: 'additionalProperties', message: `property "${key}" is not allowed` });
      }
      continue;
    }
    validateValue(childSchema, read.value as JsonValue, `${path}.${key}`, issues, depth + 1);
  }
}

function validateValue(schema: JsonSchemaSubset, value: JsonValue, path: string, issues: SchemaIssue[], depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    issues.push({ path, keyword: 'type', message: `schema nesting exceeds max depth ${MAX_SCHEMA_DEPTH}` });
    return;
  }
  if (!isJsonValue(value)) {
    issues.push({ path, keyword: 'type', message: 'value is not a JSON value' });
    return;
  }
  if (isArrayValue(value)) {
    const lengthRead = readOwnDataField(value as object, 'length');
    if (
      lengthRead.kind !== 'data' ||
      typeof lengthRead.value !== 'number' ||
      !Number.isSafeInteger(lengthRead.value) ||
      lengthRead.value < 0
    ) {
      issues.push({ path, keyword: 'type', message: 'value is not a JSON value' });
      return;
    }
    const valueScan = scanArrayIndexes(value as object, lengthRead.value);
    if (valueScan === null || valueScan.hasExtra) {
      issues.push({ path, keyword: 'type', message: 'value is not a JSON value' });
      return;
    }
  }
  const typeRead = readSchemaKeyword(schema, 'type');
  if (typeRead.value !== undefined) {
    if (typeof typeRead.value !== 'string') throw new Error('schema.type must be a string');
    const actual = jsonTypeOf(value);
    if (actual !== typeRead.value) {
      issues.push({ path, keyword: 'type', message: `expected ${typeRead.value}, got ${actual}` });
      return;
    }
  }
  validateEqualityKeywords(schema, value, path, issues);
  if (typeof value === 'number') {
    validateNumberBounds(schema, value, path, issues);
  }
  if (typeof value === 'string') {
    validateStringLengths(schema, value, path, issues);
  }
  const maxItems = schemaCountKeyword(schema, 'maxItems');
  if (Array.isArray(value) && maxItems !== undefined) {
    // isJsonValue already validated the descriptor; read it again instead of
    // touching value.length so Proxy get traps never run (and cannot lie).
    const lengthRead = readOwnDataField(value as object, 'length');
    if (
      lengthRead.kind !== 'data' ||
      typeof lengthRead.value !== 'number' ||
      !Number.isSafeInteger(lengthRead.value) ||
      lengthRead.value < 0
    ) {
      throw new Error('schema.maxItems: array length is not a readable own data property');
    }
    if (lengthRead.value > maxItems) {
      issues.push({
        path,
        keyword: 'maxItems',
        message: `array has ${lengthRead.value} items, maxItems ${maxItems}`,
      });
    }
  }
  if (
    isPlainObject(value) &&
    (readSchemaKeyword(schema, 'properties').value !== undefined ||
      readSchemaKeyword(schema, 'required').value !== undefined ||
      schemaAdditionalPropertiesFalse(schema))
  ) {
    validateObjectProperties(schema, value, path, issues, depth);
  }
}

export function validateProps(schema: JsonSchemaSubset, props: JsonObject): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  try {
    const frozenSchema = snapshotSchemaNode(schema, 'schema') as JsonSchemaSubset;
    if (!isPlainObject(props)) {
      issues.push({ path: '', keyword: 'type', message: 'props must be a JSON object' });
      return issues;
    }
    let propKeys: (string | symbol)[];
    try {
      propKeys = Reflect.ownKeys(props);
    } catch {
      issues.push({ path: '', keyword: 'type', message: 'props keys are not readable' });
      return issues;
    }
    const properties = schemaPropertiesMap(frozenSchema);
    const presentKeys = new Set<string>();
    for (const key of propKeys) {
      if (typeof key !== 'string') {
        if (schemaAdditionalPropertiesFalse(frozenSchema)) {
          issues.push({
            path: String(key),
            keyword: 'additionalProperties',
            message: `property "${String(key)}" is not allowed`,
          });
        } else {
          issues.push({ path: String(key), keyword: 'type', message: 'value is not a JSON value' });
        }
        continue;
      }
      presentKeys.add(key);
      const read = readOwnDataField(props, key);
      if (read.kind !== 'data') {
        issues.push({ path: key, keyword: 'type', message: 'value is not an own data property' });
        continue;
      }
      const childSchema = schemaChildSchema(properties, key);
      if (childSchema === undefined) {
        if (schemaAdditionalPropertiesFalse(frozenSchema)) {
          issues.push({ path: key, keyword: 'additionalProperties', message: `property "${key}" is not allowed` });
          continue;
        }
        // Unknown props are allowed by the schema, but props is a JsonObject:
        // a lax additionalProperties still must not admit non-JSON values.
        const snapshot = cloneJsonValueSnapshot(read.value, key);
        if (!snapshot.ok) {
          const hiddenAccessor = snapshot.reason === 'hidden-accessor' && typeof snapshot.path === 'string';
          issues.push({
            path: hiddenAccessor ? snapshot.path! : key,
            keyword: 'type',
            message: hiddenAccessor ? 'value is not an own data property' : 'value is not a JSON value',
          });
        }
        continue;
      }
      const snapshot = cloneJsonValueSnapshot(read.value, key);
      if (!snapshot.ok) {
        const hiddenAccessor = snapshot.reason === 'hidden-accessor' && typeof snapshot.path === 'string';
        issues.push({
          path: hiddenAccessor ? snapshot.path! : key,
          keyword: 'type',
          message: hiddenAccessor ? 'value is not an own data property' : 'value is not a JSON value',
        });
        continue;
      }
      validateValue(childSchema, snapshot.value, key, issues, 1);
    }
    for (const key of schemaRequired(frozenSchema)) {
      if (!presentKeys.has(key)) {
        issues.push({ path: key, keyword: 'required', message: `missing required property "${key}"` });
      }
    }
  } catch (error) {
    issues.push({
      path: '',
      keyword: 'type',
      message: `schema is not readable (${error instanceof Error ? error.message : String(error)})`,
    });
  }
  return issues;
}

interface Frame {
  kind: 'enter' | 'exit';
  node: IRNode;
  path: string;
}

interface OwnField {
  ok: boolean;
  present: boolean;
  value: unknown;
}

function readOwnField(record: object, key: string): OwnField {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { ok: true, present: false, value: undefined };
    if (!('value' in descriptor)) return { ok: false, present: true, value: undefined };
    return { ok: true, present: true, value: descriptor.value };
  } catch {
    return { ok: false, present: true, value: undefined };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function unreadableNodeTrace(path: string, detail: string): TraceEntry {
  return {
    ruleId: 'limits.unreadable-node',
    severity: 'critical',
    action: 'block',
    nodePath: path,
    message: `node at ${path} is unreadable (${detail})`,
  };
}

export function checkSchema(root: IRNode, catalog: Catalog): TraceEntry[] {
  const violations: TraceEntry[] = [];
  const onPath = new Set<IRNode>();
  const frozenSchemas = new Map<string, JsonSchemaSubset>();
  const catalogEntryCache = new Map<string, OwnField>();
  // Distinguish an absent catalog entry (unknown component, whitelist stage
  // owns it) from an entry that ownKeys lists but whose descriptor vanished.
  // Treating the latter as absent skipped schema validation for that component.
  const listedCatalogKeys = new Set<string>();
  let catalogKeysUnreadable = false;
  try {
    for (const key of Reflect.ownKeys(catalog as object)) {
      if (typeof key === 'string') listedCatalogKeys.add(key);
    }
  } catch {
    catalogKeysUnreadable = true;
  }
  const stack: Frame[] = [{ kind: 'enter', node: root, path: '<root>' }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      onPath.delete(frame.node);
      continue;
    }
    const { node, path } = frame;
    if (node === null || typeof node !== 'object') {
      violations.push(unreadableNodeTrace(path, 'node must be an object'));
      continue;
    }
    if (onPath.has(node)) {
      violations.push({
        ruleId: 'limits.tree-cycle',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `slot cycle detected at ${path}; recursive IR is not allowed`,
      });
      continue;
    }
    const typeRead = readOwnField(node, 'type');
    if (!typeRead.ok || !typeRead.present || typeof typeRead.value !== 'string') {
      violations.push(unreadableNodeTrace(path, 'invalid component type descriptor'));
      continue;
    }
    const propsRead = readOwnField(node, 'props');
    if (!propsRead.ok || !propsRead.present) {
      violations.push(unreadableNodeTrace(path, 'unreadable props descriptor'));
      continue;
    }
    const slotsRead = readOwnField(node, 'slots');
    if (!slotsRead.ok || !slotsRead.present || !isRecord(slotsRead.value)) {
      violations.push(unreadableNodeTrace(path, 'unreadable slots descriptor'));
      continue;
    }
    onPath.add(node);
    stack.push({ kind: 'exit', node, path });
    const componentType = typeRead.value;
    let entryRead = catalogEntryCache.get(componentType);
    if (entryRead === undefined) {
      entryRead = readOwnField(catalog as object, componentType);
      catalogEntryCache.set(componentType, entryRead);
    }
    if (!entryRead.ok || (!entryRead.present && (catalogKeysUnreadable || listedCatalogKeys.has(componentType)))) {
      violations.push({
        ruleId: 'schema.unreadable-catalog',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `catalog entry "${componentType}" is unreadable (accessor, revoked or invalid descriptor)`,
      });
    } else if (entryRead.present) {
      const entry = entryRead.value;
      if (!isRecord(entry)) {
        violations.push({
          ruleId: 'schema.unreadable-catalog',
          severity: 'critical',
          action: 'block',
          nodePath: path,
          message: `catalog entry "${componentType}" is unreadable (entry must be an object)`,
        });
      } else {
        const schemaRead = readOwnField(entry, 'propsSchema');
        if (!schemaRead.ok || !schemaRead.present || !isRecord(schemaRead.value)) {
          violations.push({
            ruleId: 'schema.unreadable-catalog',
            severity: 'critical',
            action: 'block',
            nodePath: path,
            message: `catalog entry "${componentType}" has an unreadable propsSchema descriptor`,
          });
        } else {
          let frozenSchema = frozenSchemas.get(componentType);
          let schemaFailure: string | null = null;
          if (frozenSchema === undefined) {
            try {
              frozenSchema = snapshotSchemaNode(schemaRead.value, 'schema') as JsonSchemaSubset;
              frozenSchemas.set(componentType, frozenSchema);
            } catch (error) {
              schemaFailure = error instanceof Error ? error.message : String(error);
            }
          }
          if (schemaFailure !== null) {
            violations.push({
              ruleId: 'schema.type',
              severity: 'error',
              action: 'block',
              nodePath: `${path}.props.`,
              message: `schema is not readable (${schemaFailure})`,
            });
          } else {
            const issues = validateProps(frozenSchema!, propsRead.value as JsonObject);
            for (const issue of issues) {
              violations.push({
                ruleId: `schema.${issue.keyword}`,
                severity: 'error',
                action: 'block',
                nodePath: `${path}.props.${issue.path}`,
                message: issue.message,
              });
            }
          }
        }
      }
    }

    const slots = slotsRead.value;
    let slotNames: (string | symbol)[];
    try {
      // Every own slot name must be walked, including hidden non-enumerable
      // ones, so schema validation cannot be skipped for a hidden child.
      slotNames = Reflect.ownKeys(slots);
    } catch {
      violations.push(unreadableNodeTrace(path, 'unreadable slot names'));
      continue;
    }
    const slotChildGroups: Frame[][] = [];
    for (const slotName of slotNames) {
      if (typeof slotName !== 'string') {
        violations.push(
          unreadableNodeTrace(
            slotNodePath(path, String(slotName)),
            'slot name must be a string (symbol keys are not allowed)',
          ),
        );
        continue;
      }
      const slotBase = slotNodePath(path, slotName);
      const slotRead = readOwnField(slots, slotName);
      if (!slotRead.ok || !slotRead.present) {
        violations.push(unreadableNodeTrace(slotBase, 'unreadable slot descriptor'));
        continue;
      }
      const children = slotRead.value;
      let isArray = false;
      try {
        isArray = Array.isArray(children);
      } catch {
        isArray = false;
      }
      if (!isArray) {
        violations.push(unreadableNodeTrace(slotBase, 'slot value must be an array'));
        continue;
      }
      const lengthRead = readOwnField(children as object, 'length');
      if (
        !lengthRead.ok ||
        !lengthRead.present ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        violations.push(unreadableNodeTrace(slotBase, 'invalid slot length descriptor'));
        continue;
      }
      const slotScan = scanArrayIndexes(children as object, lengthRead.value);
      if (slotScan === null || slotScan.hasExtra) {
        violations.push(unreadableNodeTrace(slotBase, 'slot children carry extra properties'));
        continue;
      }
      if (!slotScan.isDense) {
        violations.push(unreadableNodeTrace(slotBase, 'slot children must not be sparse'));
        continue;
      }
      const slotFrames: Frame[] = [];
      for (let i = lengthRead.value - 1; i >= 0; i--) {
        const childPath = slotNodePath(path, slotName, i);
        const childRead = readOwnField(children as object, String(i));
        if (!childRead.ok || !childRead.present) {
          violations.push(unreadableNodeTrace(childPath, 'unreadable child descriptor'));
          break;
        }
        slotFrames.push({ kind: 'enter', node: childRead.value as IRNode, path: childPath });
      }
      slotChildGroups.push(slotFrames);
    }
    for (let groupIndex = slotChildGroups.length - 1; groupIndex >= 0; groupIndex--) {
      for (const childFrame of slotChildGroups[groupIndex]!) stack.push(childFrame);
    }
  }

  return violations;
}

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  EnumDeclaration,
  EnumMember,
  InterfaceDeclaration,
  ModuleKind,
  ModuleResolutionKind,
  Project,
  PropertyDeclaration,
  PropertySignature,
  ScriptTarget,
  SymbolFlags,
  SyntaxKind,
  type CompilerOptions,
  type SourceFile,
  type Type,
} from 'ts-morph';
import {
  MAX_SCHEMA_DEPTH,
  validateCatalog,
  type Catalog,
  type JsonSchemaSubset,
} from '@genui/gate';

export const DEFAULT_MAP_NAME = 'GenuiCatalogProps';

export class CatalogGenerateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogGenerateError';
  }
}

export interface GenerateOptions {
  /** Absolute or relative path to the host entry file (TS/TSX). */
  entryPath?: string;
  /** In-memory entry source (used instead of entryPath when provided). */
  source?: string;
  /** Exported type alias/interface name mapping component ids to Props types. */
  mapName?: string;
  /** Emit `additionalProperties: false` on strict object schemas (default true). */
  strict?: boolean;
  /** Resolve types with a tsconfig (baseUrl/paths support). */
  tsconfigPath?: string;
}

export interface GenerateResult {
  catalog: Catalog;
  componentCount: number;
  warnings: string[];
}

interface DeriveContext {
  strict: boolean;
  warnings: string[];
}

const COMPILER_OPTIONS: CompilerOptions = {
  strict: true,
  target: ScriptTarget.ES2022,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
  // 4 = ts.Jsx.ReactJSX (ts-morph does not re-export the Jsx enum as a value)
  jsx: 4,
  types: [],
};

/** `obj['__proto__'] = v` is prototype pollution, not an own property — assign hostiles safely. */
function setOwnKey(target: Record<string, JsonSchemaSubset>, key: string, value: JsonSchemaSubset): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

function setOwnEntry(target: Catalog, key: string, value: CatalogEntryValue): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

interface CatalogEntryValue {
  propsSchema: JsonSchemaSubset;
}

type Primitive = string | number | boolean;

function warn(ctx: DeriveContext, message: string): void {
  if (!ctx.warnings.includes(message)) ctx.warnings.push(message);
}

function isVoidish(type: Type): boolean {
  return type.isUndefined() || type.isVoid();
}

function literalValueOf(type: Type): Primitive {
  const value = type.getLiteralValue();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  // ts-morph's getLiteralValue() returns undefined for boolean literal types —
  // the only JSON literals left here, so parse the type text.
  return type.getText().trim() === 'true';
}

function enumMemberValue(member: EnumMember): string | number | undefined {
  const value = member.getValue();
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function isJsonLiteral(type: Type): boolean {
  return type.isStringLiteral() || type.isNumberLiteral() || type.isBooleanLiteral();
}

function deriveUnion(type: Type, path: string, depth: number, ctx: DeriveContext): JsonSchemaSubset {
  const members = type.getUnionTypes().filter((member) => !isVoidish(member));
  if (members.length === 0) {
    warn(ctx, `${path}: only undefined members — left unconstrained`);
    return {};
  }
  if (members.some((member) => member.isNull())) {
    warn(ctx, `${path}: unions with null cannot be expressed in the JSON Schema subset — left unconstrained`);
    return {};
  }
  // `boolean` is the union `true | false` in TypeScript — collapse it back.
  if (members.length >= 2 && members.every((member) => member.isBooleanLiteral())) {
    return { type: 'boolean' };
  }
  // String/number enum members surface as string/number literal union members,
  // so literal collection covers literal enums; anything else (mixed unions,
  // computed enum members, bigint literals) cannot be narrowed.
  const values: Primitive[] = [];
  for (const member of members) {
    if (!isJsonLiteral(member)) {
      warn(ctx, `${path}: union type cannot be narrowed to the JSON Schema subset — left unconstrained`);
      return {};
    }
    values.push(literalValueOf(member));
  }
  return { enum: values as JsonSchemaSubset['enum'] };
}

function deriveEnum(type: Type, path: string, ctx: DeriveContext): JsonSchemaSubset {
  const declarations = type.getSymbol()?.getDeclarations() ?? [];
  let enumDeclaration = declarations.find((node) => node instanceof EnumDeclaration);
  if (enumDeclaration === undefined) {
    // Computed-member enums resolve their symbol to the member, not the declaration.
    const member = declarations.find((node) => node instanceof EnumMember);
    if (member instanceof EnumMember) {
      const parent = member.getParent();
      if (parent instanceof EnumDeclaration) enumDeclaration = parent;
    }
  }
  if (!(enumDeclaration instanceof EnumDeclaration)) {
    warn(ctx, `${path}: enum declaration is not resolvable — left unconstrained`);
    return {};
  }
  const values: Primitive[] = [];
  for (const member of enumDeclaration.getMembers()) {
    const value = enumMemberValue(member);
    if (value === undefined) {
      warn(ctx, `${path}: enum "${enumDeclaration.getName()}" has computed members — left unconstrained`);
      return {};
    }
    values.push(value);
  }
  if (values.length === 0) {
    warn(ctx, `${path}: enum "${enumDeclaration.getName()}" has no members — left unconstrained`);
    return {};
  }
  return { enum: values as JsonSchemaSubset['enum'] };
}

function deriveIntersection(type: Type, path: string, depth: number, ctx: DeriveContext): JsonSchemaSubset {
  const parts = type
    .getIntersectionTypes()
    .map((member) => deriveSchema(member, path, depth, ctx));
  if (parts.length === 0 || !parts.every((part) => part.type === 'object')) {
    warn(ctx, `${path}: intersection with non-object members cannot be expressed — left unconstrained`);
    return {};
  }
  const properties: Record<string, JsonSchemaSubset> = {};
  const conflicting = new Set<string>();
  const required: string[] = [];
  let additional = ctx.strict;
  for (const part of parts) {
    for (const key of Object.keys(part.properties ?? {})) {
      if (conflicting.has(key)) continue;
      const next = part.properties![key]!;
      if (Object.hasOwn(properties, key)) {
        const existing = properties[key]!;
        if (JSON.stringify(existing) !== JSON.stringify(next)) {
          conflicting.add(key);
          setOwnKey(properties, key, {});
          warn(
            ctx,
            `${path}.${key}: conflicting property schemas across intersection members — left unconstrained`,
          );
        }
      } else {
        setOwnKey(properties, key, next);
      }
    }
    for (const key of part.required ?? []) {
      if (!required.includes(key)) required.push(key);
    }
    if (part.additionalProperties !== false) additional = false;
  }
  const schema: JsonSchemaSubset = { type: 'object' };
  if (Object.keys(properties).length > 0) schema.properties = properties;
  if (required.length > 0) schema.required = required;
  if (additional) schema.additionalProperties = false;
  return schema;
}

function isMethodKind(kind: SyntaxKind): boolean {
  return (
    kind === SyntaxKind.MethodSignature ||
    kind === SyntaxKind.MethodDeclaration ||
    kind === SyntaxKind.GetAccessor ||
    kind === SyntaxKind.SetAccessor
  );
}

function deriveObjectSchema(type: Type, path: string, depth: number, ctx: DeriveContext): JsonSchemaSubset {
  if (type.getCallSignatures().length > 0) {
    warn(ctx, `${path}: function types are not JSON-representable — left unconstrained`);
    return {};
  }
  if (type.getNumberIndexType() !== undefined) return { type: 'array' };
  if (depth >= MAX_SCHEMA_DEPTH) {
    warn(ctx, `${path}: nesting exceeds the schema depth limit ${MAX_SCHEMA_DEPTH} — emitted as a shallow object schema`);
    return { type: 'object' };
  }
  const stringIndex = type.getStringIndexType() !== undefined;
  const properties: Record<string, JsonSchemaSubset> = {};
  const required: string[] = [];
  const methodNames: string[] = [];
  let skipped = 0;
  for (const symbol of type.getProperties()) {
    const name = symbol.getName();
    const declaration = symbol.getDeclarations()[0];
    if (declaration instanceof PropertySignature || declaration instanceof PropertyDeclaration) {
      // Optionality must come from the symbol flags, not the declaration's
      // question token: mapped types like Partial<T>/Pick<T,K> link back to the
      // original (non-optional) declarations but mark the symbols optional.
      const optional = (symbol.getFlags() & SymbolFlags.Optional) !== 0;
      // The symbol's instantiated type, not declaration.getType(): mapped types
      // (e.g. { [K in keyof T]: number }) link back to the original declarations,
      // whose declared type is the pre-mapping type.
      let propType = symbol.getTypeAtLocation(declaration);
      if (propType.isUnion()) {
        const nonVoid = propType.getUnionTypes().filter((member) => !isVoidish(member));
        if (nonVoid.length === 0) {
          skipped += 1;
          continue;
        }
        if (nonVoid.length === 1) propType = nonVoid[0]!;
      }
      if (isVoidish(propType)) {
        skipped += 1;
        continue;
      }
      // Callback props (`onClick?: () => void`) are PropertySignatures with call
      // signatures — not MethodSignatures. They can never appear in JSON props,
      // so treat them like methods: omit from the schema (strict mode rejects
      // them via additionalProperties: false).
      if (propType.getCallSignatures().length > 0) {
        methodNames.push(name);
        skipped += 1;
        continue;
      }
      setOwnKey(properties, name, deriveSchema(propType, `${path}.${name}`, depth + 1, ctx));
      if (!optional) required.push(name);
      continue;
    }
    if (declaration !== undefined && isMethodKind(declaration.getKind())) {
      methodNames.push(name);
      skipped += 1;
      continue;
    }
    skipped += 1;
    warn(ctx, `${path}.${name}: unresolvable property declaration — omitted from the schema`);
  }
  if (methodNames.length > 0) {
    warn(ctx, `${path}: method props (${methodNames.join(', ')}) are not JSON-representable — omitted from the schema`);
  }
  if (Object.keys(properties).length === 0 && skipped > 0) {
    warn(ctx, `${path}: no JSON-representable properties — left unconstrained`);
    return {};
  }
  const schema: JsonSchemaSubset = { type: 'object' };
  if (Object.keys(properties).length > 0) schema.properties = properties;
  if (required.length > 0) schema.required = required;
  if (ctx.strict && !stringIndex) schema.additionalProperties = false;
  return schema;
}

export function deriveSchema(type: Type, path: string, depth: number, ctx: DeriveContext): JsonSchemaSubset {
  if (type.isUnion()) return deriveUnion(type, path, depth, ctx);
  if (type.isNull()) return { type: 'null' };
  if (isVoidish(type)) {
    warn(ctx, `${path}: undefined is not a JSON value — left unconstrained`);
    return {};
  }
  if (isJsonLiteral(type)) {
    return { const: literalValueOf(type) };
  }
  if (type.isEnum()) return deriveEnum(type, path, ctx);
  if (type.isString()) return { type: 'string' };
  if (type.isNumber()) return { type: 'number' };
  if (type.isBoolean()) return { type: 'boolean' };
  if (type.isTemplateLiteral()) return { type: 'string' };
  if (type.isArray() || type.isTuple()) return { type: 'array' };
  if (type.isIntersection()) return deriveIntersection(type, path, depth, ctx);
  if (type.isObject()) return deriveObjectSchema(type, path, depth, ctx);
  if (type.isAny() || type.isUnknown()) {
    warn(ctx, `${path}: ${type.isAny() ? 'any' : 'unknown'} leaves the schema unconstrained`);
    return {};
  }
  if (type.isNever()) {
    warn(ctx, `${path}: never type — left unconstrained`);
    return {};
  }
  warn(ctx, `${path}: type "${type.getText()}" is not representable in the JSON Schema subset — left unconstrained`);
  return {};
}

function resolveMapType(entry: SourceFile, mapName: string): Type {
  const alias = entry.getTypeAlias(mapName);
  const iface = entry.getInterface(mapName);
  const declaration = alias ?? iface;
  if (declaration === undefined) {
    const available = [
      ...entry.getTypeAliases().map((candidate) => candidate.getName()),
      ...entry.getInterfaces().map((candidate) => candidate.getName()),
    ];
    throw new CatalogGenerateError(
      `entry file does not declare type alias or interface "${mapName}"` +
        (available.length > 0 ? ` (available: ${available.join(', ')})` : ''),
    );
  }
  const mapType = declaration.getType();
  if (!mapType.isObject() || mapType.getCallSignatures().length > 0) {
    throw new CatalogGenerateError(
      `"${mapName}" must be an object type mapping component ids to Props types (got "${mapType.getText()}")`,
    );
  }
  return mapType;
}

function snapshotGenerateOptions(options: GenerateOptions): GenerateOptions {
  if (options === null || typeof options !== 'object') {
    throw new RangeError('catalog options must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(options);
  } catch {
    throw new RangeError('catalog options must be an object');
  }
  if (isArray) throw new RangeError('catalog options must be an object');
  let optionsProto: object | null;
  try {
    optionsProto = Object.getPrototypeOf(options);
  } catch {
    throw new RangeError('catalog options must be an object');
  }
  if (optionsProto !== Object.prototype && optionsProto !== null) {
    throw new RangeError('catalog options must be a plain object');
  }
  let optionKeys: (string | symbol)[];
  try {
    optionKeys = Reflect.ownKeys(options);
  } catch {
    throw new RangeError('catalog options keys are not readable');
  }
  const knownOptionKeys = ['entryPath', 'source', 'mapName', 'strict', 'tsconfigPath'];
  const listedKeys = new Set<string>();
  for (const key of optionKeys) {
    // A misspelled option key ("tsconfig", "strictMode") used to be ignored:
    // generation silently dropped the tsconfig or kept the default strictness.
    if (typeof key !== 'string' || !knownOptionKeys.includes(key)) {
      throw new RangeError(`catalog options has unknown key "${String(key)}" (known: ${knownOptionKeys.join(', ')})`);
    }
    listedKeys.add(key);
  }
  const read = (key: keyof GenerateOptions): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(options as object, key);
    } catch {
      throw new RangeError(`catalog options.${key} must be an own data property`);
    }
    if (descriptor === undefined) {
      if (listedKeys.has(key)) {
        throw new RangeError(`catalog options.${key} must be an own data property`);
      }
      return undefined;
    }
    if (!('value' in descriptor)) {
      throw new RangeError(`catalog options.${key} must be an own data property`);
    }
    return descriptor.value;
  };
  const entryPath = read('entryPath');
  const source = read('source');
  const mapName = read('mapName');
  const strict = read('strict');
  const tsconfigPath = read('tsconfigPath');
  for (const [key, value] of [
    ['entryPath', entryPath],
    ['source', source],
    ['mapName', mapName],
    ['tsconfigPath', tsconfigPath],
  ] as Array<[string, unknown]>) {
    if (value !== undefined && typeof value !== 'string') {
      throw new RangeError(`catalog options.${key} must be a string when provided`);
    }
    if (typeof value === 'string' && value.trim() === '') {
      throw new RangeError(`catalog options.${key} must be a non-empty string when provided`);
    }
  }
  if (strict !== undefined && typeof strict !== 'boolean') {
    throw new RangeError('catalog options.strict must be a boolean when provided');
  }
  return {
    ...(entryPath !== undefined ? { entryPath: entryPath as string } : {}),
    ...(source !== undefined ? { source: source as string } : {}),
    ...(mapName !== undefined ? { mapName: mapName as string } : {}),
    ...(strict !== undefined ? { strict: strict as boolean } : {}),
    ...(tsconfigPath !== undefined ? { tsconfigPath: tsconfigPath as string } : {}),
  };
}

function createProject(options: GenerateOptions): Project {
  if (options.tsconfigPath !== undefined) {
    const tsconfig = resolve(options.tsconfigPath);
    if (!existsSync(tsconfig)) {
      throw new CatalogGenerateError(`tsconfig not found: ${tsconfig}`);
    }
    try {
      if (!statSync(tsconfig).isFile()) {
        throw new CatalogGenerateError(`tsconfig is not a file: ${tsconfig}`);
      }
    } catch (error) {
      if (error instanceof CatalogGenerateError) throw error;
      throw new CatalogGenerateError(`cannot inspect tsconfig: ${tsconfig}`);
    }
    return new Project({ tsConfigFilePath: tsconfig });
  }
  return new Project({
    useInMemoryFileSystem: options.source !== undefined,
    compilerOptions: COMPILER_OPTIONS,
  });
}

function loadEntryFile(project: Project, options: GenerateOptions): SourceFile {
  if (options.source !== undefined) {
    return project.createSourceFile('genui-entry.virtual.ts', options.source, { overwrite: true });
  }
  if (options.entryPath === undefined) {
    throw new CatalogGenerateError('either entryPath or source is required');
  }
  const absolute = resolve(options.entryPath);
  if (!existsSync(absolute)) {
    throw new CatalogGenerateError(`entry file not found: ${absolute}`);
  }
  try {
    if (!statSync(absolute).isFile()) {
      throw new CatalogGenerateError(`entry path is not a file: ${absolute}`);
    }
  } catch (error) {
    if (error instanceof CatalogGenerateError) throw error;
    throw new CatalogGenerateError(`cannot inspect entry path: ${absolute}`);
  }
  const existing = project.getSourceFile(absolute);
  if (existing !== undefined) return existing;
  return project.addSourceFileAtPath(absolute);
}

export function generateCatalog(options: GenerateOptions): GenerateResult {
  const safeOptions = snapshotGenerateOptions(options);
  const mapName = safeOptions.mapName === undefined ? DEFAULT_MAP_NAME : safeOptions.mapName;
  const strict = safeOptions.strict === undefined ? true : safeOptions.strict;
  const project = createProject(safeOptions);
  const entry = loadEntryFile(project, safeOptions);
  const mapType = resolveMapType(entry, mapName);
  const symbols = mapType.getProperties();
  if (symbols.length === 0) {
    throw new CatalogGenerateError(`"${mapName}" maps no components`);
  }
  const ctx: DeriveContext = { strict, warnings: [] };
  const catalog: Catalog = {};
  for (const symbol of symbols) {
    const componentId = symbol.getName();
    const declaration = symbol.getDeclarations()[0];
    if (
      declaration !== undefined &&
      !(declaration instanceof PropertySignature) &&
      !(declaration instanceof PropertyDeclaration)
    ) {
      throw new CatalogGenerateError(
        `component "${componentId}" in "${mapName}" has no resolvable props declaration`,
      );
    }
    let propsType = symbol.getTypeAtLocation(declaration ?? entry);
    if (propsType.isUnion()) {
      const members = propsType.getUnionTypes().filter((member) => !isVoidish(member));
      if (members.length === 1) propsType = members[0]!;
    }
    const schema = deriveSchema(propsType, componentId, 1, ctx);
    if (schema.type !== 'object') {
      warn(
        ctx,
        `component "${componentId}": props type must be object-like — emitted as an unconstrained object schema`,
      );
      setOwnEntry(catalog, componentId, { propsSchema: { type: 'object' } });
      continue;
    }
    setOwnEntry(catalog, componentId, { propsSchema: schema });
  }
  validateCatalog(catalog);
  return { catalog, componentCount: Object.keys(catalog).length, warnings: ctx.warnings };
}

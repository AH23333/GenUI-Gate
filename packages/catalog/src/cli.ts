import { resolve } from 'node:path';
import { SchemaManifestError, validateCatalog, type Catalog } from '@genui/gate';
import { CatalogGenerateError, DEFAULT_MAP_NAME, generateCatalog } from './generate';
import { renderCatalogJson, renderCatalogModule } from './render';

export interface CatalogCliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  read(path: string): string;
  write(path: string, text: string): void;
}

function sameFilePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  if (left === right) return true;
  return process.platform === 'win32' && left.toLowerCase() === right.toLowerCase();
}

const USAGE = `Usage: genui-catalog <entry-file> [options]
       genui-catalog --lint <manifest.json>

Derive a @genui/gate Catalog manifest from a host Props map type.

Options:
  --lint <file>     validate an existing JSON manifest (no generation flags)
  --map <name>       exported type alias/interface mapping component ids to
                     Props types (default: ${DEFAULT_MAP_NAME})
  --out <file>       write to a file instead of stdout
  --json             emit a JSON manifest instead of a TS module
  --no-strict        omit "additionalProperties: false" from object schemas
  --tsconfig <path>  resolve types with a tsconfig (baseUrl/paths support)
  --version          print version
  --help, -h         print this help
`;

/** Strips all C0/C1 control characters and DEL from terminal output (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Sanitizes terminal output at the IO choke point, preserving only newlines for layout (PIT-008). Dynamic fields must be safeText-wrapped before interpolation so embedded newlines cannot forge lines. */
function safeTerminalOutput(value: string): string {
  return value.replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/g, '');
}

function errorDetail(error: unknown): string {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return '';
  }
  if (!isError) return '';
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(error as object, 'message');
  } catch {
    return '';
  }
  if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') return '';
  return `: ${safeText(descriptor.value)}`;
}

function lintCatalogFile(path: string, io: CatalogCliIo): number {
  let text: string;
  try {
    text = io.read(path);
    if (typeof text !== 'string') throw new TypeError('read did not return text');
  } catch (error) {
    const detail = errorDetail(error);
    io.stderr(`error: cannot read catalog manifest "${safeText(path)}"${detail}\n`);
    return 1;
  }
  let catalog: Catalog;
  try {
    catalog = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text) as Catalog;
  } catch {
    io.stderr(`error: catalog manifest "${safeText(path)}" is not valid JSON\n`);
    return 1;
  }
  try {
    validateCatalog(catalog);
  } catch (error) {
    if (!(error instanceof SchemaManifestError)) throw error;
    io.stderr(`error: ${safeText(error.message)}\n`);
    return 1;
  }
  io.stdout(`OK: catalog manifest is valid (${Object.keys(catalog).length} component(s))\n`);
  return 0;
}

function snapshotCatalogArgv(argv: string[]): string[] {
  let isArray = false;
  try {
    isArray = Array.isArray(argv);
  } catch {
    isArray = false;
  }
  if (!isArray) {
    throw new RangeError('catalog: argv must be an array of own data strings');
  }
  let length: number;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(argv as object, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      throw new RangeError('catalog: argv must be an array of own data strings');
    }
    length = descriptor.value;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('catalog: argv must be an array of own data strings');
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(argv as object);
  } catch {
    throw new RangeError('catalog: argv must be an array of own data strings');
  }
  let indexCount = 0;
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError('catalog: argv must not carry extra properties');
  }
  if (indexCount !== length) {
    throw new RangeError('catalog: argv must not be sparse (entries must be own data strings)');
  }
  const snapshot: string[] = [];
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(argv as object, String(i));
    } catch {
      throw new RangeError('catalog: argv entries must be own data strings');
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') {
      throw new RangeError('catalog: argv entries must be own data strings');
    }
    snapshot.push(descriptor.value);
  }
  return snapshot;
}

function snapshotCatalogIo(io: CatalogCliIo): CatalogCliIo {
  if (io === null || typeof io !== 'object') {
    throw new RangeError('catalog: io must be an object with own data methods');
  }
  let isArrayIo = false;
  try {
    isArrayIo = Array.isArray(io);
  } catch {
    throw new RangeError('catalog: io must be an object with own data methods');
  }
  if (isArrayIo) {
    throw new RangeError('catalog: io must be an object with own data methods');
  }
  const readMethod = (key: 'stdout' | 'stderr' | 'read' | 'write'): ((...args: unknown[]) => unknown) => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(io as object, key);
    } catch {
      throw new RangeError(`catalog: io.${key} must be an own data function`);
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'function') {
      throw new RangeError(`catalog: io.${key} must be an own data function`);
    }
    return descriptor.value as (...args: unknown[]) => unknown;
  };
  const stdout = readMethod('stdout');
  const stderr = readMethod('stderr');
  const read = readMethod('read');
  const write = readMethod('write');
  let ioProto: object | null;
  try {
    ioProto = Object.getPrototypeOf(io);
  } catch {
    throw new RangeError('catalog: io must be a plain object');
  }
  if (ioProto !== Object.prototype && ioProto !== null) {
    throw new RangeError('catalog: io must be a plain object');
  }
  return {
    stdout: (text: string) => {
      stdout.call(io, safeTerminalOutput(text));
    },
    stderr: (text: string) => {
      stderr.call(io, safeTerminalOutput(text));
    },
    read: (path: string) => read.call(io, path) as string,
    write: (path: string, text: string) => {
      write.call(io, path, text);
    },
  };
}
export function runCatalogCli(argv: string[], io: CatalogCliIo, version: string): number {
  const safeArgv = snapshotCatalogArgv(argv);
  const safeIo = snapshotCatalogIo(io);
  if (typeof version !== 'string') {
    throw new RangeError('catalog: version must be an own data string');
  }
  if (safeText(version).trim() === '') {
    throw new RangeError('catalog: version must be a non-empty string');
  }
  let entry: string | undefined;
  let lintPath: string | undefined;
  let mapName = DEFAULT_MAP_NAME;
  let out: string | undefined;
  let json = false;
  let strict = true;
  let tsconfigPath: string | undefined;
  const seenValueOptions = new Set<string>();
  for (let i = 0; i < safeArgv.length; i += 1) {
    const arg = safeArgv[i]!;
    switch (arg) {
      case '--help':
      case '-h':
        safeIo.stdout(USAGE);
        return 0;
      case '--version':
        safeIo.stdout(`${safeText(version)}\n`);
        return 0;
      case '--json':
        json = true;
        break;
      case '--no-strict':
        strict = false;
        break;
      case '--map':
      case '--out':
      case '--lint':
      case '--tsconfig': {
        const value = safeArgv[i + 1];
        if (value === undefined || value.trim() === '' || value.startsWith('-')) {
          safeIo.stderr(`error: ${safeText(arg)} requires a value\n${USAGE}`);
          return 1;
        }
        if (seenValueOptions.has(arg)) {
          safeIo.stderr(`error: duplicate option ${safeText(arg)}\n${USAGE}`);
          return 1;
        }
        seenValueOptions.add(arg);
        i += 1;
        if (arg === '--map') mapName = value;
        else if (arg === '--out') out = value;
        else if (arg === '--lint') lintPath = value;
        else tsconfigPath = value;
        break;
      }
      default:
        if (arg.trim() === '') {
          safeIo.stderr(`error: entry file must be a non-empty path\n${USAGE}`);
          return 1;
        }
        if (arg.startsWith('-')) {
          safeIo.stderr(`error: unknown flag "${safeText(arg)}"\n${USAGE}`);
          return 1;
        }
        if (entry !== undefined) {
          safeIo.stderr(`error: unexpected extra argument "${safeText(arg)}"\n${USAGE}`);
          return 1;
        }
        entry = arg;
    }
  }
  if (lintPath !== undefined) {
    if (entry !== undefined || json || !strict || seenValueOptions.size > 1) {
      safeIo.stderr(`error: --lint cannot be combined with an entry file or generation options\n${USAGE}`);
      return 1;
    }
    return lintCatalogFile(lintPath, safeIo);
  }
  if (entry === undefined) {
    safeIo.stderr(`error: missing entry file\n${USAGE}`);
    return 1;
  }
  if (out !== undefined) {
    if (sameFilePath(out, entry)) {
      safeIo.stderr('error: --out must not overwrite the entry file\n');
      return 1;
    }
    if (tsconfigPath !== undefined && sameFilePath(out, tsconfigPath)) {
      safeIo.stderr('error: --out must not overwrite the tsconfig file\n');
      return 1;
    }
  }
  try {
    const result = generateCatalog({ entryPath: entry, mapName, strict, tsconfigPath });
    const text = json
      ? renderCatalogJson(result.catalog)
      : renderCatalogModule(result.catalog, { sourceLabel: entry, mapName });
    if (out !== undefined) {
      try {
        safeIo.write(out, text);
      } catch (error) {
        const detail = errorDetail(error);
        safeIo.stderr(`error: cannot write output file "${safeText(out)}"${detail}\n`);
        return 1;
      }
    } else {
      safeIo.stdout(text);
    }
    for (const warning of result.warnings) {
      safeIo.stderr(`warning: ${safeText(warning)}\n`);
    }
    safeIo.stderr(`generated ${result.componentCount} component catalog entries from "${safeText(entry)}" (map: ${safeText(mapName)})\n`);
    return 0;
  } catch (error) {
    if (error instanceof CatalogGenerateError || error instanceof SchemaManifestError) {
      safeIo.stderr(`error: ${safeText(error.message)}\n`);
      return 1;
    }
    throw error;
  }
}

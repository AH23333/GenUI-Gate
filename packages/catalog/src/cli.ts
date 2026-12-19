import { SchemaManifestError } from '@genui/gate';
import { CatalogGenerateError, DEFAULT_MAP_NAME, generateCatalog } from './generate';
import { renderCatalogJson, renderCatalogModule } from './render';

export interface CatalogCliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  write(path: string, text: string): void;
}

const USAGE = `Usage: genui-catalog <entry-file> [options]

Derive a @genui/gate Catalog manifest from a host Props map type.

Options:
  --map <name>       exported type alias/interface mapping component ids to
                     Props types (default: ${DEFAULT_MAP_NAME})
  --out <file>       write to a file instead of stdout
  --json             emit a JSON manifest instead of a TS module
  --no-strict        omit "additionalProperties: false" from object schemas
  --tsconfig <path>  resolve types with a tsconfig (baseUrl/paths support)
  --version          print version
  --help, -h         print this help
`;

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
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) continue;
    }
    throw new RangeError('catalog: argv must not carry extra properties');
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
  const readMethod = (key: 'stdout' | 'stderr' | 'write'): ((...args: unknown[]) => unknown) => {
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
  const write = readMethod('write');
  return {
    stdout: (text: string) => {
      stdout.call(io, text);
    },
    stderr: (text: string) => {
      stderr.call(io, text);
    },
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
  let entry: string | undefined;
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
        safeIo.stdout(`${version}\n`);
        return 0;
      case '--json':
        json = true;
        break;
      case '--no-strict':
        strict = false;
        break;
      case '--map':
      case '--out':
      case '--tsconfig': {
        const value = safeArgv[i + 1];
        if (value === undefined || value === '' || value.startsWith('-')) {
          safeIo.stderr(`error: ${arg} requires a value\n${USAGE}`);
          return 1;
        }
        if (seenValueOptions.has(arg)) {
          safeIo.stderr(`error: duplicate option ${arg}\n${USAGE}`);
          return 1;
        }
        seenValueOptions.add(arg);
        i += 1;
        if (arg === '--map') mapName = value;
        else if (arg === '--out') out = value;
        else tsconfigPath = value;
        break;
      }
      default:
        if (arg.startsWith('-')) {
          safeIo.stderr(`error: unknown flag "${arg}"\n${USAGE}`);
          return 1;
        }
        if (entry !== undefined) {
          safeIo.stderr(`error: unexpected extra argument "${arg}"\n${USAGE}`);
          return 1;
        }
        entry = arg;
    }
  }
  if (entry === undefined) {
    safeIo.stderr(`error: missing entry file\n${USAGE}`);
    return 1;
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
        const detail = error instanceof Error ? `: ${error.message}` : '';
        safeIo.stderr(`error: cannot write output file "${out}"${detail}\n`);
        return 1;
      }
    } else {
      safeIo.stdout(text);
    }
    for (const warning of result.warnings) {
      safeIo.stderr(`warning: ${warning}\n`);
    }
    safeIo.stderr(`generated ${result.componentCount} component catalog entries from "${entry}" (map: ${mapName})\n`);
    return 0;
  } catch (error) {
    if (error instanceof CatalogGenerateError || error instanceof SchemaManifestError) {
      safeIo.stderr(`error: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

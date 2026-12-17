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

export function runCatalogCli(argv: string[], io: CatalogCliIo, version: string): number {
  let entry: string | undefined;
  let mapName = DEFAULT_MAP_NAME;
  let out: string | undefined;
  let json = false;
  let strict = true;
  let tsconfigPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case '--help':
      case '-h':
        io.stdout(USAGE);
        return 0;
      case '--version':
        io.stdout(`${version}\n`);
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
        const value = argv[i + 1];
        if (value === undefined || value === '' || value.startsWith('-')) {
          io.stderr(`error: ${arg} requires a value\n${USAGE}`);
          return 1;
        }
        i += 1;
        if (arg === '--map') mapName = value;
        else if (arg === '--out') out = value;
        else tsconfigPath = value;
        break;
      }
      default:
        if (arg.startsWith('--')) {
          io.stderr(`error: unknown flag "${arg}"\n${USAGE}`);
          return 1;
        }
        if (entry !== undefined) {
          io.stderr(`error: unexpected extra argument "${arg}"\n${USAGE}`);
          return 1;
        }
        entry = arg;
    }
  }
  if (entry === undefined) {
    io.stderr(`error: missing entry file\n${USAGE}`);
    return 1;
  }
  try {
    const result = generateCatalog({ entryPath: entry, mapName, strict, tsconfigPath });
    const text = json
      ? renderCatalogJson(result.catalog)
      : renderCatalogModule(result.catalog, { sourceLabel: entry, mapName });
    if (out !== undefined) {
      try {
        io.write(out, text);
      } catch (error) {
        const detail = error instanceof Error ? `: ${error.message}` : '';
        io.stderr(`error: cannot write output file "${out}"${detail}\n`);
        return 1;
      }
    } else {
      io.stdout(text);
    }
    for (const warning of result.warnings) {
      io.stderr(`warning: ${warning}\n`);
    }
    io.stderr(`generated ${result.componentCount} component catalog entries from "${entry}" (map: ${mapName})\n`);
    return 0;
  } catch (error) {
    if (error instanceof CatalogGenerateError || error instanceof SchemaManifestError) {
      io.stderr(`error: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

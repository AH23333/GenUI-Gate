import { auditExitCode } from '../../audit/src/analyze';
import type { AuditReport } from '../../audit/src/types';
import { captureSpecimen, captureSpecimenId } from './capture';
import type { CaptureIo, CaptureRequest, CaptureResult } from './capture';
import { buildManifest, buildSite, renderManifestJson } from './build';
import { errorMessage, isMissingFileError } from './io-errors';
import type { CorpusIo, CorpusRoots } from './load';
import { loadCorpus } from './load';
import type { CorpusSpecimen } from './types';

export const USAGE = `Usage: pnpm corpus <mode> [options]

GenUI corpus: open corpus of real agent-generated UI specs (A2UI protocol).
53 official A2UI specimens (referenced in place, never modified) plus
community contributions (strict provenance sidecars), audited by the
structural gate and published as per-specimen report pages.

Modes:
  list       List the corpus specimens (id, group, source, result, surfaces)
  validate   Integrity check: reload the corpus, rebuild the manifest, compare
             byte-for-byte with packages/corpus/manifest.json (exit 1 on
             drift; run "build" to refresh it)
  build      Write packages/corpus/manifest.json and the corpus site to
             packages/corpus/dist/ (manifest.json + index.html +
             specimens/<id>.html) - deterministic, byte-reproducible output
  capture <file> --name <n> --license <l> [--url <u>] [--captured-at <date>]
             [--group <g>] [--out <name>.json]
             File a raw agent-generated A2UI spec as a community specimen:
             writes it verbatim under packages/corpus/corpus/ plus its
             provenance sidecar, then reports the structural audit result
             (failures are corpus data too). Refuses id collisions and
             overwrites. Afterwards run "build" and commit the specimen,
             sidecar, and refreshed manifest.json together.

Options:
  --help     Show this help and exit
  --version  Print the CLI version and exit

Exit codes:
  0  requested mode completed
  1  usage error, corpus load failure (bad/missing sidecar...), manifest drift,
     or capture failure (unreadable input, bad name, id collision, overwrite)
`;

/** CliIo extends the loader seam with writes and process output. */
export interface CliIo extends CorpusIo {
  write(path: string, content: string): void;
  /** Atomically create a new file without replacing an existing path. */
  writeExclusive?(path: string, content: string): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliPaths {
  /** Committed manifest location: read by validate, written by build. */
  manifestPath: string;
  /** Site output root (dist/). */
  distDir: string;
}

const MODES = ['list', 'validate', 'build', 'capture'] as const;
type Mode = (typeof MODES)[number];

/** Strips all C0/C1 control characters and DEL from terminal output (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Sanitizes terminal output at the IO choke point, preserving only newlines for layout (PIT-008). Dynamic fields must be safeText-wrapped before interpolation so embedded newlines cannot forge lines. */
function safeTerminalOutput(value: string): string {
  return value.replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/g, '');
}

function snapshotCliArgv(args: string[]): string[] {
  let isArray = false;
  try {
    isArray = Array.isArray(args);
  } catch {
    isArray = false;
  }
  if (!isArray) throw new RangeError('corpus: args must be an array of own data strings');
  let length: number;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(args as object, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      throw new RangeError('corpus: args must be an array of own data strings');
    }
    length = descriptor.value;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('corpus: args must be an array of own data strings');
  }
  const snapshot: string[] = [];
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(args as object);
  } catch {
    throw new RangeError('corpus: args must be an array of own data strings');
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
    throw new RangeError('corpus: args must not carry extra properties');
  }
  if (indexCount !== length) {
    throw new RangeError('corpus: args must not be sparse (entries must be own data strings)');
  }
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(args as object, String(i));
    } catch {
      throw new RangeError('corpus: args entries must be own data strings');
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') {
      throw new RangeError('corpus: args entries must be own data strings');
    }
    snapshot.push(descriptor.value);
  }
  return snapshot;
}

function snapshotCliIoKeys(io: CliIo): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(io as object);
  } catch {
    throw new RangeError('corpus: io must be an object with own data methods');
  }
  const listed = new Set<string>();
  for (const key of keys) {
    if (typeof key === 'string') listed.add(key);
  }
  return listed;
}

function snapshotCliIo(io: CliIo): CliIo {
  if (io === null || typeof io !== 'object') {
    throw new RangeError('corpus: io must be an object with own data methods');
  }
  let isArrayIo = false;
  try {
    isArrayIo = Array.isArray(io);
  } catch {
    throw new RangeError('corpus: io must be an object with own data methods');
  }
  if (isArrayIo) {
    throw new RangeError('corpus: io must be an object with own data methods');
  }
  let ioProto: object | null;
  try {
    ioProto = Object.getPrototypeOf(io as object);
  } catch {
    throw new RangeError('corpus: io must be an object with own data methods');
  }
  if (ioProto !== Object.prototype && ioProto !== null) {
    throw new RangeError('corpus: io must be an object with own data methods');
  }
  const listedIoKeys = snapshotCliIoKeys(io);
  const readMethod = (key: keyof CliIo): ((...args: unknown[]) => unknown) => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(io as object, key);
    } catch {
      throw new RangeError(`corpus: io.${key} must be an own data function`);
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'function') {
      throw new RangeError(`corpus: io.${key} must be an own data function`);
    }
    return descriptor.value as (...args: unknown[]) => unknown;
  };
  const read = readMethod('read');
  const list = readMethod('list');
  const exists = readMethod('exists');
  const write = readMethod('write');
  let writeExclusive: ((...args: unknown[]) => unknown) | undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(io as object, 'writeExclusive');
    if (descriptor === undefined) {
      if (listedIoKeys.has('writeExclusive')) {
        throw new RangeError('corpus: io.writeExclusive must be an own data function');
      }
    } else {
      if (!('value' in descriptor) || typeof descriptor.value !== 'function') {
        throw new RangeError('corpus: io.writeExclusive must be an own data function');
      }
      writeExclusive = descriptor.value as (...args: unknown[]) => unknown;
    }
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('corpus: io.writeExclusive must be an own data function');
  }
  const stdout = readMethod('stdout');
  const stderr = readMethod('stderr');
  return {
    read: (path: string) => read.call(io, path) as string,
    list: (dir: string) => list.call(io, dir) as string[],
    exists: (path: string) => exists.call(io, path) as boolean,
    write: (path: string, content: string) => {
      write.call(io, path, content);
    },
    ...(writeExclusive !== undefined
      ? {
          writeExclusive: (path: string, content: string) => {
            writeExclusive!.call(io, path, content);
          },
        }
      : {}),
    stdout: (text: string) => {
      stdout.call(io, safeTerminalOutput(text));
    },
    stderr: (text: string) => {
      stderr.call(io, safeTerminalOutput(text));
    },
  };
}

function readOwnStringField(target: unknown, key: string, label: string): string {
  if (target === null || typeof target !== 'object') {
    throw new RangeError(`${label} must be an own data object`);
  }
  let isArrayTarget = false;
  try {
    isArrayTarget = Array.isArray(target);
  } catch {
    throw new RangeError(`${label} must be an own data object`);
  }
  if (isArrayTarget) {
    throw new RangeError(`${label} must be an own data object`);
  }
  let targetProto: object | null;
  try {
    targetProto = Object.getPrototypeOf(target as object);
  } catch {
    throw new RangeError(`${label} must be an own data object`);
  }
  if (targetProto !== Object.prototype && targetProto !== null) {
    throw new RangeError(`${label} must be an own data object`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data string`);
  }
  if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') {
    throw new RangeError(`${label}.${key} must be an own data string`);
  }
  if (descriptor.value.trim() === '') {
    throw new RangeError(`${label}.${key} must be a non-empty string`);
  }
  return descriptor.value;
}

function assertKnownCliConfigKeys(record: object, allowed: readonly string[], label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`${label} must be an own data object`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`);
    }
  }
}

const CLI_ROOT_KEYS = ['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'] as const;
const CLI_PATH_KEYS = ['manifestPath', 'distDir'] as const;

function snapshotCliRoots(roots: CorpusRoots): CorpusRoots {
  const snapshot = {
    officialRoot: readOwnStringField(roots, 'officialRoot', 'corpus: roots'),
    communityRoot: readOwnStringField(roots, 'communityRoot', 'corpus: roots'),
    officialDisplay: readOwnStringField(roots, 'officialDisplay', 'corpus: roots'),
    communityDisplay: readOwnStringField(roots, 'communityDisplay', 'corpus: roots'),
  };
  assertKnownCliConfigKeys(roots as object, CLI_ROOT_KEYS, 'corpus: roots');
  return snapshot;
}

function snapshotCliPaths(paths: CliPaths): CliPaths {
  const snapshot = {
    manifestPath: readOwnStringField(paths, 'manifestPath', 'corpus: paths'),
    distDir: readOwnStringField(paths, 'distDir', 'corpus: paths'),
  };
  assertKnownCliConfigKeys(paths as object, CLI_PATH_KEYS, 'corpus: paths');
  return snapshot;
}
export function runCorpusCli(
  io: CliIo,
  roots: CorpusRoots,
  paths: CliPaths,
  version: string,
  args: string[],
): number {

  const safeArgs = snapshotCliArgv(args);
  const safeIo = snapshotCliIo(io);
  const safeRoots = snapshotCliRoots(roots);
  const safePaths = snapshotCliPaths(paths);
  if (typeof version !== 'string') {
    throw new RangeError('corpus: version must be an own data string');
  }
  if (safeTerminalOutput(version).trim() === '') {
    throw new RangeError('corpus: version must be a non-empty string');
  }
  const argv = safeArgs;
  if (argv.some((arg) => arg === '')) {
    safeIo.stderr(`corpus: empty argument is not allowed\n\n${USAGE}`);
    return 1;
  }
  if (argv.length === 0) {
    safeIo.stderr(USAGE);
    return 1;
  }
  const mode = argv[0];
  if (mode === undefined) {
    safeIo.stderr(USAGE);
    return 1;
  }
  if (mode === '--help') {
    safeIo.stdout(USAGE);
    return 0;
  }
  if (mode === '--version') {
    safeIo.stdout(`${safeText(version)}\n`);
    return 0;
  }
  if (!(MODES as readonly string[]).includes(mode)) {
    safeIo.stderr(`corpus: unknown mode "${safeText(mode)}"\n\n${USAGE}`);
    return 1;
  }
  if (mode === 'capture') {
    return runCapture(safeIo, safeRoots, argv.slice(1));
  }
  if (argv.length > 1) {
    safeIo.stderr(`corpus: unexpected argument "${safeText(argv[1] ?? '')}"\n\n${USAGE}`);
    return 1;
  }

  let specimens: CorpusSpecimen[];
  try {
    specimens = loadCorpus(safeIo, safeRoots);
  } catch (error) {
    safeIo.stderr(`corpus: ${safeText(errorMessage(error))}\n`);
    return 1;
  }

  switch (mode as Exclude<Mode, 'capture'>) {
    case 'list':
      return runList(safeIo, specimens);
    case 'validate':
      return runValidate(safeIo, safePaths, specimens);
    case 'build':
      return runBuild(safeIo, safePaths, specimens);
  }
}

function runList(io: CliIo, specimens: readonly CorpusSpecimen[]): number {
  const lines: string[] = ['GenUI Gate corpus', ''];
  lines.push(`${'id'.padEnd(46)}${'group'.padEnd(14)}${'source'.padEnd(14)}${'result'.padEnd(7)}surfaces`);
  lines.push(`${'-'.repeat(46)}${'-'.repeat(14)}${'-'.repeat(14)}${'-'.repeat(7)}${'-'.repeat(8)}`);
  for (const specimen of specimens) {
    const pass = auditExitCode(specimen.report) === 0;
    lines.push(
      `${safeText(specimen.id).padEnd(46)}${safeText(specimen.group).padEnd(14)}${safeText(specimen.source.kind).padEnd(14)}${(pass ? 'PASS' : 'BLOCK').padEnd(7)}${specimen.report.surfaceCount}`,
    );
  }
  lines.push('');
  lines.push(`${specimens.length} specimen(s)`);
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

function runValidate(io: CliIo, paths: CliPaths, specimens: readonly CorpusSpecimen[]): number {
  const expected = renderManifestJson(buildManifest(specimens));
  let actual: string;
  try {
    actual = io.read(paths.manifestPath);
  } catch (error) {
    if (isMissingFileError(error)) {
      io.stderr(`corpus: manifest missing at ${safeText(paths.manifestPath)} - run "pnpm corpus build" to create it\n`);
    } else {
      io.stderr(
        `corpus: cannot read manifest at ${safeText(paths.manifestPath)} (${safeText(errorMessage(error))})\n`,
      );
    }
    return 1;
  }
  if (actual !== expected) {
    io.stderr(`corpus: manifest drift at ${safeText(paths.manifestPath)} - run "pnpm corpus build" to refresh it\n`);
    return 1;
  }
  io.stdout(`OK: manifest matches the loaded corpus (${specimens.length} specimen(s))\n`);
  return 0;
}

function runBuild(io: CliIo, paths: CliPaths, specimens: readonly CorpusSpecimen[]): number {
  try {
    io.write(paths.manifestPath, renderManifestJson(buildManifest(specimens)));
    const files = buildSite(specimens);
    for (const file of files) {
      io.write(`${paths.distDir}/${file.path}`, file.content);
    }
    io.stdout(`${specimens.length} specimen(s) -> manifest.json + ${files.length} site file(s) under ${safeText(paths.distDir)}\n`);
    return 0;
  } catch (error) {
    const detail = errorMessage(error);
    io.stderr(`corpus: cannot write build output: ${safeText(detail)}\n`);
    return 1;
  }
}

const CAPTURE_FLAGS = ['--name', '--license', '--url', '--captured-at', '--group', '--out'] as const;

type ParsedCapture =
  | {
      ok: true;
      file: string;
      out: string;
      name: string;
      license: string;
      url?: string;
      capturedAt?: string;
      group?: string;
    }
  | { ok: false; error: string };

/**
 * Strict capture flag parsing: one positional input file, known flags with
 * values, no duplicates, no unknown flags. `--out` defaults to the input
 * file's base name.
 */
function parseCaptureArgs(args: readonly string[]): ParsedCapture {
  let file: string | undefined;
  const values = new Map<string, string>();
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (arg === '') {
      return { ok: false, error: 'capture: empty argument is not allowed' };
    }
    if ((CAPTURE_FLAGS as readonly string[]).includes(arg)) {
      const value = args[i + 1];
      if (value === undefined || value === '' || value.startsWith('-')) {
        return { ok: false, error: `capture: missing value for ${arg}` };
      }
      if (values.has(arg)) {
        return { ok: false, error: `capture: duplicate flag ${arg}` };
      }
      values.set(arg, value);
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `capture: unknown flag "${arg}"` };
    }
    if (file !== undefined) {
      return { ok: false, error: `capture: unexpected argument "${arg}" (one input file only)` };
    }
    file = arg;
    i += 1;
  }
  if (file === undefined) {
    return { ok: false, error: 'capture: missing input file (the raw agent output to file as a specimen)' };
  }
  const name = values.get('--name');
  if (name === undefined) {
    return { ok: false, error: 'capture: missing --name (provenance is required)' };
  }
  const license = values.get('--license');
  if (license === undefined) {
    return { ok: false, error: 'capture: missing --license (provenance is required)' };
  }
  return {
    ok: true,
    file,
    out: values.get('--out') ?? baseName(file),
    name,
    license,
    url: values.get('--url'),
    capturedAt: values.get('--captured-at'),
    group: values.get('--group'),
  };
}

function baseName(path: string): string {
  const segments = path.replace(/\\/g, '/').split('/');
  return segments.pop() ?? path;
}

/** One-line structural verdict for capture output ("failures are corpus data too"). */
function describeCaptureResult(report: AuditReport): string {
  if (report.parseError) {
    return `BLOCK (parse error; ${report.surfaceCount} surface(s))`;
  }
  const verdict = auditExitCode(report) === 0 ? 'PASS' : 'BLOCK';
  const blocked = report.blockedSurfaceCount === 0 ? '' : `, ${report.blockedSurfaceCount} blocked`;
  return `${verdict} (${report.surfaceCount} surface(s)${blocked}, ${report.totalComponents} component(s))`;
}

function runCapture(io: CliIo, roots: CorpusRoots, args: readonly string[]): number {
  const parsed = parseCaptureArgs(args);
  if (!parsed.ok) {
    io.stderr(`corpus: ${safeText(parsed.error)}\n\n${USAGE}`);
    return 1;
  }
  const writeExclusive = io.writeExclusive;
  if (writeExclusive === undefined) {
    io.stderr('corpus: capture requires io.writeExclusive for safe new-file creation\n');
    return 1;
  }
  let raw: string;
  try {
    raw = io.read(parsed.file);
  } catch {
    io.stderr(`corpus: cannot read capture input ${safeText(parsed.file)}\n`);
    return 1;
  }
  let specimens: CorpusSpecimen[];
  try {
    specimens = loadCorpus(io, roots);
  } catch (error) {
    io.stderr(
      `corpus: the current corpus does not load (${
        safeText(errorMessage(error))
      }); fix it before capturing\n`,
    );
    return 1;
  }
  let id: string;
  try {
    id = captureSpecimenId({ file: parsed.out, group: parsed.group });
  } catch (error) {
    io.stderr(`corpus: ${safeText(errorMessage(error))}\n`);
    return 1;
  }
  if (specimens.some((specimen) => specimen.id === id)) {
    io.stderr(
      `corpus: specimen id "${safeText(id)}" already exists in the corpus; pick another --out name or --group\n`,
    );
    return 1;
  }
  const request: CaptureRequest = {
    raw,
    file: parsed.out,
    group: parsed.group,
    name: parsed.name,
    license: parsed.license,
    url: parsed.url,
    capturedAt: parsed.capturedAt,
  };
  let result: CaptureResult;
  try {
    const captureIo: CaptureIo = {
      read: io.read,
      list: io.list,
      exists: io.exists,
      writeExclusive,
    };
    result = captureSpecimen(captureIo, roots, request);
  } catch (error) {
    io.stderr(`corpus: ${safeText(errorMessage(error))}\n`);
    return 1;
  }
  const group = parsed.group ?? 'community';
  const lines: string[] = ['GenUI Gate corpus capture', ''];
  lines.push(`  id:      ${safeText(result.id)}`);
  lines.push(`  group:   ${safeText(group)}`);
  lines.push(`  result:  ${describeCaptureResult(result.report)}`);
  lines.push(`  wrote:   ${safeText(result.specimenPath)}`);
  lines.push(`           ${safeText(result.sidecarPath)}`);
  lines.push('');
  lines.push('next: pnpm corpus build && pnpm corpus validate');
  lines.push('      commit the specimen + sidecar + refreshed manifest.json together');
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

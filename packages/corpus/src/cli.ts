import { auditExitCode } from '../../audit/src/analyze';
import { buildManifest, buildSite, renderManifestJson } from './build';
import type { CorpusIo, CorpusRoots } from './load';
import { loadCorpus } from './load';
import type { CorpusSpecimen } from './types';

export const USAGE = `Usage: pnpm corpus <mode>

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

Options:
  --help     Show this help and exit
  --version  Print the CLI version and exit

Exit codes:
  0  requested mode completed
  1  usage error, corpus load failure (bad/missing sidecar...), or manifest drift
`;

/** CliIo extends the loader seam with writes and process output. */
export interface CliIo extends CorpusIo {
  write(path: string, content: string): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliPaths {
  /** Committed manifest location: read by validate, written by build. */
  manifestPath: string;
  /** Site output root (dist/). */
  distDir: string;
}

const MODES = ['list', 'validate', 'build'] as const;
type Mode = (typeof MODES)[number];

export function runCorpusCli(
  io: CliIo,
  roots: CorpusRoots,
  paths: CliPaths,
  version: string,
  args: string[],
): number {
  const argv = args.filter((arg) => arg !== '');
  if (argv.length === 0) {
    io.stderr(USAGE);
    return 1;
  }
  const mode = argv[0];
  if (mode === undefined) {
    io.stderr(USAGE);
    return 1;
  }
  if (mode === '--help') {
    io.stdout(USAGE);
    return 0;
  }
  if (mode === '--version') {
    io.stdout(`${version}\n`);
    return 0;
  }
  if (!(MODES as readonly string[]).includes(mode)) {
    io.stderr(`corpus: unknown mode "${mode}"\n\n${USAGE}`);
    return 1;
  }
  if (argv.length > 1) {
    io.stderr(`corpus: unexpected argument "${argv[1] ?? ''}"\n\n${USAGE}`);
    return 1;
  }

  let specimens: CorpusSpecimen[];
  try {
    specimens = loadCorpus(io, roots);
  } catch (error) {
    io.stderr(`corpus: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  switch (mode as Mode) {
    case 'list':
      return runList(io, specimens);
    case 'validate':
      return runValidate(io, paths, specimens);
    case 'build':
      return runBuild(io, paths, specimens);
  }
}

function runList(io: CliIo, specimens: readonly CorpusSpecimen[]): number {
  const lines: string[] = ['GenUI Gate corpus', ''];
  lines.push(`${'id'.padEnd(46)}${'group'.padEnd(14)}${'source'.padEnd(14)}${'result'.padEnd(7)}surfaces`);
  lines.push(`${'-'.repeat(46)}${'-'.repeat(14)}${'-'.repeat(14)}${'-'.repeat(7)}${'-'.repeat(8)}`);
  for (const specimen of specimens) {
    const pass = auditExitCode(specimen.report) === 0;
    lines.push(
      `${specimen.id.padEnd(46)}${specimen.group.padEnd(14)}${specimen.source.kind.padEnd(14)}${(pass ? 'PASS' : 'BLOCK').padEnd(7)}${specimen.report.surfaceCount}`,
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
  } catch {
    io.stderr(`corpus: manifest missing at ${paths.manifestPath} - run "pnpm corpus build" to create it\n`);
    return 1;
  }
  if (actual !== expected) {
    io.stderr(`corpus: manifest drift at ${paths.manifestPath} - run "pnpm corpus build" to refresh it\n`);
    return 1;
  }
  io.stdout(`OK: manifest matches the loaded corpus (${specimens.length} specimen(s))\n`);
  return 0;
}

function runBuild(io: CliIo, paths: CliPaths, specimens: readonly CorpusSpecimen[]): number {
  io.write(paths.manifestPath, renderManifestJson(buildManifest(specimens)));
  const files = buildSite(specimens);
  for (const file of files) {
    io.write(`${paths.distDir}/${file.path}`, file.content);
  }
  io.stdout(`${specimens.length} specimen(s) -> manifest.json + ${files.length} site file(s) under ${paths.distDir}\n`);
  return 0;
}

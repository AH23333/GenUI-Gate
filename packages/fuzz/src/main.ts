/**
 * CLI entry for the continuous fuzz harness.
 *
 *   pnpm fuzz [--target <name>] [--iterations N] [--seconds S] [--seed <hex>]
 *            [--no-artifacts] [--list]
 *
 * Defaults: all targets, 2000 iterations / 30s budget per target (whichever
 * hits first), random seed, artifacts into packages/fuzz/artifacts/.
 * Exit 0 = no findings, 2 = findings (artifacts persisted), 1 = usage error.
 */

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadCorpusTexts } from './corpus';
import { runAllTargets } from './runner';
import { FUZZ_TARGETS } from './targets';

interface CliOptions {
  targetName?: string;
  iterations: number;
  seconds: number;
  seed?: string;
  list: boolean;
  noArtifacts: boolean;
}

const USAGE = `usage: pnpm fuzz [--target <name>] [--iterations N] [--seconds S] [--seed <hex>] [--no-artifacts] [--list]

  --target <name>     fuzz a single target (see --list); default: all
  --iterations N      iteration cap per target (default 2000)
  --seconds S         wall-clock budget per target in seconds (default 30)
  --seed <hex>        deterministic seed; a printed seed reproduces its run exactly
  --no-artifacts      do not persist finding artifacts
  --list              list targets and exit
`;

/** Strips all C0/C1 control characters and DEL from terminal output (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    iterations: 2000,
    seconds: 30,
    list: false,
    noArtifacts: false,
  };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (
      arg === '--list' ||
      arg === '--no-artifacts' ||
      arg === '--target' ||
      arg === '--iterations' ||
      arg === '--seconds' ||
      arg === '--seed'
    ) {
      if (seen.has(arg)) {
        process.stderr.write(`duplicate option: ${safeText(arg)}\n${USAGE}`);
        process.exit(1);
      }
      seen.add(arg);
    }
    if (arg === '--list') {
      options.list = true;
    } else if (arg === '--no-artifacts') {
      options.noArtifacts = true;
    } else if (arg === '--target' || arg === '--iterations' || arg === '--seconds' || arg === '--seed') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--') || value.trim() === '') {
        process.stderr.write(`missing value for ${arg}\n${USAGE}`);
        process.exit(1);
      }
      if (arg === '--target') options.targetName = value;
      else if (arg === '--iterations') options.iterations = Number(value);
      else if (arg === '--seconds') options.seconds = Number(value);
      else options.seed = value;
    } else {
      process.stderr.write(`unknown argument: ${safeText(arg)}\n${USAGE}`);
      process.exit(1);
    }
  }
  if (!Number.isSafeInteger(options.iterations) || options.iterations < 0) {
    process.stderr.write(`--iterations must be a non-negative safe integer\n${USAGE}`);
    process.exit(1);
  }
  if (!Number.isFinite(options.seconds) || options.seconds <= 0) {
    process.stderr.write(`--seconds must be a positive number\n${USAGE}`);
    process.exit(1);
  }
  const timeBudgetMs = Math.round(options.seconds * 1000);
  // Sub-millisecond budgets round to 0ms (which would exit before the first
  // iteration) and oversized budgets exceed the safe integer range accepted by
  // the runner; both must be usage errors instead of an uncaught RangeError.
  if (!Number.isSafeInteger(timeBudgetMs)) {
    process.stderr.write(`--seconds must round to a safe integer millisecond budget\n${USAGE}`);
    process.exit(1);
  }
  if (timeBudgetMs < 1) {
    process.stderr.write(`--seconds must round to at least 1ms\n${USAGE}`);
    process.exit(1);
  }
  return options;
}

function main(): void {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.list) {
    for (const target of FUZZ_TARGETS) {
      process.stdout.write(`${target.name.padEnd(18)} [${target.input}] ${target.description}\n`);
    }
    return;
  }
  let targets = FUZZ_TARGETS;
  if (cli.targetName !== undefined) {
    const match = FUZZ_TARGETS.find((target) => target.name === cli.targetName);
    if (match === undefined) {
      process.stderr.write(`unknown target: ${safeText(cli.targetName)} (see --list)\n`);
      process.exit(1);
    }
    targets = [match];
  }
  const seed = cli.seed ?? randomBytes(8).toString('hex');
  const artifactDir = cli.noArtifacts
    ? undefined
    : fileURLToPath(new URL('../artifacts', import.meta.url));

  process.stdout.write(
    `fuzzing ${targets.length} target(s) | seed ${safeText(seed)} | ${cli.iterations} iterations / ${cli.seconds}s budget per target\n`,
  );

  const results = runAllTargets(
    targets,
    {
      seed,
      iterations: cli.iterations,
      timeBudgetMs: Math.round(cli.seconds * 1000),
      corpusTexts: loadCorpusTexts(),
      artifactDir,
    },
    (result) => {
      process.stdout.write(
        `  ${result.target.padEnd(18)} ${String(result.iterations).padStart(5)} iterations in ${result.elapsedMs}ms, findings: ${result.findings.length}\n`,
      );
    },
  );

  const totalFindings = results.reduce((sum, result) => sum + result.findings.length, 0);
  if (totalFindings > 0) {
    process.stdout.write(`\n${totalFindings} finding(s) (repro: --seed ${safeText(seed)} --target <name>, index below):\n`);
    for (const result of results) {
      for (const finding of result.findings.slice(0, 5)) {
        process.stdout.write(
          `  [${finding.kind}] ${safeText(finding.target)} #${finding.index} ${safeText(finding.errorName)}: ${safeText(finding.message)}\n`,
        );
      }
      if (result.findings.length > 5) {
        process.stdout.write(`  ... and ${result.findings.length - 5} more (see artifacts)\n`);
      }
    }
    if (artifactDir !== undefined) {
      process.stdout.write(`artifacts: ${artifactDir}\n`);
    }
    process.exit(2);
  }
  process.stdout.write('no findings\n');
}

main();

import { CORPUS } from './corpus';
import { profileOf, scoreCorpus } from './score';
import type { BenchReport, BenchTask, TaskScore } from './types';

export const USAGE = `Usage: pnpm genui-bench <mode> [options]

GenUI-Bench: deterministic repair-track benchmark for agent-generated UI.
Re-audits repaired A2UI specs with the live gate (21-rule merged policy).

Modes:
  --list           List the corpus tasks (id, category, expected rules, verdict)
  --self-test      Verify corpus integrity: re-audit every seed and reference
                   repair, check that labels are exact (exit 1 on drift)
  --dir <dir>      Score submissions from <dir>/<task-id>.json|.jsonl|.txt
                    (missing files are reported as missing, not scored)

Multi-round submissions (repair iteration under gate feedback):
  Round files are read as <dir>/<task-id>.r<n>.json|.jsonl|.txt, e.g.
  repair-a11y-field-label.r1.json, repair-a11y-field-label.r2.json.
  Round 1 may also be a plain <task-id>.json (back-compat with single-round
  runs). Rounds must be contiguous from 1; the first missing round ends the
  series. The FINAL round is the task's score; the report additionally
  aggregates first-round passes and median rounds-to-pass.

Options:
  --json           With --dir: print the full report as JSON
  --help           Show this help and exit
  --version        Print the CLI version and exit

Exit codes:
  0  requested mode completed (failed submissions still exit 0: the report is
      the measurement, not a gate)
  1  usage error, or --self-test corpus drift
`;

export interface CliIo {
  /** Reads a file; throws when unreadable (missing, permission, directory...). */
  read(path: string): string;
  stdout(text: string): void;
  stderr(text: string): void;
}

const SUBMISSION_EXTENSIONS = ['.json', '.jsonl', '.txt'] as const;

type Mode = 'list' | 'self-test' | 'dir';

function idsEqual(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  return sortedActual.every((id, index) => id === sortedExpected[index]);
}

function runList(io: CliIo, tasks: readonly BenchTask[]): number {
  const lines: string[] = ['GenUI-Bench repair-track corpus', ''];
  lines.push(`${'task'.padEnd(36)}${'category'.padEnd(13)}${'verdict'.padEnd(9)}rules`);
  lines.push(`${'-'.repeat(36)}${'-'.repeat(13)}${'-'.repeat(7)}${'-'.repeat(20)}`);
  for (const task of tasks) {
    lines.push(
      `${task.id.padEnd(36)}${task.category.padEnd(13)}${task.expectedVerdict.padEnd(9)}${task.expectedRuleIds.join(',')}`,
    );
  }
  lines.push('');
  lines.push(`${tasks.length} task(s)`);
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

function runSelfTest(io: CliIo, tasks: readonly BenchTask[]): number {
  const lines: string[] = [];
  const failures: string[] = [];
  for (const task of tasks) {
    const seed = profileOf(task.seedSpec);
    const repair = profileOf(task.referenceRepair);
    const problems: string[] = [];
    if (seed.parseError || seed.surfaceCount === 0) {
      problems.push('seed spec does not audit to a live surface');
    }
    if (!idsEqual(seed.ruleIds, task.expectedRuleIds)) {
      problems.push(`seed ruleIds [${seed.ruleIds.join(',')}] != label [${task.expectedRuleIds.join(',')}]`);
    }
    if (seed.verdict !== task.expectedVerdict) {
      problems.push(`seed verdict ${seed.verdict} != label ${task.expectedVerdict}`);
    }
    if (repair.parseError || repair.surfaceCount === 0) {
      problems.push('reference repair does not audit to a live surface');
    }
    if (repair.ruleIds.length !== 0) {
      problems.push(`reference repair still hits [${repair.ruleIds.join(',')}]`);
    }
    if (repair.verdict !== 'pass') {
      problems.push(`reference repair verdict ${repair.verdict} != pass`);
    }
    if (problems.length === 0) {
      lines.push(`ok    ${task.id}`);
    } else {
      failures.push(task.id);
      lines.push(`FAIL  ${task.id}`);
      for (const problem of problems) {
        lines.push(`      - ${problem}`);
      }
    }
  }
  lines.push('');
  if (failures.length === 0) {
    lines.push(
      `self-test: ${tasks.length}/${tasks.length} task(s) verified (seed labels exact, reference repairs clean)`,
    );
    io.stdout(`${lines.join('\n')}\n`);
    return 0;
  }
  lines.push(`self-test: ${failures.length}/${tasks.length} task(s) failed: ${failures.join(', ')}`);
  io.stdout(`${lines.join('\n')}\n`);
  return 1;
}

function readSpecFile(io: CliIo, baseName: string): string | undefined {
  for (const ext of SUBMISSION_EXTENSIONS) {
    try {
      return io.read(`${baseName}${ext}`);
    } catch {
      // extension not present, try the next one
    }
  }
  return undefined;
}

/**
 * 读取一个任务的完整提交序列：
 * 轮次文件 `<taskId>.r<n><ext>`（n 从 1 起连续），第 1 轮可回退到普通 `<taskId><ext>`。
 * 第一个缺失轮次即截断；一个文件都没有 → undefined（missing）。
 */
function readSubmissionSeries(io: CliIo, dir: string, taskId: string): string[] | undefined {
  const rounds: string[] = [];
  for (let round = 1; ; round++) {
    let content = readSpecFile(io, `${dir}/${taskId}.r${round}`);
    if (content === undefined && round === 1) {
      content = readSpecFile(io, `${dir}/${taskId}`);
    }
    if (content === undefined) {
      break;
    }
    rounds.push(content);
  }
  return rounds.length === 0 ? undefined : rounds;
}

function renderResultLine(result: TaskScore): string {
  const head = `${result.taskId.padEnd(34)}  ${result.category.padEnd(13)}  `;
  if (result.status === 'missing' || result.score === undefined) {
    return `${head}MISSING`;
  }
  const score = result.score;
  const series = result.series;
  const roundsTag =
    series !== undefined ? ` (r${series.roundsToPass ?? '-'}/${series.rounds.length})` : '';
  if (score.passed) {
    return `${head}PASS${roundsTag}`;
  }
  const reasons: string[] = [];
  if (score.parseError) {
    reasons.push('parse error');
  }
  if (score.remainingRuleIds.length > 0) {
    reasons.push(`remaining: ${score.remainingRuleIds.join(',')}`);
  }
  if (score.introducedRuleIds.length > 0) {
    reasons.push(`introduced: ${score.introducedRuleIds.join(',')}`);
  }
  if (!score.parseError && score.verdictAfter !== 'pass') {
    reasons.push(`verdict: ${score.verdictAfter}`);
  }
  if (series !== undefined) {
    reasons.push(`${series.rounds.length} round(s)`);
  }
  return `${head}FAIL (${reasons.join('; ')})`;
}

function renderReport(report: BenchReport): string {
  const lines: string[] = [];
  lines.push(
    `GenUI-Bench repair track — policy ${report.policyHash} (${report.ruleCount} rules)`,
  );
  lines.push('');
  lines.push(`${'task'.padEnd(36)}${'category'.padEnd(15)}result`);
  lines.push(`${'-'.repeat(36)}${'-'.repeat(15)}${'-'.repeat(30)}`);
  for (const result of report.results) {
    lines.push(renderResultLine(result));
  }
  lines.push('');
  lines.push('category       scored  passed  missing  regressions');
  lines.push('-------------  ------  ------  -------  -----------');
  for (const category of report.categories) {
    lines.push(
      `${category.category.padEnd(13)}  ${String(category.scored).padStart(6)}  ${String(category.passed).padStart(6)}  ${String(category.total - category.scored).padStart(7)}  ${String(category.regressions).padStart(11)}`,
    );
  }
  lines.push('');
  const score = report.overallScore === null ? 'n/a' : report.overallScore.toFixed(4);
  lines.push(
    `overall: ${report.tasksPassed}/${report.tasksScored} scored passed (score ${score}), ${report.tasksMissing} missing, ${report.regressions} regression(s)`,
  );
  if (report.tasksMultiRound > 0) {
    const medianRounds =
      report.medianRoundsToPass === null ? 'n/a' : String(report.medianRoundsToPass);
    lines.push(
      `multi-round: ${report.tasksMultiRound} multi-round task(s), first-round pass ${report.firstRoundPassed}/${report.tasksScored}, median rounds-to-pass ${medianRounds}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function runDir(io: CliIo, tasks: readonly BenchTask[], dir: string, json: boolean): number {
  const submissions = new Map<string, readonly string[]>();
  for (const task of tasks) {
    const rounds = readSubmissionSeries(io, dir, task.id);
    if (rounds !== undefined) {
      submissions.set(task.id, rounds);
    }
  }
  const report = scoreCorpus(tasks, submissions);
  io.stdout(json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
  return 0;
}

/** Pure CLI core: parses argv, runs the requested mode, returns the process exit code. */
export function runBenchCli(
  argv: string[],
  io: CliIo,
  version: string,
  tasks: readonly BenchTask[] = CORPUS,
): number {
  let mode: Mode | undefined;
  let dir = '';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === '--version') {
      io.stdout(`${version}\n`);
      return 0;
    }
    if (arg === '--list' || arg === '--self-test') {
      if (mode !== undefined) {
        io.stderr(`genui-bench: only one mode flag is allowed (already saw "--${mode}")\n`);
        return 1;
      }
      mode = arg === '--list' ? 'list' : 'self-test';
    } else if (arg === '--dir') {
      if (mode !== undefined) {
        io.stderr(`genui-bench: only one mode flag is allowed (already saw "--${mode}")\n`);
        return 1;
      }
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('-')) {
        io.stderr('genui-bench: --dir requires a directory path\n');
        return 1;
      }
      mode = 'dir';
      dir = value;
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else {
      io.stderr(`genui-bench: unknown option "${arg}"\n\n${USAGE}`);
      return 1;
    }
  }
  if (json && mode !== 'dir') {
    io.stderr('genui-bench: --json is only valid together with --dir\n');
    return 1;
  }
  if (mode === undefined) {
    io.stderr(USAGE);
    return 1;
  }
  if (mode === 'list') {
    return runList(io, tasks);
  }
  if (mode === 'self-test') {
    return runSelfTest(io, tasks);
  }
  return runDir(io, tasks, dir, json);
}

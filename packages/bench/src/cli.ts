import { CATEGORY_ORDER, CORPUS } from './corpus';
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

/** Strips all C0/C1 control characters and DEL from terminal output (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Sanitizes terminal output at the IO choke point, preserving only newlines for layout (PIT-008). Dynamic fields must be safeText-wrapped before interpolation so embedded newlines cannot forge lines. */
function safeTerminalOutput(value: string): string {
  return value.replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/g, '');
}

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
      `${safeText(task.id).padEnd(36)}${safeText(task.category).padEnd(13)}${safeText(task.expectedVerdict).padEnd(9)}${task.expectedRuleIds.map(safeText).join(',')}`,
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
      problems.push(`seed ruleIds [${seed.ruleIds.map(safeText).join(',')}] != label [${task.expectedRuleIds.map(safeText).join(',')}]`);
    }
    if (seed.verdict !== task.expectedVerdict) {
      problems.push(`seed verdict ${seed.verdict} != label ${task.expectedVerdict}`);
    }
    if (repair.parseError || repair.surfaceCount === 0) {
      problems.push('reference repair does not audit to a live surface');
    }
    if (repair.ruleIds.length !== 0) {
      problems.push(`reference repair still hits [${repair.ruleIds.map(safeText).join(',')}]`);
    }
    if (repair.verdict !== 'pass') {
      problems.push(`reference repair verdict ${repair.verdict} != pass`);
    }
    if (problems.length === 0) {
      lines.push(`ok    ${safeText(task.id)}`);
    } else {
      failures.push(safeText(task.id));
      lines.push(`FAIL  ${safeText(task.id)}`);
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

function isMissingFileError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  let code: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    if (descriptor !== undefined && 'value' in descriptor) code = descriptor.value;
  } catch {
    return false;
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  let message: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'message');
    if (descriptor !== undefined && 'value' in descriptor) message = descriptor.value;
  } catch {
    return false;
  }
  return typeof message === 'string' && /^(?:ENOENT|ENOTDIR)\b/.test(message);
}

function readSpecFile(io: CliIo, baseName: string): string | undefined {
  for (const ext of SUBMISSION_EXTENSIONS) {
    try {
      return io.read(`${baseName}${ext}`);
    } catch (error) {
      // Only a missing extension means "try the next one". Permission and I/O
      // failures must surface instead of silently scoring a lower-priority file.
      if (!isMissingFileError(error)) throw error;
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
  const head = `${safeText(result.taskId).padEnd(34)}  ${safeText(result.category).padEnd(13)}  `;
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
    reasons.push(`remaining: ${score.remainingRuleIds.map(safeText).join(',')}`);
  }
  if (score.introducedRuleIds.length > 0) {
    reasons.push(`introduced: ${score.introducedRuleIds.map(safeText).join(',')}`);
  }
  if (!score.parseError && score.verdictAfter !== 'pass') {
    reasons.push(`verdict: ${safeText(score.verdictAfter)}`);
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
      `${safeText(category.category).padEnd(13)}  ${String(category.scored).padStart(6)}  ${String(category.passed).padStart(6)}  ${String(category.total - category.scored).padStart(7)}  ${String(category.regressions).padStart(11)}`,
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

function readOwnDataField(target: unknown, key: string, label: string): unknown {
  if (target === null || typeof target !== 'object') {
    throw new RangeError(`${label} must be an own data object`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function snapshotBenchArgv(argv: string[]): string[] {
  let isArray = false;
  try {
    isArray = Array.isArray(argv);
  } catch {
    isArray = false;
  }
  if (!isArray) throw new RangeError('bench: argv must be an array of own data strings');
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
      throw new RangeError('bench: argv must be an array of own data strings');
    }
    length = descriptor.value;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('bench: argv must be an array of own data strings');
  }
  const snapshot: string[] = [];
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(argv as object);
  } catch {
    throw new RangeError('bench: argv must be an array of own data strings');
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
    throw new RangeError('bench: argv must not carry extra properties');
  }
  if (indexCount !== length) {
    throw new RangeError('bench: argv must not be sparse (entries must be own data strings)');
  }
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(argv as object, String(i));
    } catch {
      throw new RangeError('bench: argv entries must be own data strings');
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') {
      throw new RangeError('bench: argv entries must be own data strings');
    }
    snapshot.push(descriptor.value);
  }
  return snapshot;
}

function snapshotBenchIo(io: CliIo): CliIo {
  if (io === null || typeof io !== 'object') {
    throw new RangeError('bench: io must be an object with own data methods');
  }
  let isArrayIo = false;
  try {
    isArrayIo = Array.isArray(io);
  } catch {
    throw new RangeError('bench: io must be an object with own data methods');
  }
  if (isArrayIo) {
    throw new RangeError('bench: io must be an object with own data methods');
  }
  const readMethod = (key: 'read' | 'stdout' | 'stderr'): ((...args: unknown[]) => unknown) => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(io as object, key);
    } catch {
      throw new RangeError(`bench: io.${key} must be an own data function`);
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'function') {
      throw new RangeError(`bench: io.${key} must be an own data function`);
    }
    return descriptor.value as (...args: unknown[]) => unknown;
  };
  const read = readMethod('read');
  const stdout = readMethod('stdout');
  const stderr = readMethod('stderr');
  let ioProto: object | null;
  try {
    ioProto = Object.getPrototypeOf(io);
  } catch {
    throw new RangeError('bench: io must be an object');
  }
  if (ioProto !== Object.prototype && ioProto !== null) {
    throw new RangeError('bench: io must be a plain object');
  }
  return {
    read: (path: string) => read.call(io, path) as string,
    stdout: (text: string) => {
      stdout.call(io, safeTerminalOutput(text));
    },
    stderr: (text: string) => {
      stderr.call(io, safeTerminalOutput(text));
    },
  };
}

function assertOnlyArrayIndexes(value: object, length: number, label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError(`${label} must not carry extra properties`);
  }
  if (indexCount !== length) {
    throw new RangeError(`${label} must not be sparse (entries must be own data values)`);
  }
}

function snapshotBenchTasks(tasks: readonly BenchTask[]): BenchTask[] {
  let isArray = false;
  try {
    isArray = Array.isArray(tasks);
  } catch {
    isArray = false;
  }
  if (!isArray) throw new RangeError('bench: tasks must be an array of own data objects');
  let length: number;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(tasks as object, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      throw new RangeError('bench: tasks must be an array of own data objects');
    }
    length = descriptor.value;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError('bench: tasks must be an array of own data objects');
  }
  assertOnlyArrayIndexes(tasks as object, length, 'bench: tasks');
  const snapshot: BenchTask[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(tasks as object, String(i));
    } catch {
      throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    }
    const raw = descriptor.value;
    if (raw === null || typeof raw !== 'object') {
      throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    }
    let rawIsArray = false;
    try {
      rawIsArray = Array.isArray(raw);
    } catch {
      throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    }
    if (rawIsArray) throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    let rawProto: object | null;
    try {
      rawProto = Object.getPrototypeOf(raw);
    } catch {
      throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    }
    if (rawProto !== Object.prototype && rawProto !== null) {
      throw new RangeError(`bench: tasks[${i}] must be a plain object`);
    }
    let rawKeys: (string | symbol)[];
    try {
      rawKeys = Reflect.ownKeys(raw);
    } catch {
      throw new RangeError(`bench: tasks[${i}] must be an own data object`);
    }
    const knownKeys = ['id', 'category', 'prompt', 'seedSpec', 'expectedRuleIds', 'expectedVerdict', 'referenceRepair'];
    for (const key of rawKeys) {
      // A misspelled key (expectedRuleId) used to be dropped by --list/--self-test
      // even though --dir rejects it through scoreCorpus. Symbol-keyed fields are
      // not JSON object keys either and must fail closed the same way.
      if (typeof key !== 'string' || !knownKeys.includes(key)) {
        throw new RangeError(
          `bench: tasks[${i}] has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`,
        );
      }
    }
    const stringField = (key: string): string => {
      const value = readOwnDataField(raw, key, `bench: tasks[${i}]`);
      if (typeof value !== 'string') {
        throw new RangeError(`bench: tasks[${i}].${key} must be an own data string`);
      }
      return value;
    };
    const nonBlankStringField = (key: string): string => {
      const value = stringField(key);
      if (value.trim() === '') {
        throw new RangeError(`bench: tasks[${i}].${key} must be a non-empty string`);
      }
      return value;
    };
    const rulesRead = readOwnDataField(raw, 'expectedRuleIds', `bench: tasks[${i}]`);
    let rulesIsArray = false;
    try {
      rulesIsArray = Array.isArray(rulesRead);
    } catch {
      rulesIsArray = false;
    }
    if (!rulesIsArray) {
      throw new RangeError(`bench: tasks[${i}].expectedRuleIds must be an array of own data strings`);
    }
    let rulesLength: number;
    try {
      const rulesLengthDescriptor = Object.getOwnPropertyDescriptor(rulesRead as object, 'length');
      if (
        rulesLengthDescriptor === undefined ||
        !('value' in rulesLengthDescriptor) ||
        typeof rulesLengthDescriptor.value !== 'number' ||
        !Number.isSafeInteger(rulesLengthDescriptor.value) ||
        rulesLengthDescriptor.value < 0
      ) {
        throw new RangeError(`bench: tasks[${i}].expectedRuleIds must be an array of own data strings`);
      }
      rulesLength = rulesLengthDescriptor.value;
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new RangeError(`bench: tasks[${i}].expectedRuleIds must be an array of own data strings`);
    }
    assertOnlyArrayIndexes(rulesRead as object, rulesLength, `bench: tasks[${i}].expectedRuleIds`);
    const expectedRuleIds: string[] = [];
    for (let j = 0; j < rulesLength; j++) {
      let rulesDescriptor: PropertyDescriptor | undefined;
      try {
        rulesDescriptor = Object.getOwnPropertyDescriptor(rulesRead as object, String(j));
      } catch {
        throw new RangeError(`bench: tasks[${i}].expectedRuleIds entries must be own data strings`);
      }
      if (rulesDescriptor === undefined || !('value' in rulesDescriptor) || typeof rulesDescriptor.value !== 'string') {
        throw new RangeError(`bench: tasks[${i}].expectedRuleIds entries must be own data strings`);
      }
      if (rulesDescriptor.value.trim() === '') {
        throw new RangeError(`bench: tasks[${i}].expectedRuleIds entries must be non-empty strings`);
      }
      expectedRuleIds.push(rulesDescriptor.value);
    }
    if (new Set(expectedRuleIds).size !== expectedRuleIds.length) {
      throw new RangeError(`bench: tasks[${i}].expectedRuleIds must not contain duplicate rule ids`);
    }
    const id = stringField('id');
    if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
      throw new RangeError(`bench: tasks[${i}].id must be a safe file-name segment`);
    }
    if (seenIds.has(id)) {
      throw new RangeError(`duplicate bench task id "${id}"`);
    }
    seenIds.add(id);
    const category = stringField('category');
    if (!(CATEGORY_ORDER as readonly string[]).includes(category)) {
      throw new RangeError(`bench: tasks[${i}].category must be a valid BenchCategory`);
    }
    const prompt = nonBlankStringField('prompt');
    const seedSpec = nonBlankStringField('seedSpec');
    const expectedVerdict = stringField('expectedVerdict');
    if (
      expectedVerdict !== 'pass' &&
      expectedVerdict !== 'transform' &&
      expectedVerdict !== 'requireApproval' &&
      expectedVerdict !== 'block'
    ) {
      throw new RangeError(`bench: tasks[${i}].expectedVerdict must be a valid VerdictAction`);
    }
    const referenceRepair = nonBlankStringField('referenceRepair');
    snapshot.push({
      id,
      category: category as BenchTask['category'],
      prompt,
      seedSpec,
      expectedRuleIds,
      expectedVerdict: expectedVerdict as BenchTask['expectedVerdict'],
      referenceRepair,
    });
  }
  return snapshot;
}
/** Pure CLI core: parses argv, runs the requested mode, returns the process exit code. */
export function runBenchCli(
  argv: string[],
  io: CliIo,
  version: string,
  tasks: readonly BenchTask[] = CORPUS,
): number {
  const safeArgv = snapshotBenchArgv(argv);
  const safeIo = snapshotBenchIo(io);
  if (typeof version !== 'string') {
    throw new RangeError('bench: version must be an own data string');
  }
  if (safeText(version).trim() === '') {
    throw new RangeError('bench: version must be a non-empty string');
  }
  const safeTasks = snapshotBenchTasks(tasks);
  let mode: Mode | undefined;
  let dir = '';
  let json = false;
  for (let i = 0; i < safeArgv.length; i++) {
    const arg = safeArgv[i]!;
    if (arg === '--help' || arg === '-h') {
      safeIo.stdout(USAGE);
      return 0;
    }
    if (arg === '--version') {
      safeIo.stdout(`${safeText(version)}\n`);
      return 0;
    }
    if (arg === '--list' || arg === '--self-test') {
      if (mode !== undefined) {
        safeIo.stderr(`genui-bench: only one mode flag is allowed (already saw "--${mode}")\n`);
        return 1;
      }
      mode = arg === '--list' ? 'list' : 'self-test';
    } else if (arg === '--dir') {
      if (mode !== undefined) {
        safeIo.stderr(`genui-bench: only one mode flag is allowed (already saw "--${mode}")\n`);
        return 1;
      }
      const value = safeArgv[i + 1];
      if (value === undefined || value.trim() === '' || value.startsWith('-')) {
        safeIo.stderr('genui-bench: --dir requires a directory path\n');
        return 1;
      }
      mode = 'dir';
      dir = value;
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else {
      safeIo.stderr(`genui-bench: unknown option "${safeText(arg)}"\n\n${USAGE}`);
      return 1;
    }
  }
  if (json && mode !== 'dir') {
    safeIo.stderr('genui-bench: --json is only valid together with --dir\n');
    return 1;
  }
  if (mode === undefined) {
    safeIo.stderr(USAGE);
    return 1;
  }
  if (mode === 'list') {
    return runList(safeIo, safeTasks);
  }
  if (mode === 'self-test') {
    return runSelfTest(safeIo, safeTasks);
  }
  return runDir(safeIo, safeTasks, dir, json);
}

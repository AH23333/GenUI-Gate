import { describe, expect, it } from 'vitest';
import { runBenchCli, USAGE } from '../src/cli';
import type { CliIo } from '../src/cli';
import { CORPUS } from '../src/corpus';
import type { BenchReport, BenchTask } from '../src/types';

const VERSION = '0.1.0-test';

interface Captured {
  out: string;
  err: string;
}

function makeIo(files: ReadonlyMap<string, string> = new Map()): { io: CliIo; captured: Captured } {
  const captured: Captured = { out: '', err: '' };
  const io: CliIo = {
    read(path) {
      const content = files.get(path);
      if (content === undefined) {
        throw new Error(`ENOENT: no such file or directory, open '${path}'`);
      }
      return content;
    },
    stdout(text) {
      captured.out += text;
    },
    stderr(text) {
      captured.err += text;
    },
  };
  return { io, captured };
}

function referenceFiles(): Map<string, string> {
  const files = new Map<string, string>();
  for (const task of CORPUS) {
    files.set(`submissions/${task.id}.json`, task.referenceRepair);
  }
  return files;
}

function run(argv: string[], files?: ReadonlyMap<string, string>): { code: number; captured: Captured } {
  const { io, captured } = makeIo(files);
  const code = runBenchCli(argv, io, VERSION, CORPUS);
  return { code, captured };
}

describe('genui-bench CLI', () => {
  it('--help prints usage and exits 0', () => {
    const { code, captured } = run(['--help']);
    expect(code).toBe(0);
    expect(captured.out).toContain('Usage: pnpm genui-bench');
    expect(captured.out).toContain('--self-test');
  });

  it('-h is an alias for --help', () => {
    const { code, captured } = run(['-h']);
    expect(code).toBe(0);
    expect(captured.out).toBe(USAGE);
  });

  it('--version prints the version', () => {
    const { code, captured } = run(['--version']);
    expect(code).toBe(0);
    expect(captured.out.trim()).toBe(VERSION);
  });

  it('no arguments prints usage to stderr and exits 1', () => {
    const { code, captured } = run([]);
    expect(code).toBe(1);
    expect(captured.err).toContain('Usage: pnpm genui-bench');
  });

  it('unknown options are usage errors', () => {
    const { code, captured } = run(['--bogus']);
    expect(code).toBe(1);
    expect(captured.err).toContain('unknown option "--bogus"');
  });

  it('--json without --dir is a usage error', () => {
    const { code, captured } = run(['--json']);
    expect(code).toBe(1);
    expect(captured.err).toContain('--json is only valid together with --dir');
  });

  it('--dir without a value is a usage error', () => {
    const { code } = run(['--dir']);
    expect(code).toBe(1);
  });

  it('two mode flags are a usage error', () => {
    const { code, captured } = run(['--list', '--self-test']);
    expect(code).toBe(1);
    expect(captured.err).toContain('only one mode flag');
  });

  it('--list prints every task id with category and labels', () => {
    const { code, captured } = run(['--list']);
    expect(code).toBe(0);
    for (const task of CORPUS) {
      expect(captured.out).toContain(task.id);
      expect(captured.out).toContain(task.category);
    }
    expect(captured.out).toContain('12 task(s)');
  });

  it('--self-test passes on the shipped corpus (exit 0)', () => {
    const { code, captured } = run(['--self-test']);
    expect(code).toBe(0);
    expect(captured.out).toContain(`self-test: 12/12 task(s) verified`);
    for (const task of CORPUS) {
      expect(captured.out).toContain(`ok    ${task.id}`);
    }
  });

  it('--self-test exits 1 on label drift', () => {
    const tampered: BenchTask[] = CORPUS.map((task) =>
      task.id === 'repair-dark-pattern-urgency'
        ? { ...task, expectedRuleIds: ['wrong-rule-id'] }
        : task,
    );
    const { io, captured } = makeIo();
    const code = runBenchCli(['--self-test'], io, VERSION, tampered);
    expect(code).toBe(1);
    expect(captured.out).toContain('FAIL  repair-dark-pattern-urgency');
    expect(captured.out).toContain('seed ruleIds [dark-urgency] != label [wrong-rule-id]');
    expect(captured.out).toContain('self-test: 1/12 task(s) failed: repair-dark-pattern-urgency');
  });

  it('--self-test exits 1 when a reference repair is dirty', () => {
    const tampered: BenchTask[] = CORPUS.map((task) =>
      task.id === 'repair-a11y-landmark'
        ? { ...task, referenceRepair: task.seedSpec }
        : task,
    );
    const { io, captured } = makeIo();
    const code = runBenchCli(['--self-test'], io, VERSION, tampered);
    expect(code).toBe(1);
    expect(captured.out).toContain('FAIL  repair-a11y-landmark');
  });

  it('--dir scores all reference submissions to a perfect run', () => {
    const { code, captured } = run(['--dir', 'submissions'], referenceFiles());
    expect(code).toBe(0);
    expect(captured.out).toContain('overall: 12/12 scored passed (score 1.0000), 0 missing, 0 regression(s)');
    expect(captured.out).not.toContain('FAIL');
    expect(captured.out).not.toContain('MISSING');
  });

  it('--dir --json emits a parseable full report', () => {
    const { code, captured } = run(['--dir', 'submissions', '--json'], referenceFiles());
    expect(code).toBe(0);
    const report = JSON.parse(captured.out) as BenchReport;
    expect(report.tasksTotal).toBe(12);
    expect(report.tasksPassed).toBe(12);
    expect(report.overallScore).toBe(1);
    expect(report.results).toHaveLength(12);
    expect(report.results.every((result) => result.status === 'scored')).toBe(true);
  });

  it('--dir reports missing submissions without scoring them', () => {
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.json', CORPUS.find((task) => task.id === 'repair-a11y-landmark')!.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('MISSING');
    expect(captured.out).toContain('overall: 1/1 scored passed (score 1.0000), 11 missing, 0 regression(s)');
  });

  it('--dir reads .jsonl and .txt submission extensions too', () => {
    const files = new Map<string, string>();
    files.set('subs/repair-dark-pattern-urgency.jsonl', CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.referenceRepair);
    files.set('subs/repair-a11y-landmark.txt', CORPUS.find((task) => task.id === 'repair-a11y-landmark')!.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('overall: 2/2 scored passed (score 1.0000), 10 missing, 0 regression(s)');
  });

  it('--dir text report shows FAIL reasons for failing submissions', () => {
    const files = referenceFiles();
    files.set('submissions/repair-dark-pattern-urgency.json', CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.seedSpec);
    const { code, captured } = run(['--dir', 'submissions'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('FAIL (remaining: dark-urgency)');
    expect(captured.out).toContain('overall: 11/12 scored passed (score 0.9167), 0 missing, 0 regression(s)');
  });

  it('--dir json report carries per-task rule details', () => {
    const files = new Map<string, string>();
    files.set('subs/repair-dark-pattern-urgency.json', CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.seedSpec);
    const { code, captured } = run(['--dir', 'subs', '--json'], files);
    expect(code).toBe(0);
    const report = JSON.parse(captured.out) as BenchReport;
    const urgency = report.results.find((result) => result.taskId === 'repair-dark-pattern-urgency');
    expect(urgency?.status).toBe('scored');
    expect(urgency?.score?.passed).toBe(false);
    expect(urgency?.score?.remainingRuleIds).toEqual(['dark-urgency']);
  });
});

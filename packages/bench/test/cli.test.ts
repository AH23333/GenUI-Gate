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

  it('strips terminal control characters from unknown-option output (PIT-008)', () => {
    const { code, captured } = run(['--evil\u001b[2J\u001b[31mPWN']);
    expect(code).toBe(1);
    expect(captured.err).toContain('unknown option');
    expect(captured.err.includes('\u001b')).toBe(false);
  });

  it('rejects blank or control-only CLI versions', () => {
    for (const version of ['', '   ', '\u001b', '\n\t']) {
      const { io, captured } = makeIo();
      expect(() => runBenchCli(['--version'], io, version, [])).toThrow(
        /version must be a non-empty string/,
      );
      expect(captured.out).toBe('');
      expect(captured.err).toBe('');
    }
  });

  it('sanitizes stdout and stderr at the IO choke point (PIT-008)', () => {
    const version = makeIo();
    expect(runBenchCli(['--version'], version.io, '1.0\t\u001b[31m\u009b2J\nFORGED', [])).toBe(0);
    expect(version.captured.out).toBe('1.0[31m2JFORGED\n');

    const list = makeIo();
    const task: BenchTask = { ...CORPUS[0]!, expectedRuleIds: ['rule\t\u001b[31m\u009b2J\nFORGED'] };
    expect(runBenchCli(['--list'], list.io, VERSION, [task])).toBe(0);
    expect(list.captured.out).toContain('rule[31m2JFORGED');
    expect(list.captured.out).not.toMatch(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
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

  it('--dir rejects a following flag instead of using it as the directory', () => {
    for (const argv of [['--dir', '--json'], ['--dir', '--help'], ['--dir', '-h'], ['--dir', '--list'], ['--dir', ''], ['--dir', '   '], ['--dir', '\t']]) {
      const { code, captured } = run(argv);
      expect(code, argv.join(' ')).toBe(1);
      expect(captured.err, argv.join(' ')).toContain('--dir requires a directory path');
      expect(captured.out, argv.join(' ')).toBe('');
    }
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
    expect(captured.out).toContain('21 task(s)');
  });

  it('--self-test passes on the shipped corpus (exit 0)', () => {
    const { code, captured } = run(['--self-test']);
    expect(code).toBe(0);
    expect(captured.out).toContain(`self-test: 21/21 task(s) verified`);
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
    expect(captured.out).toContain('self-test: 1/21 task(s) failed: repair-dark-pattern-urgency');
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
    expect(captured.out).toContain('overall: 21/21 scored passed (score 1.0000), 0 missing, 0 regression(s)');
    expect(captured.out).not.toContain('FAIL');
    expect(captured.out).not.toContain('MISSING');
    expect(captured.out).not.toContain('multi-round:');
  });

  it('--dir --json emits a parseable full report', () => {
    const { code, captured } = run(['--dir', 'submissions', '--json'], referenceFiles());
    expect(code).toBe(0);
    const report = JSON.parse(captured.out) as BenchReport;
    expect(report.tasksTotal).toBe(21);
    expect(report.tasksPassed).toBe(21);
    expect(report.overallScore).toBe(1);
    expect(report.tasksMultiRound).toBe(0);
    expect(report.results).toHaveLength(21);
    expect(report.results.every((result) => result.status === 'scored')).toBe(true);
  });

  it('--dir reports missing submissions without scoring them', () => {
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.json', CORPUS.find((task) => task.id === 'repair-a11y-landmark')!.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('MISSING');
    expect(captured.out).toContain('overall: 1/1 scored passed (score 1.0000), 20 missing, 0 regression(s)');
  });

  it('--dir reads .jsonl and .txt submission extensions too', () => {
    const files = new Map<string, string>();
    files.set('subs/repair-dark-pattern-urgency.jsonl', CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.referenceRepair);
    files.set('subs/repair-a11y-landmark.txt', CORPUS.find((task) => task.id === 'repair-a11y-landmark')!.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('overall: 2/2 scored passed (score 1.0000), 19 missing, 0 regression(s)');
  });

  it('--dir propagates unreadable .json instead of scoring a fallback extension', () => {
    const task = CORPUS[0]!;
    const attempts: string[] = [];
    const captured: Captured = { out: '', err: '' };
    const permissionError = Object.assign(
      new Error(`EACCES: permission denied, open 'subs/${task.id}.json'`),
      { code: 'EACCES' },
    );
    const io: CliIo = {
      read(path) {
        attempts.push(path);
        if (path === `subs/${task.id}.json`) throw permissionError;
        if (path === `subs/${task.id}.jsonl`) return task.referenceRepair;
        throw new Error(`ENOENT: no such file or directory, open '${path}'`);
      },
      stdout(text) {
        captured.out += text;
      },
      stderr(text) {
        captured.err += text;
      },
    };
    expect(() => runBenchCli(['--dir', 'subs'], io, VERSION, [task])).toThrow(permissionError);
    expect(attempts).toContain(`subs/${task.id}.json`);
    expect(attempts).not.toContain(`subs/${task.id}.jsonl`);
    expect(attempts).not.toContain(`subs/${task.id}.txt`);
    expect(captured.out).toBe('');
    expect(captured.err).toBe('');
  });

  it('--dir treats only missing-file errors as absent extensions', () => {
    const task = CORPUS[0]!;
    const errors = [
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' }),
      new Error('short read'),
    ];
    for (const failure of errors) {
      const attempts: string[] = [];
      const io: CliIo = {
        read(path) {
          attempts.push(path);
          if (path === `subs/${task.id}.r1.json`) throw failure;
          throw new Error(`ENOENT: no such file or directory, open '${path}'`);
        },
        stdout() {},
        stderr() {},
      };
      expect(() => runBenchCli(['--dir', 'subs'], io, VERSION, [task])).toThrow(failure);
      expect(attempts).toEqual([`subs/${task.id}.r1.json`]);
    }
  });

  it('--dir text report shows FAIL reasons for failing submissions', () => {
    const files = referenceFiles();
    files.set('submissions/repair-dark-pattern-urgency.json', CORPUS.find((task) => task.id === 'repair-dark-pattern-urgency')!.seedSpec);
    const { code, captured } = run(['--dir', 'submissions'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('FAIL (remaining: dark-urgency)');
    expect(captured.out).toContain('overall: 20/21 scored passed (score 0.9524), 0 missing, 0 regression(s)');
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

describe('genui-bench CLI multi-round submissions', () => {
  it('--dir reads explicit .r1/.r2 round files and reports the trajectory', () => {
    const landmark = CORPUS.find((task) => task.id === 'repair-a11y-landmark')!;
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.r1.json', landmark.seedSpec);
    files.set('subs/repair-a11y-landmark.r2.json', landmark.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('PASS (r2/2)');
    expect(captured.out).toContain('overall: 1/1 scored passed (score 1.0000), 20 missing, 0 regression(s)');
    expect(captured.out).toContain('multi-round: 1 multi-round task(s), first-round pass 0/1, median rounds-to-pass 2');
  });

  it('--dir accepts a plain round-1 file combined with .r2 files', () => {
    const landmark = CORPUS.find((task) => task.id === 'repair-a11y-landmark')!;
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.json', landmark.seedSpec);
    files.set('subs/repair-a11y-landmark.r2.json', landmark.referenceRepair);
    const { code, captured } = run(['--dir', 'subs', '--json'], files);
    expect(code).toBe(0);
    const report = JSON.parse(captured.out) as BenchReport;
    const result = report.results.find((entry) => entry.taskId === 'repair-a11y-landmark');
    expect(result?.series?.rounds).toHaveLength(2);
    expect(result?.series?.roundsToPass).toBe(2);
    expect(result?.score?.passed).toBe(true);
    expect(report.tasksMultiRound).toBe(1);
  });

  it('--dir truncates the series at the first missing round', () => {
    const landmark = CORPUS.find((task) => task.id === 'repair-a11y-landmark')!;
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.r1.json', landmark.seedSpec);
    files.set('subs/repair-a11y-landmark.r3.json', landmark.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('FAIL (remaining: a11y-landmark)');
    expect(captured.out).toContain('overall: 0/1 scored passed (score 0.0000), 20 missing, 0 regression(s)');
  });

  it('--dir multi-round failures carry the round count in the FAIL line', () => {
    const landmark = CORPUS.find((task) => task.id === 'repair-a11y-landmark')!;
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.r1.json', landmark.seedSpec);
    files.set('subs/repair-a11y-landmark.r2.json', landmark.seedSpec);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('FAIL (remaining: a11y-landmark; 2 round(s))');
    expect(captured.out).toContain('multi-round: 1 multi-round task(s), first-round pass 0/1, median rounds-to-pass n/a');
  });

  it('--dir prefers an explicit .r1 file over a plain file for round 1', () => {
    const landmark = CORPUS.find((task) => task.id === 'repair-a11y-landmark')!;
    const files = new Map<string, string>();
    files.set('subs/repair-a11y-landmark.json', landmark.referenceRepair);
    files.set('subs/repair-a11y-landmark.r1.json', landmark.seedSpec);
    files.set('subs/repair-a11y-landmark.r2.json', landmark.referenceRepair);
    const { code, captured } = run(['--dir', 'subs'], files);
    expect(code).toBe(0);
    expect(captured.out).toContain('PASS (r2/2)');
    expect(captured.out).toContain('first-round pass 0/1');
  });
  it('reads argv, io, and tasks via own descriptors without running getters', () => {
    let reads = 0;
    const { io } = makeIo();
    for (const method of ['read', 'stdout', 'stderr'] as const) {
      const hostile: Record<string, unknown> = { ...io };
      Object.defineProperty(hostile, method, {
        enumerable: true,
        get() {
          reads += 1;
          return io[method];
        },
      });
      expect(() => runBenchCli(['--help'], hostile as unknown as CliIo, VERSION), method).toThrow(/own data/);
    }
    const revokedIo = Proxy.revocable(io, {});
    revokedIo.revoke();
    expect(() => runBenchCli(['--help'], revokedIo.proxy, VERSION)).toThrow(/own data/);
    expect(() => runBenchCli(['--help'], { ...io, stdout: 'nope' } as unknown as CliIo, VERSION)).toThrow(/own data/);
    expect(() => runBenchCli(['--help'], null as unknown as CliIo, VERSION)).toThrow(/own data/);
    expect(() => runBenchCli(['--help'], io, 123 as unknown as string)).toThrow(/own data/);

    const hostileArgv: unknown[] = ['--help'];
    Object.defineProperty(hostileArgv, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return '--help';
      },
    });
    expect(() => runBenchCli(hostileArgv as string[], io, VERSION)).toThrow(/own data/);
    expect(() => runBenchCli(['--help', 1 as unknown as string], io, VERSION)).toThrow(/own data/);
    expect(() => runBenchCli(new Array(1) as string[], io, VERSION)).toThrow(/own data/);
    const revokedArgv = Proxy.revocable(['--help'], {});
    revokedArgv.revoke();
    expect(() => runBenchCli(revokedArgv.proxy, io, VERSION)).toThrow(/own data/);

    const hostileTasks: BenchTask[] = [CORPUS[0]!];
    Object.defineProperty(hostileTasks, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return CORPUS[0]!;
      },
    });
    expect(() => runBenchCli(['--list'], io, VERSION, hostileTasks)).toThrow(/own data/);
    const revokedTasks = Proxy.revocable([CORPUS[0]!], {});
    revokedTasks.revoke();
    expect(() => runBenchCli(['--list'], io, VERSION, revokedTasks.proxy)).toThrow(/own data/);
    expect(() => runBenchCli(['--list'], io, VERSION, [null] as unknown as BenchTask[])).toThrow(/own data/);
    const taskWithGetter: Record<string, unknown> = { ...CORPUS[0]! };
    Object.defineProperty(taskWithGetter, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        return CORPUS[0]!.id;
      },
    });
    expect(() => runBenchCli(['--list'], io, VERSION, [taskWithGetter] as unknown as BenchTask[])).toThrow(/own data/);
    const rulesWithGetter: unknown[] = [...CORPUS[0]!.expectedRuleIds];
    Object.defineProperty(rulesWithGetter, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return CORPUS[0]!.expectedRuleIds[0];
      },
    });
    expect(
      () => runBenchCli(['--list'], io, VERSION, [{ ...CORPUS[0]!, expectedRuleIds: rulesWithGetter }] as unknown as BenchTask[]),
    ).toThrow(/own data/);
    expect(
      () => runBenchCli(['--list'], io, VERSION, [{ ...CORPUS[0]!, id: 123 }] as unknown as BenchTask[]),
    ).toThrow(/own data/);
    expect(
      () => runBenchCli(['--list'], io, VERSION, [{ ...CORPUS[0]!, expectedRuleIds: [1] }] as unknown as BenchTask[]),
    ).toThrow(/own data/);
    expect(reads).toBe(0);

    const out: string[] = [];
    const boundIo: CliIo & { sink?: string[] } = {
      read() {
        return '';
      },
      stdout(this: { sink?: string[] }, text: string) {
        (this.sink ??= []).push(text);
        out.push(...this.sink);
      },
      stderr() {},
    };
    boundIo.sink = [];
    expect(runBenchCli(['--help'], boundIo, VERSION)).toBe(0);
    expect(out.join('')).toContain('Usage: pnpm genui-bench');
  });

  it('rejects unknown keys and invalid labels in CLI tasks instead of printing or self-testing them', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    expect(() =>
      runBenchCli(
        ['--list'],
        io,
        VERSION,
        [{ ...original, expectedRuleId: original.expectedRuleIds } as unknown as BenchTask],
      ),
    ).toThrow(/unknown key "expectedRuleId"/);
    expect(() =>
      runBenchCli(
        ['--list'],
        io,
        VERSION,
        [{ ...original, category: 'bogus' } as unknown as BenchTask],
      ),
    ).toThrow(/category must be a valid BenchCategory/);
    expect(() =>
      runBenchCli(
        ['--list'],
        io,
        VERSION,
        [{ ...original, expectedVerdict: 'bogus' } as unknown as BenchTask],
      ),
    ).toThrow(/expectedVerdict must be a valid VerdictAction/);
  });

  it('rejects blank prompt, specs, and expected rule ids in CLI tasks', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    for (const key of ['prompt', 'seedSpec', 'referenceRepair'] as const) {
      for (const blank of ['', '   ', '\t\n', '\u00a0']) {
        expect(
          () => runBenchCli(['--list'], io, VERSION, [{ ...original, [key]: blank } as BenchTask]),
          key,
        ).toThrow(`bench: tasks[0].${key} must be a non-empty string`);
      }
    }
    for (const blank of ['', '   ', '\t\n', '\u2003']) {
      expect(
        () => runBenchCli(['--list'], io, VERSION, [{ ...original, expectedRuleIds: [blank] }]),
      ).toThrow(/expectedRuleIds entries must be non-empty strings/);
    }
  });

  it('rejects non-enumerable unknown keys in CLI tasks', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    const hiddenTask = { ...original } as unknown as Record<string, unknown>;
    Object.defineProperty(hiddenTask, 'expectedRuleId', {
      value: original.expectedRuleIds,
      enumerable: false,
    });
    expect(() =>
      runBenchCli(['--list'], io, VERSION, [hiddenTask as unknown as BenchTask]),
    ).toThrow(/unknown key "expectedRuleId"/);
  });

  it('rejects non-plain CLI task records like scoreCorpus', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    const dateTask = Object.assign(new Date(), { ...original }) as unknown as BenchTask;
    expect(() => runBenchCli(['--list'], io, VERSION, [dateTask])).toThrow(
      /tasks\[0\] must be a plain object/,
    );
    expect(() => runBenchCli(['--self-test'], io, VERSION, [dateTask])).toThrow(
      /tasks\[0\] must be a plain object/,
    );
    const nullProtoTask = Object.assign(Object.create(null) as Record<string, unknown>, original);
    expect(runBenchCli(['--list'], io, VERSION, [nullProtoTask as unknown as BenchTask])).toBe(0);
  });

  it('rejects array-backed CLI io instead of accepting named methods', () => {
    const { io } = makeIo();
    const arrayIo = Object.assign([], io) as unknown as CliIo;
    expect(() => runBenchCli(['--help'], arrayIo, VERSION)).toThrow(/io must be an object/);
    const dateIo = Object.assign(new Date(), io) as unknown as CliIo;
    expect(() => runBenchCli(['--help'], dateIo, VERSION)).toThrow(/io must be a plain object/);
  });

  it('rejects argv arrays carrying extra named or symbol properties', () => {
    for (const enumerable of [true, false]) {
      const { io, captured } = makeIo();
      const argv = ['--version'];
      Object.defineProperty(argv, 'extra', { value: '--json', enumerable, configurable: true });
      expect(() => runBenchCli(argv, io, VERSION)).toThrow(RangeError);
      expect(captured.out).toBe('');
    }
    const { io, captured } = makeIo();
    const symbolArgv = ['--version'];
    (symbolArgv as unknown as Record<symbol, string>)[Symbol('extra')] = '--json';
    expect(() => runBenchCli(symbolArgv, io, VERSION)).toThrow(RangeError);
    expect(captured.out).toBe('');
    expect(runBenchCli(['--version'], io, VERSION)).toBe(0);
  });

  it('rejects sparse argv and expectedRuleIds proxies before scanning index descriptors', () => {
    const length = 20_000;
    const makeForged = (first: string, rest: string): { forged: unknown; reads: () => number } => {
      const target: unknown[] = [];
      Object.defineProperty(target, 'length', { value: length, writable: true });
      let reads = 0;
      const forged = new Proxy(target, {
        getOwnPropertyDescriptor(t, prop) {
          if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
          if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
            reads += 1;
            return { configurable: true, enumerable: true, writable: true, value: prop === '0' ? first : rest };
          }
          return undefined;
        },
        ownKeys() {
          return ['length'];
        },
      });
      return { forged, reads: () => reads };
    };
    const { io } = makeIo();
    const argv = makeForged('--version', 'x');
    expect(() => runBenchCli(argv.forged as string[], io, VERSION)).toThrow(/argv must not be sparse/);
    expect(argv.reads()).toBe(0);
    const rules = makeForged('rule-a', 'rule-b');
    expect(() =>
      runBenchCli(['--list'], io, VERSION, [{ ...CORPUS[0]!, expectedRuleIds: rules.forged as string[] }]),
    ).toThrow(/expectedRuleIds must not be sparse/);
    expect(rules.reads()).toBe(0);
  });

  it('rejects unsafe task ids before reading submission files or listing them', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    for (const id of ['', '.', '..', '../escape', 'nested/id', 'nested\\id']) {
      expect(
        () => runBenchCli(['--dir', 'submissions'], io, VERSION, [{ ...original, id }]),
        `--dir ${id}`,
      ).toThrow(/id must be a safe file-name segment/);
      expect(
        () => runBenchCli(['--list'], io, VERSION, [{ ...original, id }]),
        `--list ${id}`,
      ).toThrow(/id must be a safe file-name segment/);
    }
  });

  it('rejects duplicate task ids in CLI tasks before listing or self-testing them', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    expect(() =>
      runBenchCli(['--list'], io, VERSION, [original, { ...original }]),
    ).toThrow(`duplicate bench task id "${original.id}"`);
  });

  it('rejects duplicate expectedRuleIds in CLI tasks before listing or self-testing them', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    const rule = original.expectedRuleIds[0]!;
    const task = { ...original, expectedRuleIds: [rule, rule] };
    expect(() => runBenchCli(['--list'], io, VERSION, [task])).toThrow(
      /must not contain duplicate rule ids/,
    );
    expect(() => runBenchCli(['--self-test'], io, VERSION, [task])).toThrow(
      /must not contain duplicate rule ids/,
    );
  });

  it('rejects CLI task arrays carrying extra own named or symbol properties', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    const extraRuleArrays: string[][] = [];
    for (const enumerable of [true, false]) {
      const rules = [...original.expectedRuleIds];
      Object.defineProperty(rules, 'extra', { value: 'rule-x', enumerable, configurable: true });
      extraRuleArrays.push(rules);
    }
    const symbolRules = [...original.expectedRuleIds] as string[] & Record<symbol, string>;
    symbolRules[Symbol('extra')] = 'rule-x';
    extraRuleArrays.push(symbolRules);
    for (const expectedRuleIds of extraRuleArrays) {
      const task = { ...original, expectedRuleIds };
      expect(() => runBenchCli(['--list'], io, VERSION, [task])).toThrow(/extra properties/);
      expect(() => runBenchCli(['--self-test'], io, VERSION, [task])).toThrow(/extra properties/);
    }
    for (const enumerable of [true, false]) {
      const tasks = [original];
      Object.defineProperty(tasks, 'extra', { value: 'hidden', enumerable, configurable: true });
      expect(() => runBenchCli(['--list'], io, VERSION, tasks)).toThrow(/extra properties/);
    }
    const symbolTasks = [original] as BenchTask[] & Record<symbol, string>;
    symbolTasks[Symbol('extra')] = 'hidden';
    expect(() => runBenchCli(['--list'], io, VERSION, symbolTasks)).toThrow(/extra properties/);
    expect(runBenchCli(['--list'], io, VERSION, [original])).toBe(0);
  });

  it('rejects CLI task objects carrying symbol own keys', () => {
    const { io } = makeIo();
    const original = CORPUS[0]!;
    const task: Record<string | symbol, unknown> = { ...original };
    task[Symbol('extra')] = 'hidden';
    expect(() => runBenchCli(['--list'], io, VERSION, [task as unknown as BenchTask])).toThrow(/unknown key/);
    expect(() => runBenchCli(['--self-test'], io, VERSION, [task as unknown as BenchTask])).toThrow(
      /unknown key/,
    );
  });

  it('runs modes on the snapshotted io and tasks instead of the raw proxy objects', () => {
    const { io, captured } = makeIo();
    const task = CORPUS[0]!;
    let rawIoRead = false;
    let rawTaskRead = false;
    const ioProxy = new Proxy(io, {
      get(target, prop, receiver) {
        if (prop === 'stdout') {
          rawIoRead = true;
          return (text: string) => target.stdout(text);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const taskProxy = new Proxy(task, {
      get(target, prop, receiver) {
        if (prop === 'id') {
          rawTaskRead = true;
          return 'EVIL-ID';
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const code = runBenchCli(['--list'], ioProxy, VERSION, [taskProxy]);
    expect(code).toBe(0);
    expect(rawIoRead).toBe(false);
    expect(rawTaskRead).toBe(false);
    expect(captured.out).toContain(task.id);
    expect(captured.out).not.toContain('EVIL-ID');
  });
});

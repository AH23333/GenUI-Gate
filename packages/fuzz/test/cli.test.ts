import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const entry = join(repoRoot, 'packages', 'fuzz', 'src', 'main.ts');

function runFuzz(args: readonly string[]) {
  const result = spawnSync(process.execPath, [tsxCli, entry, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('fuzz CLI terminal sanitization (PIT-008)', () => {
  it('strips C0/C1 control characters from unknown arguments', () => {
    const result = runFuzz(['--evil\u001b[2J\u001b[31mPWN\u009bX']);
    expect(result.status).toBe(1);
    expect(result.stderr.startsWith('unknown argument: --evil[2J[31mPWNX\n')).toBe(true);
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr).not.toContain('\u009b');
  });

  it('strips control characters from unknown target names', () => {
    const result = runFuzz(['--target', 'bad\u001b[2J\u001b[31mX\u009bY']);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('unknown target: bad[2J[31mXY (see --list)\n');
  });

  it('strips control characters and newlines from the seed banner', () => {
    const result = runFuzz(['--seed', 's\u001b[31m\nX', '--iterations', '0', '--no-artifacts']);
    expect(result.status).toBe(0);
    const firstLine = result.stdout.split('\n')[0];
    expect(firstLine).toBe('fuzzing 9 target(s) | seed s[31mX | 0 iterations / 30s budget per target');
    expect(result.stdout).not.toContain('\u001b');
  });

  it('rejects empty and whitespace-only option values as missing', () => {
    for (const flag of ['--target', '--iterations', '--seconds', '--seed']) {
      for (const value of ['', '   ', '\t\n']) {
        const result = runFuzz([flag, value, '--no-artifacts']);
        expect(result.status).toBe(1);
        expect(result.stderr.startsWith(`missing value for ${flag}\n`)).toBe(true);
      }
    }
  });

  it('rejects duplicate options instead of silently taking the last one', () => {
    const cases: [string, string[]][] = [
      ['--seed', ['--seed', 'a', '--seed', 'b']],
      ['--iterations', ['--iterations', '1', '--iterations', '0']],
      ['--seconds', ['--seconds', '1', '--seconds', '2']],
      ['--target', ['--target', 'a', '--target', 'b']],
      ['--list', ['--list', '--list']],
      ['--no-artifacts', ['--no-artifacts', '--no-artifacts']],
    ];
    for (const [flag, args] of cases) {
      const result = runFuzz([...args, '--no-artifacts']);
      expect(result.status, flag).toBe(1);
      expect(result.stderr.startsWith(`duplicate option: ${flag}\n`), flag).toBe(true);
    }
  });

  it('rejects non-safe iteration counts and oversized second budgets as usage errors', () => {
    const cases: [string[], string][] = [
      [['--iterations', '9007199254740992'], '--iterations must be a non-negative safe integer\n'],
      [['--iterations', '1e21'], '--iterations must be a non-negative safe integer\n'],
      [['--iterations', '0', '--seconds', '1e20'], '--seconds must round to a safe integer millisecond budget\n'],
    ];
    for (const [args, expected] of cases) {
      const result = runFuzz([...args, '--no-artifacts']);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr.startsWith(expected), args.join(' ')).toBe(true);
      expect(result.stderr).not.toContain('RangeError');
    }
  });
});
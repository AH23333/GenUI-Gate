import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

// Each case spawns node + tsx; give slower CI runners headroom.
vi.setConfig({ testTimeout: 30_000 });

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function runScript(script: string, args: readonly string[]) {
  const result = spawnSync(process.execPath, [tsxCli, join(repoRoot, 'scripts', script), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe.each([
  { script: 'bench-gate.ts', prefix: 'genui-bench' },
  { script: 'bench-session.ts', prefix: 'genui-bench-session' },
])('$script argument parsing', ({ script, prefix }) => {
  it('accepts a literal -- separator before --max-p99-ms (pnpm forwards it on Linux CI)', () => {
    const result = runScript(script, ['--', '--max-p99-ms', '0']);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${prefix}: --max-p99-ms must be a positive number\n`);
    expect(result.stderr).not.toContain('unknown argument');
  });

  it('still rejects unknown arguments', () => {
    const result = runScript(script, ['--max-p99-ms', '50', '--bogus']);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${prefix}: unknown argument "--bogus"\n`);
  });

  it('strips C0/C1 terminal control characters from unknown arguments (PIT-008)', () => {
    const result = runScript(script, ['--evil\u001b[2J\u001b[31mPWN\u009bX']);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${prefix}: unknown argument "--evil[2J[31mPWNX"\n`);
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr).not.toContain('\u009b');
  });
});

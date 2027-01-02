import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateAttestationKeyPair, signLedgerAnchor } from '@genui/attest';
import type { AttestationKeyPair } from '@genui/attest';
import { TxLedger } from '@genui/tx';
import { runAudit } from '../src/analyze';
import { runCli, USAGE, MAX_INPUT_BYTES, type CliIo } from '../src/cli';

// Integration tests spawn node + tsx per case; under parallel worker load the
// default 5s timeout is too tight (observed flake), so raise it for this file.
vi.setConfig({ testTimeout: 30_000 });

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..');
const officialFixtures = join(packageRoot, '..', 'adapter-a2ui', 'test', 'fixtures', 'official');

class RecordingIo implements CliIo {
  readonly out: string[] = [];
  readonly err: string[] = [];
  readonly writes: Array<{ path: string; text: string }> = [];
  readonly writeModes: Array<number | undefined> = [];
  readonly exclusiveWrites: string[] = [];
  readonly removed: string[] = [];
  sizeImpl: (path: string) => number = () => 0;
  readImpl: (path: string) => string = () => {
    throw new Error('not configured');
  };
  writeImpl: (path: string, text: string, mode?: number) => void = () => {};
  existsImpl: (path: string) => boolean = () => false;
  removeImpl: (path: string) => void = () => {};

  size(path: string): number {
    return this.sizeImpl(path);
  }

  read(path: string): string {
    return this.readImpl(path);
  }

  write(path: string, text: string, mode?: number): void {
    this.writes.push({ path, text });
    this.writeModes.push(mode);
    this.writeImpl(path, text, mode);
  }

  writeExclusive(path: string, text: string, mode?: number): void {
    this.exclusiveWrites.push(path);
    this.write(path, text, mode);
  }

  exists(path: string): boolean {
    return this.existsImpl(path);
  }

  remove(path: string): void {
    this.removed.push(path);
    this.removeImpl(path);
  }

  stdout(text: string): void {
    this.out.push(text);
  }

  stderr(text: string): void {
    this.err.push(text);
  }
}

const PASSING_FIXTURE = join(officialFixtures, 'basic-v1', '00_simple-text.json');
const BLOCKED_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 's', components: [{ id: 'not-root', component: 'Text' }] },
  },
]);

describe('MAX_INPUT_BYTES (--help documents 16 MiB)', () => {
  // USAGE hardcodes "(16 MiB)" alongside ${MAX_INPUT_BYTES}; pinning the
  // absolute value guarantees the dynamic byte count and the parenthetical
  // stay consistent (any change trips this test).
  it('is 16 MiB', () => {
    expect(MAX_INPUT_BYTES).toBe(16 * 1024 * 1024);
  });
});

describe('runCli (pure core)', () => {
  it('prints usage and exits 1 when no file is given', () => {
    const io = new RecordingIo();
    expect(runCli([], io, 'v-test')).toBe(1);
    expect(io.err[0]).toBe(USAGE);
  });

  it('prints usage and exits 0 for --help', () => {
    const io = new RecordingIo();
    expect(runCli(['--help'], io, 'v-test')).toBe(0);
    expect(io.out[0]).toBe(USAGE);
  });

  it('prints the injected version for --version', () => {
    const io = new RecordingIo();
    expect(runCli(['--version'], io, '9.9.9')).toBe(0);
    expect(io.out[0]).toBe('9.9.9\n');
  });

  it('rejects blank, control-only, or non-string versions before producing output', () => {
    for (const version of ['', '   ', '\t\n', '\u0001\u0002', null, undefined]) {
      const io = new RecordingIo();
      expect(() => runCli(['--version'], io, version as unknown as string)).toThrow(RangeError);
      expect(io.out).toEqual([]);
      expect(io.err).toEqual([]);
    }
  });

  it('rejects unknown options with exit 1', () => {
    const io = new RecordingIo();
    expect(runCli(['--nope', 'file.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('unknown option "--nope"');
  });

  it('strips C0/C1 control characters from all CLI output while keeping layout newlines (PIT-008)', () => {
    const io = new RecordingIo();
    expect(runCli(['--evil\t\u001b[2J\u001b[31mPWN\u009bX\nOverall: PASS'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('unknown option "--evil[2J[31mPWNXOverall: PASS"');
    expect(io.err.join('')).not.toContain('\u001b');
    expect(io.err.join('')).not.toContain('\u009b');
    expect(io.err.join('')).not.toContain('\t');
    expect(io.err.join('')).not.toContain('\nOverall: PASS');
    expect(io.err.join('')).toContain('\n');

    const versionIo = new RecordingIo();
    expect(runCli(['--version'], versionIo, '9.9.9\nFORGED')).toBe(0);
    expect(versionIo.out).toEqual(['9.9.9FORGED\n']);

    const fileIo = new RecordingIo();
    fileIo.sizeImpl = () => {
      throw new Error('stat boom\nFORGED');
    };
    expect(runCli(['bad\u001b[31mX\nForged'], fileIo, 'v-test')).toBe(1);
    expect(fileIo.err[0]).toContain('cannot read file "bad[31mXForged": stat boomFORGED');
    expect(fileIo.err.join('')).not.toContain('\u001b');
    expect(fileIo.err.join('')).not.toContain('\nForged');
  });

  it('rejects duplicate value options instead of silently overriding them', () => {
    const auditIo = new RecordingIo();
    auditIo.readImpl = () => readFileSync(PASSING_FIXTURE, 'utf8');
    expect(runCli(['--html', 'a.html', '--html', 'b.html', PASSING_FIXTURE], auditIo, 'v-test')).toBe(1);
    expect(auditIo.err[0]).toContain('duplicate option "--html"');
    expect(auditIo.writes).toHaveLength(0);

    const verifyIo = new RecordingIo();
    expect(runCli(['verify', 'bundle.json', '--key', 'a.pem', '--key', 'b.pem'], verifyIo, 'v-test')).toBe(1);
    expect(verifyIo.err[0]).toContain('duplicate option "--key"');
    expect(verifyIo.writes).toHaveLength(0);

    const ledgerIo = new RecordingIo();
    expect(runCli(['ledger', 'ledger.json', '--key', 'a.pem', '--key', 'b.pem'], ledgerIo, 'v-test')).toBe(1);
    expect(ledgerIo.err[0]).toContain('duplicate option "--key"');
    expect(ledgerIo.writes).toHaveLength(0);
  });

  it('rejects unknown single-dash options in every subcommand instead of treating them as files', () => {
    const invocations = [
      ['-x', PASSING_FIXTURE],
      ['keygen', '-x'],
      ['verify', '-x', 'b.json', '--key', 'key.pem'],
      ['ledger', '-x', 'ledger.json'],
    ];
    for (const args of invocations) {
      const io = new RecordingIo();
      expect(runCli(args, io, 'v-test')).toBe(1);
      expect(io.err[0]).toContain('unknown option "-x"');
      expect(io.writes).toHaveLength(0);
    }
  });

  it('rejects prototype-name --policy values instead of silently compiling an empty policy', () => {
    // 修复前：`BUILTIN_POLICIES['constructor']` 等命中原型链非 undefined →
    // 非法 document 编译成空 policy 静默跑审计（违反 loadPolicy fail-closed 契约）
    for (const value of ['constructor', '__proto__', 'toString', 'valueOf']) {
      const io = new RecordingIo();
      expect(runCli(['--policy', value, PASSING_FIXTURE], io, 'v-test')).toBe(1);
      expect(io.err[0]).toContain(`cannot read policy file "${value}"`);
    }
  });

  it('rejects more than one positional file', () => {
    const io = new RecordingIo();
    expect(runCli(['a.json', 'b.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('expected exactly one spec file');
  });

  it('exits 1 with a stderr message when the file cannot be read', () => {
    const io = new RecordingIo();
    io.readImpl = () => {
      throw new Error('ENOENT');
    };
    expect(runCli(['missing.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot read file "missing.json"');
    expect(io.err[0]).toContain('ENOENT');
  });

  it('prints a text report and exits 0 for a passing spec', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => readFileSync(path, 'utf8');
    expect(runCli([PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('GenUI Gate audit report');
    expect(io.out[0]).toContain('Overall: PASS');
  });

  it('prints a JSON report for --json', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => readFileSync(path, 'utf8');
    expect(runCli(['--json', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    const parsed = JSON.parse(io.out[0]!) as Record<string, unknown>;
    expect(parsed['surfaceCount']).toBe(1);
    expect(parsed['liveSurfaceCount']).toBe(1);
  });

  it('exits 2 for a blocked spec', () => {
    const io = new RecordingIo();
    io.readImpl = () => BLOCKED_SPEC;
    expect(runCli(['spec.json'], io, 'v-test')).toBe(2);
    expect(io.out[0]).toContain('Overall: BLOCK');
  });

  it('exits 2 for an empty file', () => {
    const io = new RecordingIo();
    io.readImpl = () => '';
    expect(runCli(['empty.json'], io, 'v-test')).toBe(2);
    expect(io.out[0]).toContain('parse errors present');
  });

  it('prints an identical report for a BOM-prefixed file', () => {
    const spec = readFileSync(PASSING_FIXTURE, 'utf8');
    const plain = new RecordingIo();
    const bom = new RecordingIo();
    plain.readImpl = () => spec;
    bom.readImpl = () => `\uFEFF${spec}`;
    expect(runCli(['plain.json'], plain, 'v-test')).toBe(0);
    expect(runCli(['bom.json'], bom, 'v-test')).toBe(0);
    expect(bom.out[0]).toBe(plain.out[0]);
  });

  it('accepts a BOM-prefixed --policy file', () => {
    const spec = readFileSync(PASSING_FIXTURE, 'utf8');
    const io = new RecordingIo();
    io.sizeImpl = () => 0;
    io.readImpl = (path) => (path.endsWith('policy.json') ? '\uFEFF{}' : spec);
    expect(runCli(['--policy', 'policy.json', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('Overall: PASS');
  });

  it('accepts a BOM-prefixed ledger file', () => {
    const io = new RecordingIo();
    io.sizeImpl = () => 0;
    io.readImpl = () => '\uFEFF[]';
    expect(runCli(['ledger', 'ledger.json'], io, 'v-test')).toBe(0);
    expect(io.out.join('')).toContain('ledger intact');
  });

  it('exits 2 without throwing on binary garbage', () => {
    const io = new RecordingIo();
    io.readImpl = () => '\u0000\u00ff\u00fe{"broken';
    expect(runCli(['garbage.bin'], io, 'v-test')).toBe(2);
    expect(io.out.length).toBe(1);
    expect(io.out[0]).toContain('GenUI Gate audit report');
  });

  it('handles read errors that are not Error instances', () => {
    const io = new RecordingIo();
    io.readImpl = () => {
      throw 'plain string failure';
    };
    expect(runCli(['weird.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot read file "weird.json"');
  });

  it('formats forged Error instances without invoking message getters', () => {
    let getterCalls = 0;
    const forged = Object.create(Error.prototype) as Error;
    Object.defineProperty(forged, 'message', {
      get() {
        getterCalls += 1;
        return 'FORGED_MESSAGE';
      },
    });
    const io = new RecordingIo();
    io.readImpl = () => {
      throw forged;
    };
    expect(runCli(['weird.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot read file "weird.json"');
    expect(io.err.join('')).not.toContain('FORGED_MESSAGE');
    expect(getterCalls).toBe(0);

    let throwingGetterCalls = 0;
    const throwingForged = Object.create(Error.prototype) as Error;
    Object.defineProperty(throwingForged, 'message', {
      get() {
        throwingGetterCalls += 1;
        throw new Error('GETTER_BOOM');
      },
    });
    const secondIo = new RecordingIo();
    secondIo.readImpl = () => {
      throw throwingForged;
    };
    expect(runCli(['weird.json'], secondIo, 'v-test')).toBe(1);
    expect(secondIo.err[0]).toContain('cannot read file "weird.json"');
    expect(secondIo.err.join('')).not.toContain('GETTER_BOOM');
    expect(throwingGetterCalls).toBe(0);
  });

  it('exits 1 when the input exceeds the byte limit', () => {
    const io = new RecordingIo();
    io.sizeImpl = () => MAX_INPUT_BYTES + 1;
    io.readImpl = () => {
      throw new Error('read must not be reached');
    };
    expect(runCli(['huge.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('exceeding the input limit');
    expect(io.err[0]).toContain(`is ${MAX_INPUT_BYTES + 1} bytes`);
  });

  it('exits 1 on non-finite, negative, fractional, or unsafe input sizes', () => {
    for (const badSize of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const io = new RecordingIo();
      io.sizeImpl = () => badSize;
      io.readImpl = () => readFileSync(PASSING_FIXTURE, 'utf8');
      expect(runCli(['weird.json'], io, 'v-test')).toBe(1);
      expect(io.err[0]).toContain('invalid size');
      expect(io.out).toHaveLength(0);
    }
  });

  it('accepts an input at exactly the byte limit', () => {
    const io = new RecordingIo();
    io.sizeImpl = () => MAX_INPUT_BYTES;
    io.readImpl = () => readFileSync(PASSING_FIXTURE, 'utf8');
    expect(runCli([PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('Overall: PASS');
  });

  it('rejects --html without a value', () => {
    const io = new RecordingIo();
    expect(runCli(['--html'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('--html requires a value');
  });

  it('rejects a missing option value instead of swallowing the following flag', () => {
    const cases: Array<[string[], string]> = [
      [['--html', '--json', PASSING_FIXTURE], '--html'],
      [['--attest', '--attest-out', 'b.json', PASSING_FIXTURE], '--attest'],
      [['--attest-out', '--json', PASSING_FIXTURE], '--attest-out'],
      [['--policy', '--json', PASSING_FIXTURE], '--policy'],
      [['verify', 'b.json', '--key', '--spec', PASSING_FIXTURE], '--key'],
      [['verify', 'b.json', '--key', 'k.pem', '--spec', '--policy', 'a11y'], '--spec'],
      [['ledger', 'l.json', '--sign', '--anchor-out', 'a.json'], '--sign'],
      [['ledger', 'l.json', '--anchor-out', '--key', 'k.pem'], '--anchor-out'],
      [['--html', '-h', PASSING_FIXTURE], '--html'],
      [['--attest', '-x', '--attest-out', 'b.json', PASSING_FIXTURE], '--attest'],
      [['--policy', '', PASSING_FIXTURE], '--policy'],
      [['verify', 'b.json', '--key', '-h'], '--key'],
      [['ledger', 'l.json', '--anchor', '-x'], '--anchor'],
    ];
    for (const [args, flag] of cases) {
      const io = new RecordingIo();
      io.readImpl = () => {
        throw new Error('must not read a file while parsing a malformed option');
      };
      expect(runCli(args, io, 'v-test')).toBe(1);
      expect(io.err[0]).toContain(`${flag} requires a value`);
      expect(io.writes).toHaveLength(0);
    }
  });

  it('rejects whitespace-only option values instead of treating them as paths or flags', () => {
    for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      const cases: Array<[string[], string]> = [
        [['--html', blank, PASSING_FIXTURE], '--html'],
        [['--policy', blank, PASSING_FIXTURE], '--policy'],
        [['verify', 'b.json', '--key', blank], '--key'],
        [['ledger', 'l.json', '--sign', blank, '--anchor-out', 'a.json'], '--sign'],
        [['ledger', 'l.json', '--anchor-out', blank, '--sign', 'k.pem'], '--anchor-out'],
      ];
      for (const [args, flag] of cases) {
        const io = new RecordingIo();
        io.readImpl = () => {
          throw new Error('must not read a file while parsing a blank option');
        };
        expect(runCli(args, io, 'v-test'), `${flag}=${JSON.stringify(blank)}`).toBe(1);
        expect(io.err[0], `${flag}=${JSON.stringify(blank)}`).toContain(`${flag} requires a value`);
        expect(io.writes, `${flag}=${JSON.stringify(blank)}`).toHaveLength(0);
      }
    }
  });

  it('writes an HTML report next to the text report on stdout', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => readFileSync(path, 'utf8');
    expect(runCli(['--html', 'out.html', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.writes.length).toBe(1);
    expect(io.writes[0]!.path).toBe('out.html');
    expect(io.writes[0]!.text.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(io.writes[0]!.text).toContain('<p class="banner pass">PASS</p>');
    expect(io.out[0]).toContain('Overall: PASS');
  });

  it('combines --json and --html without interfering', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => readFileSync(path, 'utf8');
    expect(runCli(['--json', '--html', 'out.html', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    const parsed = JSON.parse(io.out[0]!) as Record<string, unknown>;
    expect(parsed['surfaceCount']).toBe(1);
    expect(io.writes[0]!.text).toContain('<!DOCTYPE html>');
  });

  it('preserves exit code 2 for a blocked spec with --html', () => {
    const io = new RecordingIo();
    io.readImpl = () => BLOCKED_SPEC;
    expect(runCli(['--html', 'out.html', 'spec.json'], io, 'v-test')).toBe(2);
    expect(io.writes[0]!.text).toContain('<p class="banner block">');
    expect(io.out[0]).toContain('Overall: BLOCK');
  });

  it('exits 1 without stdout when the HTML report cannot be written', () => {
    const io = new RecordingIo();
    io.readImpl = () => BLOCKED_SPEC;
    io.writeImpl = () => {
      throw new Error('EACCES');
    };
    expect(runCli(['--html', 'out.html', 'spec.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot write HTML report to "out.html"');
    expect(io.err[0]).toContain('EACCES');
    expect(io.out.length).toBe(0);
  });

  it('prints only the summary line for --github on a passing spec', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => readFileSync(path, 'utf8');
    expect(runCli(['--github', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.out[0]).toBe('GenUI Gate: PASS\n');
  });

  it('prints error annotations and exits 2 for --github on a blocked spec', () => {
    const io = new RecordingIo();
    io.readImpl = () => BLOCKED_SPEC;
    expect(runCli(['--github', 'spec.json'], io, 'v-test')).toBe(2);
    expect(io.out[0]).toContain('::error file=spec.json');
    expect(io.out[0]).toContain('GenUI Gate: BLOCK (1 surface(s) blocked)');
  });

  it('rejects --json combined with --github', () => {
    const io = new RecordingIo();
    io.readImpl = () => BLOCKED_SPEC;
    expect(runCli(['--json', '--github', 'spec.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('--json and --github are mutually exclusive');
    expect(io.out.length).toBe(0);
  });

  it('composes --github with --html', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => readFileSync(path, 'utf8');
    expect(runCli(['--github', '--html', 'out.html', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.out[0]).toBe('GenUI Gate: PASS\n');
    expect(io.writes[0]!.text).toContain('<!DOCTYPE html>');
  });
});

describe('genui-audit bin (integration)', () => {
  const tmpFiles: string[] = [];

  afterAll(() => {
    for (const file of tmpFiles) {
      try {
        rmSync(file);
      } catch {
        // best effort cleanup
      }
    }
  });

  function runBin(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [join(packageRoot, 'bin', 'genui-audit.mjs'), ...args], {
      encoding: 'utf8',
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('runs the real CLI on a passing fixture and exits 0', () => {
    const result = runBin([PASSING_FIXTURE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('GenUI Gate audit report');
    expect(result.stdout).toContain('Overall: PASS');
  });

  it('emits valid JSON with --json', () => {
    const result = runBin(['--json', PASSING_FIXTURE]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed['parseError']).toBe(false);
  });

  it('exits 1 for a missing file', () => {
    const result = runBin(['definitely-missing.spec.json']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('cannot read file');
  });

  it('exits 1 with usage when run without arguments', () => {
    const result = runBin([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage: genui-audit');
  });

  it('exits 2 for a blocked spec and exits 0 for --help', () => {
    const blockedPath = join(packageRoot, 'test', 'tmp-blocked.spec.json');
    writeFileSync(blockedPath, BLOCKED_SPEC, 'utf8');
    tmpFiles.push(blockedPath);
    const blocked = runBin([blockedPath]);
    expect(blocked.status).toBe(2);
    expect(blocked.stdout).toContain('Overall: BLOCK');

    const help = runBin(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: genui-audit');
  });

  it('exits 2 on a garbage file through the real bin', () => {
    const garbagePath = join(packageRoot, 'test', 'tmp-garbage.spec.json');
    writeFileSync(garbagePath, '\u0000\u00ff\u00fe{"broken', 'utf8');
    tmpFiles.push(garbagePath);
    const result = runBin([garbagePath]);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('Overall: BLOCK');
  });

  it('exits 1 on an oversized input through the real bin', () => {
    const hugePath = join(packageRoot, 'test', 'tmp-huge.spec.json');
    writeFileSync(hugePath, 'x'.repeat(MAX_INPUT_BYTES + 1), 'utf8');
    tmpFiles.push(hugePath);
    const result = runBin([hugePath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('exceeding the input limit');
  });

  it('runs keygen -> --attest -> verify through the real bin', () => {
    const keyDir = mkdtempSync(join(tmpdir(), 'genui-attest-keygen-'));
    const wrongKeyDir = mkdtempSync(join(tmpdir(), 'genui-attest-wrong-'));
    const bundlePath = join(packageRoot, 'test', 'tmp-attestation.json');
    tmpFiles.push(bundlePath);
    try {
      expect(runBin(['keygen', keyDir]).status).toBe(0);
      expect(runBin(['keygen', wrongKeyDir]).status).toBe(0);
      if (process.platform !== 'win32') {
        expect(statSync(join(keyDir, 'genui-signing.pem')).mode & 0o777).toBe(0o600);
      }

      const signed = runBin([
        '--attest', join(keyDir, 'genui-signing.pem'),
        '--attest-out', bundlePath,
        PASSING_FIXTURE,
      ]);
      expect(signed.status).toBe(0);
      expect(signed.stdout).toContain('Overall: PASS');
      expect(readFileSync(bundlePath, 'utf8')).toContain('"formatVersion": 1');

      const verified = runBin([
        'verify', bundlePath,
        '--key', join(keyDir, 'genui-verifying.pem'),
        '--spec', PASSING_FIXTURE,
      ]);
      expect(verified.status).toBe(0);
      expect(verified.stdout).toContain('verified 1 attestation');
      expect(verified.stdout).toContain('verdicts: reproducible');

      const wrongKey = runBin([
        'verify', bundlePath,
        '--key', join(wrongKeyDir, 'genui-verifying.pem'),
        '--spec', PASSING_FIXTURE,
      ]);
      expect(wrongKey.status).toBe(2);
      expect(wrongKey.stderr).toContain('verification failed');
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
      rmSync(wrongKeyDir, { recursive: true, force: true });
    }
  });

  it('writes an HTML report through the real bin', () => {
    const htmlPath = join(packageRoot, 'test', 'tmp-report.html');
    tmpFiles.push(htmlPath);
    const result = runBin(['--html', htmlPath, PASSING_FIXTURE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Overall: PASS');
    const html = readFileSync(htmlPath, 'utf8');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<p class="banner pass">PASS</p>');
  });
});

describe('--attest (signing through the CLI core)', () => {
  let pair: AttestationKeyPair;
  const fixtureText = readFileSync(PASSING_FIXTURE, 'utf8');

  beforeAll(() => {
    pair = generateAttestationKeyPair();
  });

  function signingIo(): RecordingIo {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'key.pem') return pair.privateKeyPem;
      return readFileSync(path, 'utf8');
    };
    return io;
  }

  it('rejects --attest without a value', () => {
    const io = new RecordingIo();
    expect(runCli(['--attest'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('--attest requires a value');
  });

  it('requires --attest and --attest-out together', () => {
    const io = signingIo();
    expect(runCli(['--attest', 'key.pem', PASSING_FIXTURE], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('must be used together');
    const io2 = signingIo();
    expect(runCli(['--attest-out', 'b.json', PASSING_FIXTURE], io2, 'v-test')).toBe(1);
    expect(io2.err[0]).toContain('must be used together');
  });

  it('rejects colliding --html and --attest-out paths before writing either output', () => {
    for (const htmlPath of ['same.out', './same.out']) {
      const io = signingIo();
      expect(
        runCli(
          ['--attest', 'key.pem', '--attest-out', 'same.out', '--html', htmlPath, PASSING_FIXTURE],
          io,
          'v-test',
        ),
      ).toBe(1);
      expect(io.err.join('')).toContain('--html and --attest-out must write to different paths');
      expect(io.writes).toEqual([]);
      expect(io.out).toEqual([]);
    }
  });

  it('rejects audit output paths that alias the input spec, signing key, or policy file', () => {
    const htmlSpec = new RecordingIo();
    expect(runCli(['spec.json', '--html', './spec.json'], htmlSpec, 'v-test')).toBe(1);
    expect(htmlSpec.err[0]).toContain('--html must not overwrite the input spec file');
    expect(htmlSpec.writes).toEqual([]);

    const attestKey = new RecordingIo();
    expect(
      runCli(['spec.json', '--attest', './key.pem', '--attest-out', 'key.pem'], attestKey, 'v-test'),
    ).toBe(1);
    expect(attestKey.err[0]).toContain('--attest-out must not overwrite the signing key file');
    expect(attestKey.writes).toEqual([]);

    const htmlPolicy = new RecordingIo();
    htmlPolicy.readImpl = (path) => {
      if (path === './custom-policy.json') return '{}';
      throw new Error('must not read the spec before rejecting output collisions');
    };
    expect(
      runCli(['spec.json', '--policy', './custom-policy.json', '--html', 'custom-policy.json'], htmlPolicy, 'v-test'),
    ).toBe(1);
    expect(htmlPolicy.err[0]).toContain('--html must not overwrite the policy file');
    expect(htmlPolicy.writes).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('rejects case-variant Windows output aliases before reading inputs', () => {
    const htmlSpec = new RecordingIo();
    htmlSpec.readImpl = () => {
      throw new Error('must not read the spec before rejecting output collisions');
    };
    expect(runCli(['spec.json', '--html', 'SPEC.JSON'], htmlSpec, 'v-test')).toBe(1);
    expect(htmlSpec.err[0]).toContain('--html must not overwrite the input spec file');

    const htmlAttest = signingIo();
    htmlAttest.readImpl = () => {
      throw new Error('must not read signing inputs before rejecting output collisions');
    };
    expect(
      runCli(
        ['spec.json', '--attest', 'key.pem', '--attest-out', 'OUT.JSON', '--html', 'out.json'],
        htmlAttest,
        'v-test',
      ),
    ).toBe(1);
    expect(htmlAttest.err.join('')).toContain('--html and --attest-out must write to different paths');

    const ledgerAlias = new RecordingIo();
    ledgerAlias.readImpl = () => {
      throw new Error('must not read ledger inputs before rejecting output collisions');
    };
    expect(
      runCli(['ledger', 'ledger.json', '--sign', 'sign.pem', '--anchor-out', 'LEDGER.JSON'], ledgerAlias, 'v-test'),
    ).toBe(1);
    expect(ledgerAlias.err[0]).toContain('--anchor-out must not overwrite the ledger file');
  });

  it('rejects ledger --anchor-out paths that alias the ledger or signing key', () => {
    const ledgerAlias = new RecordingIo();
    expect(
      runCli(['ledger', 'ledger.json', '--sign', 'sign.pem', '--anchor-out', './ledger.json'], ledgerAlias, 'v-test'),
    ).toBe(1);
    expect(ledgerAlias.err[0]).toContain('--anchor-out must not overwrite the ledger file');
    expect(ledgerAlias.writes).toEqual([]);

    const keyAlias = new RecordingIo();
    expect(
      runCli(['ledger', 'ledger.json', '--sign', './sign.pem', '--anchor-out', 'sign.pem'], keyAlias, 'v-test'),
    ).toBe(1);
    expect(keyAlias.err[0]).toContain('--anchor-out must not overwrite the signing key file');
    expect(keyAlias.writes).toEqual([]);
  });

  it('rejects an oversized --attest signing key without reading it', () => {
    const io = signingIo();
    io.sizeImpl = (path) => (path === 'key.pem' ? MAX_INPUT_BYTES + 1 : 0);
    io.readImpl = (path) => {
      if (path === 'key.pem') throw new Error('must not read oversized key');
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain(`signing key "key.pem" is ${MAX_INPUT_BYTES + 1} bytes, exceeding the input limit`);
    expect(io.writes).toHaveLength(0);
  });

  it('writes a signed bundle next to the unchanged stdout report', () => {
    const io = signingIo();
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.writes).toHaveLength(1);
    expect(io.writes[0]!.path).toBe('b.json');
    const bundle = JSON.parse(io.writes[0]!.text) as Record<string, unknown>;
    expect(bundle['formatVersion']).toBe(1);
    expect(bundle['gateVersion']).toBe('v-test');
    expect(bundle['policyHash']).toBeNull();
    const attestations = bundle['attestations'] as Array<Record<string, unknown>>;
    expect(attestations).toHaveLength(1);
    const attestation = attestations[0]!.attestation as Record<string, unknown>;
    expect(attestation['verdict']).toBe('pass');
    expect(io.out[0]).toContain('Overall: PASS');
  });

  it('preserves the blocked audit report and exit code when the spec has a parse error', () => {
    const rawSpec = '{';
    const plainIo = signingIo();
    plainIo.readImpl = (path) => path === 'spec.json' ? rawSpec : path === 'key.pem' ? pair.privateKeyPem : '';
    const signedIo = signingIo();
    signedIo.readImpl = plainIo.readImpl;

    expect(runCli(['spec.json'], plainIo, 'v-test')).toBe(2);
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', 'spec.json'], signedIo, 'v-test')).toBe(2);
    expect(signedIo.out).toEqual(plainIo.out);
    expect(signedIo.err.join('')).toContain('cannot create attestation bundle');
    expect(signedIo.err.join('')).not.toContain('cannot sign with key');
    expect(signedIo.writes).toEqual([]);
  });

  it('preserves the blocked audit report and omits an attestation for a zero-surface spec', () => {
    const plainIo = signingIo();
    plainIo.readImpl = (path) => path === 'spec.json' ? '[]' : path === 'key.pem' ? pair.privateKeyPem : '';
    const signedIo = signingIo();
    signedIo.readImpl = plainIo.readImpl;

    expect(runCli(['spec.json'], plainIo, 'v-test')).toBe(2);
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', 'spec.json'], signedIo, 'v-test')).toBe(2);
    expect(signedIo.out).toEqual(plainIo.out);
    expect(signedIo.err.join('')).toContain('cannot create attestation bundle: cannot build audit bundle for a report with no surfaces');
    expect(signedIo.writes).toEqual([]);
  });

  it('keeps signing-key failures at exit 1 even when the audit report is blocked', () => {
    const io = signingIo();
    io.readImpl = (path) => path === 'key.pem' ? 'not a pem' : path === 'spec.json' ? '{' : '';
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', 'spec.json'], io, 'v-test')).toBe(1);
    expect(io.err.join('')).toContain('cannot sign with key "key.pem"');
    expect(io.out).toEqual([]);
    expect(io.writes).toEqual([]);
  });

  it('strips control characters from an unattestable surface error before writing stderr', () => {
    let value: unknown = { leaf: true };
    for (let index = 0; index < 254; index += 1) value = { a: value };
    const rawSpec = JSON.stringify([{
      version: '1.0',
      createSurface: {
        surfaceId: 'bad\u001b[2J\nforged',
        components: [{ id: 'root', component: 'Text', value }],
      },
    }]);
    const io = signingIo();
    io.readImpl = (path) => path === 'key.pem' ? pair.privateKeyPem : rawSpec;
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', 'spec.json'], io, 'v-test')).toBe(2);
    expect(io.err.join('')).not.toContain('\u001b');
    expect(io.err.join('')).toContain('cannot create attestation bundle');
    expect(io.err.join('')).toContain('surface "bad[2Jforged"');
    expect(io.err.join('')).toBe(io.err.join('').replace(/\n/g, '') + '\n');
    expect(io.writes).toEqual([]);
  });

  it('embeds the policy hash when --policy a11y is active', () => {
    const io = signingIo();
    expect(
      runCli(['--policy', 'a11y', '--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test'),
    ).toBe(0);
    const bundle = JSON.parse(io.writes[0]!.text) as Record<string, unknown>;
    expect(bundle['policyHash']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('exits 1 when the signing key cannot be read', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'key.pem') throw new Error('ENOENT');
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot read signing key "key.pem"');
  });

  it('exits 1 when the key is not a parseable signing key', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'key.pem') return 'not a pem';
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot sign with key "key.pem"');
  });

  it('exits 1 when the bundle cannot be written', () => {
    const io = signingIo();
    io.writeImpl = () => {
      throw new Error('EACCES');
    };
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot write attestation bundle to "b.json"');
  });
});

describe('keygen and verify (CLI core)', () => {
  let pair: AttestationKeyPair;
  let otherPair: AttestationKeyPair;
  const fixtureText = readFileSync(PASSING_FIXTURE, 'utf8');

  beforeAll(() => {
    pair = generateAttestationKeyPair();
    otherPair = generateAttestationKeyPair();
  });

  function signFixture(version = 'v-test'): string {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'key.pem') return pair.privateKeyPem;
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, version)).toBe(0);
    return io.writes[0]!.text;
  }

  it('keygen writes both PEM files and prints the fingerprint', () => {
    const io = new RecordingIo();
    expect(runCli(['keygen'], io, 'v-test')).toBe(0);
    expect(io.writes.map((w) => w.path).sort()).toEqual(['genui-signing.pem', 'genui-verifying.pem']);
    expect(io.writeModes).toEqual([0o600, undefined]);
    expect(io.writes[0]!.text).toContain('PRIVATE KEY');
    expect(io.writes[1]!.text).toContain('PUBLIC KEY');
    expect(io.out[0]).toContain('wrote signing key: genui-signing.pem');
    expect(io.out[2]).toMatch(/^verifying key fingerprint: sha256:[0-9a-f]{64}\n$/);
  });

  it('keygen creates both key files with exclusive writes', () => {
    const io = new RecordingIo();
    expect(runCli(['keygen'], io, 'v-test')).toBe(0);
    expect(io.exclusiveWrites).toEqual(['genui-signing.pem', 'genui-verifying.pem']);
  });

  it('keygen preserves a signing key created after the existence probes', () => {
    const io = new RecordingIo();
    io.writeImpl = (path) => {
      if (path === 'genui-signing.pem') throw new Error('EEXIST');
    };
    expect(runCli(['keygen'], io, 'v-test')).toBe(1);
    expect(io.exclusiveWrites).toEqual(['genui-signing.pem']);
    expect(io.removed).toEqual([]);
    expect(io.err[0]).toContain('cannot write key files into ".": EEXIST');
  });

  it('keygen writes into the given directory', () => {
    const io = new RecordingIo();
    expect(runCli(['keygen', 'keys'], io, 'v-test')).toBe(0);
    expect(io.writes[0]!.path).toBe(join('keys', 'genui-signing.pem'));
    expect(io.writes[1]!.path).toBe(join('keys', 'genui-verifying.pem'));
  });

  it('keygen rejects empty or whitespace-only directory arguments', () => {
    for (const dir of ['', '   ', '\t']) {
      const io = new RecordingIo();
      expect(runCli(['keygen', dir], io, 'v-test'), JSON.stringify(dir)).toBe(1);
      expect(io.writes, JSON.stringify(dir)).toHaveLength(0);
      expect(io.exclusiveWrites, JSON.stringify(dir)).toHaveLength(0);
      expect(io.err[0], JSON.stringify(dir)).toContain('directory must be a non-empty path');
    }
  });

  it('keygen removes the signing key when writing the verifying key fails', () => {
    const io = new RecordingIo();
    io.writeImpl = (path) => {
      if (path.endsWith('genui-verifying.pem')) throw new Error('ENOSPC');
    };
    expect(runCli(['keygen'], io, 'v-test')).toBe(1);
    expect(io.removed).toEqual(['genui-signing.pem']);
    expect(io.err[0]).toContain('cannot write key files into ".": ENOSPC');

    const stubborn = new RecordingIo();
    stubborn.writeImpl = io.writeImpl;
    stubborn.removeImpl = () => {
      throw new Error('EPERM');
    };
    expect(runCli(['keygen'], stubborn, 'v-test')).toBe(1);
    expect(stubborn.removed).toEqual(['genui-signing.pem']);
    expect(stubborn.err[0]).toContain('cannot write key files into ".": ENOSPC');
  });

  it('keygen refuses to overwrite existing key files', () => {
    const io = new RecordingIo();
    io.existsImpl = (path) => path.endsWith('genui-signing.pem');
    expect(runCli(['keygen'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('refusing to overwrite a signing key');
    expect(io.writes).toHaveLength(0);
  });

  it('keygen reports existence probe failures without writing keys', () => {
    const io = new RecordingIo();
    io.existsImpl = () => {
      throw new Error('EACCES');
    };
    expect(runCli(['keygen', 'keys'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('cannot inspect key files in "keys": EACCES');
    expect(io.writes).toHaveLength(0);
  });

  it('keygen rejects unknown options and extra positionals', () => {
    const io = new RecordingIo();
    expect(runCli(['keygen', '--nope'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('unknown option "--nope"');
    const io2 = new RecordingIo();
    expect(runCli(['keygen', 'a', 'b'], io2, 'v-test')).toBe(1);
    expect(io2.err[0]).toContain('expected at most one directory');
    // explicit "." used to reset the sentinel and silently accept a second directory
    const io3 = new RecordingIo();
    expect(runCli(['keygen', '.', 'keys'], io3, 'v-test')).toBe(1);
    expect(io3.err[0]).toContain('expected at most one directory');
    expect(io3.writes).toHaveLength(0);
  });

  it('verify round-trips a signed bundle with --spec', () => {
    const bundleText = signFixture();
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', PASSING_FIXTURE], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('verified 1 attestation(s) (ed25519, gate v-test)');
    expect(io.out[1]).toContain('input: matches the spec');
    expect(io.out[2]).toContain('verdicts: reproducible');
  });

  it('verify help documents policy-required caller configuration as exit 1', () => {
    const io = new RecordingIo();
    expect(runCli(['verify', '--help'], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('1 usage/caller-configuration or file I/O error');
    expect(io.out[0]).toContain('2 verification failed');
  });

  it('verify exits 2 when the spec has a parse error or an unattestable live surface', () => {
    let value: unknown = { leaf: true };
    for (let index = 0; index < 254; index += 1) value = { a: value };
    const deepSpec = JSON.stringify([{
      version: '1.0',
      createSurface: { surfaceId: 'deep', components: [{ id: 'root', component: 'Text', value }] },
    }]);
    const invalidSpecs: Array<[string, string]> = [
      ['{', 'spec could not be parsed'],
      [deepSpec, 'has no canonical IR hash'],
    ];
    for (const [rawSpec, message] of invalidSpecs) {
      const bundleText = JSON.stringify({
        formatVersion: 1,
        gateVersion: 'v-test',
        inputSha256: runAudit(rawSpec).report.inputSha256,
        policyHash: null,
        attestations: [],
      });
      const io = new RecordingIo();
      io.readImpl = (path) => {
        if (path === 'pub.pem') return pair.publicKeyPem;
        if (path === 'b.json') return bundleText;
        if (path === 'bad-spec.json') return rawSpec;
        throw new Error('unexpected read: ' + path);
      };
      expect(runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', 'bad-spec.json'], io, 'v-test')).toBe(2);
      expect(io.err.join('')).toContain(message);
      expect(io.out).toEqual([]);
    }
  });

  it('strips control characters from artifact gate versions and failure messages (PIT-008 parity)', () => {
    const bundleText = signFixture('v1\u001b[2J\nforged');
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      return bundleText;
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], io, 'v-test')).toBe(0);
    expect(io.out[0]).toBe('verified 1 attestation(s) (ed25519, gate v1[2Jforged)\n');

    const tampered = JSON.parse(bundleText) as {
      attestations: Array<Record<string, unknown>>;
    };
    tampered.attestations[0]!['surfaceId'] = 's\u001b[31m\nforged';
    tampered.attestations[0]!['irHash'] = '0'.repeat(64);
    const failIo = new RecordingIo();
    failIo.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      return JSON.stringify(tampered);
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], failIo, 'v-test')).toBe(2);
    expect(failIo.err.join('')).not.toContain('\u001b');
    expect(failIo.err[0]).toMatch(/^genui-audit: verification failed: [^\n]*\n$/);
    expect(failIo.err[0]).toContain('s[31mforged');
  });

  it('verify enforces MAX_INPUT_BYTES on --spec (same limit as audit mode)', () => {
    const bundleText = signFixture();
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      if (path === 'huge.json') throw new Error('must not read oversized spec');
      return readFileSync(path, 'utf8');
    };
    io.sizeImpl = (path) => (path === 'huge.json' ? MAX_INPUT_BYTES + 1 : 0);
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', 'huge.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain(`spec file "huge.json" is ${MAX_INPUT_BYTES + 1} bytes`);
    expect(io.out).toEqual([]);
  });

  it('verify enforces MAX_INPUT_BYTES on the public key, bundle and custom policy files', () => {
    const bundleText = signFixture();
    for (const [paths, argv, errText] of [
      [new Set(['key.pem']), ['verify', 'b.json', '--key', 'key.pem'], 'public key "key.pem"'],
      [new Set(['b.json']), ['verify', 'b.json', '--key', 'key.pem'], 'bundle "b.json"'],
      [new Set(['pol.json']), ['verify', 'b.json', '--key', 'key.pem', '--policy', 'pol.json'], 'policy file "pol.json"'],
    ] as Array<[Set<string>, string[], string]>) {
      const io = new RecordingIo();
      io.readImpl = (path) => {
        if (paths.has(path)) throw new Error('must not read oversized file');
        if (path === 'key.pem') return pair.publicKeyPem;
        if (path === 'b.json') return bundleText;
        return readFileSync(path, 'utf8');
      };
      io.sizeImpl = (path) => (paths.has(path) ? MAX_INPUT_BYTES + 1 : 0);
      expect(runCli(argv, io, 'v-test')).toBe(1);
      expect(io.err[0]).toContain(`"${[...paths][0]}" is ${MAX_INPUT_BYTES + 1} bytes, exceeding the input limit`);
      expect(io.err[0]).toContain(errText);
      expect(io.out).toEqual([]);
    }
  });

  it('verify checks signatures only without --spec', () => {
    const bundleText = signFixture();
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], io, 'v-test')).toBe(0);
    expect(io.out[1]).toContain('input binding not checked');
  });

  it('verify exits 2 with the wrong key', () => {
    const bundleText = signFixture();
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return otherPair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', PASSING_FIXTURE], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('verification failed');
  });

  it('verify exits 2 for a bundle that is not valid JSON', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return '{not json';
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('bundle is not valid JSON');
  });

  it('verify tolerates a BOM-prefixed bundle instead of reporting invalid JSON', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return '\uFEFF{}';
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], io, 'v-test')).toBe(2);
    expect(io.err.join('')).not.toContain('bundle is not valid JSON');
  });

  it('verify requires --key and rejects unknown options', () => {
    const io = new RecordingIo();
    expect(runCli(['verify', 'b.json'], io, 'v-test')).toBe(1);
    expect(io.err[0]).toContain('Usage: genui-audit verify');
    const io2 = new RecordingIo();
    expect(runCli(['verify', 'b.json', '--nope', 'x'], io2, 'v-test')).toBe(1);
    expect(io2.err[0]).toContain('unknown option "--nope"');
  });

  it('verify exits 1 when the spec or the public key cannot be read', () => {
    const bundleText = signFixture();
    const specIo = new RecordingIo();
    specIo.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      throw new Error('ENOENT');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', 'missing.json'], specIo, 'v-test')).toBe(1);
    expect(specIo.err[0]).toContain('cannot read spec "missing.json"');

    const keyIo = new RecordingIo();
    keyIo.readImpl = (path) => {
      if (path === 'pub.pem') return 'not a pem';
      if (path === 'b.json') return bundleText;
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], keyIo, 'v-test')).toBe(1);
    expect(keyIo.err[0]).toContain('cannot use public key "pub.pem"');
  });

  it('verify exits 1 when the key file or the bundle file cannot be read', () => {
    const keyIo = new RecordingIo();
    keyIo.readImpl = (path) => {
      if (path === 'pub.pem') throw new Error('ENOENT');
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], keyIo, 'v-test')).toBe(1);
    expect(keyIo.err[0]).toContain('cannot read public key "pub.pem"');

    const bundleIo = new RecordingIo();
    bundleIo.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') throw new Error('EACCES');
      return readFileSync(path, 'utf8');
    };
    expect(runCli(['verify', 'b.json', '--key', 'pub.pem'], bundleIo, 'v-test')).toBe(1);
    expect(bundleIo.err[0]).toContain('cannot read bundle "b.json"');
  });

  it('verify requires the policy pack for policy-signed bundles with --spec', () => {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (path === 'key.pem') return pair.privateKeyPem;
      return readFileSync(path, 'utf8');
    };
    expect(
      runCli(['--policy', 'a11y', '--attest', 'key.pem', '--attest-out', 'b.json', PASSING_FIXTURE], io, 'v-test'),
    ).toBe(0);
    const bundleText = io.writes[0]!.text;
    const verifyIo = new RecordingIo();
    verifyIo.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      return readFileSync(path, 'utf8');
    };
    const result = runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', PASSING_FIXTURE], verifyIo, 'v-test');
    expect(result).toBe(1);
    expect(verifyIo.err[0]).toContain('pass --policy');

    const okIo = new RecordingIo();
    okIo.readImpl = (path) => {
      if (path === 'pub.pem') return pair.publicKeyPem;
      if (path === 'b.json') return bundleText;
      return readFileSync(path, 'utf8');
    };
    expect(
      runCli(['verify', 'b.json', '--key', 'pub.pem', '--spec', PASSING_FIXTURE, '--policy', 'a11y'], okIo, 'v-test'),
    ).toBe(0);
  });
});

describe('ledger (方向清单⑤ 取证账本, CLI core)', () => {
  let pair: AttestationKeyPair;
  let otherPair: AttestationKeyPair;

  const ledger = new TxLedger();
  ledger.append('staged', { zone: 'main', proposalId: 'p1', seq: 1, verdict: 'pass' });
  ledger.append('staged', { zone: 'main', proposalId: 'p2', seq: 2, verdict: 'pass' });
  ledger.append('committed', { zone: 'main', proposalId: 'p2', committedSeq: 3 });
  const ledgerText = JSON.stringify(ledger.getEntries());
  const tip = ledger.tip();

  beforeAll(() => {
    pair = generateAttestationKeyPair();
    otherPair = generateAttestationKeyPair();
  });

  function ioWith(files: Record<string, string>): RecordingIo {
    const io = new RecordingIo();
    io.readImpl = (path) => {
      if (Object.hasOwn(files, path)) return files[path]!;
      throw new Error(`ENOENT: ${path}`);
    };
    return io;
  }

  it('inspects an intact ledger and prints count, tip and kinds', () => {
    const io = ioWith({ 'l.json': ledgerText });
    expect(runCli(['ledger', 'l.json'], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain(`ledger intact: 3 entries, tip ${tip}`);
    expect(io.out[1]).toBe('kinds: staged 2, committed 1\n');
  });

  it('inspects an empty ledger without a kinds line', () => {
    const io = ioWith({ 'l.json': '[]' });
    expect(runCli(['ledger', 'l.json'], io, 'v-test')).toBe(0);
    expect(io.out).toEqual(['ledger intact: 0 entries (empty chain)\n']);
  });

  it('strips C0/C1 control characters from untrusted ledger kind names (PIT-008 parity)', () => {
    const hostile = new TxLedger();
    hostile.append('bad\u001b[31m\u009b2J\nforged', { note: 'x' });
    const io = ioWith({ 'l.json': JSON.stringify(hostile.getEntries()) });
    expect(runCli(['ledger', 'l.json'], io, 'v-test')).toBe(0);
    expect(io.out).toHaveLength(2);
    expect(io.out[1]).toBe('kinds: bad[31m2Jforged 1\n');
    expect(io.out.join('')).not.toContain('\u001b');
    expect(io.out.join('')).not.toContain('\u009b');
  });

  it('ledger enforces MAX_INPUT_BYTES on the ledger, signing key, public key and anchor files', () => {
    const signIo = ioWith({ 'l.json': ledgerText, 'key.pem': pair.privateKeyPem });
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], signIo, 'v-test')).toBe(0);
    const anchorText = signIo.writes[0]!.text;
    const cases: Array<[string, string[]]> = [
      ['l.json', ['ledger', 'l.json']],
      ['key.pem', ['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'out.json']],
      ['pub.pem', ['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json']],
      ['a.json', ['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json']],
    ];
    for (const [huge, argv] of cases) {
      const io = ioWith({
        'l.json': ledgerText,
        'key.pem': pair.privateKeyPem,
        'pub.pem': pair.publicKeyPem,
        'a.json': anchorText,
      });
      const baseRead = io.readImpl;
      io.readImpl = (path) => {
        if (path === huge) throw new Error('must not read oversized file');
        return baseRead(path);
      };
      io.sizeImpl = (path) => (path === huge ? MAX_INPUT_BYTES + 1 : 0);
      expect(runCli(argv, io, 'v-test')).toBe(1);
      expect(io.err[0]).toContain(`"${huge}" is ${MAX_INPUT_BYTES + 1} bytes, exceeding the input limit`);
      expect(io.err[0]).toMatch(/^genui-audit ledger: /);
    }
  });

  it('exits 2 for a ledger that is not valid JSON', () => {
    const io = ioWith({ 'l.json': '{not json' });
    expect(runCli(['ledger', 'l.json'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('ledger is not valid JSON');
  });

  it('exits 2 for a shape-error ledger', () => {
    const io = ioWith({ 'l.json': '[{}]' });
    expect(runCli(['ledger', 'l.json'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('entry 0 is not a well-formed chain entry');
  });

  it('exits 2 for a broken chain and names the first broken index', () => {
    const tampered = JSON.parse(ledgerText) as Array<Record<string, unknown>>;
    (tampered[1]!['payload'] as Record<string, unknown>)['zone'] = 'evil';
    const io = ioWith({ 'l.json': JSON.stringify(tampered) });
    expect(runCli(['ledger', 'l.json'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('hash chain broken at entry 1');
  });

  it('signs an anchor over the intact tip with --sign/--anchor-out', () => {
    const io = ioWith({ 'l.json': ledgerText, 'key.pem': pair.privateKeyPem });
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('ledger intact: 3 entries');
    expect(io.out[2]).toContain('anchor written to "a.json": 3 entries, gate v-test');
    expect(io.writes[0]!.path).toBe('a.json');
    const anchor = JSON.parse(io.writes[0]!.text) as Record<string, unknown>;
    expect(anchor['formatVersion']).toBe(1);
    expect(anchor['kind']).toBe('ledger-anchor');
    expect(anchor['tipHash']).toBe(tip);
    expect(anchor['entryCount']).toBe(3);
  });

  it('refuses to sign an anchor over a broken chain', () => {
    const tampered = JSON.parse(ledgerText) as Array<Record<string, unknown>>;
    (tampered[0]!['payload'] as Record<string, unknown>)['seq'] = 99;
    const io = ioWith({ 'l.json': JSON.stringify(tampered), 'key.pem': pair.privateKeyPem });
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], io, 'v-test')).toBe(2);
    expect(io.writes).toHaveLength(0);
  });

  it('verifies an anchor against the ledger with --key/--anchor', () => {
    const signIo = ioWith({ 'l.json': ledgerText, 'key.pem': pair.privateKeyPem });
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], signIo, 'v-test')).toBe(0);
    const anchorText = signIo.writes[0]!.text;
    const io = ioWith({ 'l.json': ledgerText, 'pub.pem': pair.publicKeyPem, 'a.json': anchorText });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], io, 'v-test')).toBe(0);
    expect(io.out[2]).toContain('anchor verified: 3 entries, gate v-test (ed25519)');
  });

  it('ledger tolerates a BOM-prefixed anchor instead of reporting invalid JSON', () => {
    const io = ioWith({ 'l.json': ledgerText, 'pub.pem': pair.publicKeyPem, 'a.json': '\uFEFF{}' });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], io, 'v-test')).toBe(2);
    expect(io.err.join('')).not.toContain('anchor is not valid JSON');
  });

  it('strips control characters from the verified anchor gate version (PIT-008 parity)', () => {
    const anchor = signLedgerAnchor(tip, 3, {
      gateVersion: 'v1\u001b[31m\nforged',
      privateKeyPem: pair.privateKeyPem,
    });
    const io = ioWith({
      'l.json': ledgerText,
      'pub.pem': pair.publicKeyPem,
      'a.json': JSON.stringify(anchor),
    });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], io, 'v-test')).toBe(0);
    expect(io.out[2]).toBe('anchor verified: 3 entries, gate v1[31mforged (ed25519)\n');
  });

  it('exits 2 verifying with the wrong key', () => {
    const signIo = ioWith({ 'l.json': ledgerText, 'key.pem': pair.privateKeyPem });
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], signIo, 'v-test')).toBe(0);
    const io = ioWith({
      'l.json': ledgerText,
      'pub.pem': otherPair.publicKeyPem,
      'a.json': signIo.writes[0]!.text,
    });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('verification failed');
  });

  it('exits 2 when the anchor commits to a different ledger', () => {
    const otherLedger = new TxLedger();
    otherLedger.append('reverted', { zone: 'sidebar' });
    const signIo = ioWith({ 'o.json': JSON.stringify(otherLedger.getEntries()), 'key.pem': pair.privateKeyPem });
    expect(runCli(['ledger', 'o.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], signIo, 'v-test')).toBe(0);
    const io = ioWith({
      'l.json': ledgerText,
      'pub.pem': pair.publicKeyPem,
      'a.json': signIo.writes[0]!.text,
    });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('verification failed');
  });

  it('exits 2 for an anchor that is not valid JSON', () => {
    const io = ioWith({ 'l.json': ledgerText, 'pub.pem': pair.publicKeyPem, 'a.json': 'nope{' });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], io, 'v-test')).toBe(2);
    expect(io.err[0]).toContain('anchor is not valid JSON');
  });

  it('exits 1 for flag misuse: halves, mode combination, unknown options, extra files', () => {
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem'], ioWith({ 'l.json': ledgerText }), 'v-test')).toBe(1);
    expect(runCli(['ledger', 'l.json', '--anchor', 'a.json'], ioWith({ 'l.json': ledgerText }), 'v-test')).toBe(1);
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem'], ioWith({ 'l.json': ledgerText }), 'v-test')).toBe(1);
    expect(runCli(['ledger', 'l.json', '--anchor-out', 'a.json'], ioWith({ 'l.json': ledgerText }), 'v-test')).toBe(1);
    const both = ioWith({ 'l.json': ledgerText, 'key.pem': pair.privateKeyPem, 'pub.pem': pair.publicKeyPem });
    expect(
      runCli(
        ['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json', '--sign', 'key.pem', '--anchor-out', 'o.json'],
        both,
        'v-test',
      ),
    ).toBe(1);
    expect(runCli(['ledger', 'l.json', '--nope'], ioWith({ 'l.json': ledgerText }), 'v-test')).toBe(1);
    expect(runCli(['ledger'], new RecordingIo(), 'v-test')).toBe(1);
    expect(runCli(['ledger', 'a.json', 'b.json'], new RecordingIo(), 'v-test')).toBe(1);
  });

  it('exits 1 when files cannot be read or keys cannot be parsed', () => {
    const missing = new RecordingIo();
    expect(runCli(['ledger', 'missing.json'], missing, 'v-test')).toBe(1);
    expect(missing.err[0]).toContain('cannot read ledger "missing.json"');

    const badPub = ioWith({ 'l.json': ledgerText, 'pub.pem': 'not a pem', 'a.json': '{}' });
    expect(runCli(['ledger', 'l.json', '--key', 'pub.pem', '--anchor', 'a.json'], badPub, 'v-test')).toBe(1);
    expect(badPub.err[0]).toContain('cannot use public key "pub.pem"');

    const badSign = ioWith({ 'l.json': ledgerText, 'key.pem': 'not a pem' });
    expect(runCli(['ledger', 'l.json', '--sign', 'key.pem', '--anchor-out', 'a.json'], badSign, 'v-test')).toBe(1);
    expect(badSign.err[0]).toContain('cannot sign with key "key.pem"');
  });

  it('prints the ledger usage for --help', () => {
    const io = new RecordingIo();
    expect(runCli(['ledger', '--help'], io, 'v-test')).toBe(0);
    expect(io.out[0]).toContain('Usage: genui-audit ledger');
  });
});

describe('ledger (real bin integration)', () => {
  const tmpFiles: string[] = [];

  afterAll(() => {
    for (const file of tmpFiles) {
      try {
        rmSync(file);
      } catch {
        // best effort cleanup
      }
    }
  });

  function runBin(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [join(packageRoot, 'bin', 'genui-audit.mjs'), ...args], {
      encoding: 'utf8',
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('runs keygen -> ledger --sign -> ledger --anchor through the real bin', () => {
    const keyDir = mkdtempSync(join(tmpdir(), 'genui-forensic-key-'));
    const wrongKeyDir = mkdtempSync(join(tmpdir(), 'genui-forensic-wrong-'));
    const ledgerPath = join(packageRoot, 'test', 'tmp-forensic-ledger.json');
    const anchorPath = join(packageRoot, 'test', 'tmp-forensic-anchor.json');
    tmpFiles.push(ledgerPath, anchorPath);
    const ledger = new TxLedger();
    ledger.append('staged', { zone: 'main', proposalId: 'p1', seq: 1, verdict: 'pass' });
    ledger.append('committed', { zone: 'main', proposalId: 'p1', committedSeq: 2, userConfirmed: true });
    writeFileSync(ledgerPath, `${JSON.stringify(ledger.getEntries(), null, 2)}\n`, 'utf8');
    try {
      expect(runBin(['keygen', keyDir]).status).toBe(0);
      expect(runBin(['keygen', wrongKeyDir]).status).toBe(0);

      const inspect = runBin(['ledger', ledgerPath]);
      expect(inspect.status).toBe(0);
      expect(inspect.stdout).toContain('ledger intact: 2 entries');
      expect(inspect.stdout).toContain('kinds: staged 1, committed 1');

      const signed = runBin([
        'ledger', ledgerPath,
        '--sign', join(keyDir, 'genui-signing.pem'),
        '--anchor-out', anchorPath,
      ]);
      expect(signed.status).toBe(0);
      expect(signed.stdout).toContain('anchor written');
      expect(readFileSync(anchorPath, 'utf8')).toContain('"kind": "ledger-anchor"');

      const verified = runBin([
        'ledger', ledgerPath,
        '--key', join(keyDir, 'genui-verifying.pem'),
        '--anchor', anchorPath,
      ]);
      expect(verified.status).toBe(0);
      expect(verified.stdout).toContain('anchor verified: 2 entries');

      const wrongKey = runBin([
        'ledger', ledgerPath,
        '--key', join(wrongKeyDir, 'genui-verifying.pem'),
        '--anchor', anchorPath,
      ]);
      expect(wrongKey.status).toBe(2);
      expect(wrongKey.stderr).toContain('verification failed');
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
      rmSync(wrongKeyDir, { recursive: true, force: true });
    }
  });
});

describe('audit CLI descriptor boundaries', () => {
  it('rejects argv arrays carrying extra named or symbol properties', () => {
    for (const enumerable of [true, false]) {
      const io = new RecordingIo();
      const argv = ['--version'];
      Object.defineProperty(argv, 'extra', { value: '--json', enumerable, configurable: true });
      expect(() => runCli(argv, io, 'v-test')).toThrow(RangeError);
      expect(io.out).toHaveLength(0);
    }
    const symbolArgv = ['--version'];
    (symbolArgv as unknown as Record<symbol, string>)[Symbol('extra')] = '--json';
    expect(() => runCli(symbolArgv, new RecordingIo(), 'v-test')).toThrow(RangeError);
    expect(runCli(['--version'], new RecordingIo(), 'v-test')).toBe(0);
  });

  it('rejects sparse argv proxies before scanning index descriptors', () => {
    const io = new RecordingIo();
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return { configurable: true, enumerable: true, writable: true, value: prop === '0' ? '--version' : 'x' };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => runCli(forged as unknown as string[], io, 'v-test')).toThrow(/cli argv must not be sparse/);
    expect(reads).toBe(0);
    expect(io.out).toEqual([]);
  });

  it('rejects array-backed CLI io even when every method is an own data function', () => {
    const io = Object.assign([] as unknown[], {
      size: () => 0,
      read: () => '',
      write: () => {},
      stdout: () => {},
      stderr: () => {},
    }) as unknown as CliIo;
    expect(() => runCli(['--version'], io, 'v-test')).toThrow(/cli io must be an object/);
    const proto = Object.assign(Object.create(null) as Record<string, unknown>, {
      size: () => 0,
      read: () => '',
      write: () => {},
      stdout: () => {},
      stderr: () => {},
    }) as unknown as CliIo;
    expect(runCli(['--version'], proto, 'v-test')).toBe(0);
  });

  it('rejects listed optional io methods whose descriptors disappear after ownKeys', () => {
    const io: CliIo = {
      size: () => 0,
      read: () => '',
      write: () => {},
      stdout: () => {},
      stderr: () => {},
      exists: () => false,
      remove: () => {},
      writeExclusive: () => {},
    };
    for (const key of ['exists', 'remove', 'writeExclusive'] as const) {
      const hidden = new Proxy(io, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, prop) =>
          prop === key ? undefined : Reflect.getOwnPropertyDescriptor(value, prop),
      });
      expect(() => runCli(['--version'], hidden, 'v-test')).toThrow(
        new RegExp(`cli io\\.${key} must be an own data property`),
      );
    }
    const throwingKeys = new Proxy(io, {
      ownKeys() {
        throw new Error('hostile keys');
      },
    });
    expect(() => runCli(['--version'], throwingKeys, 'v-test')).toThrow(RangeError);
    const withSymbol = { ...io, [Symbol('meta')]: true } as CliIo;
    expect(runCli(['--version'], withSymbol, 'v-test')).toBe(0);
  });

  it('reads argv and io methods via descriptors without running getters', () => {
    const io = new RecordingIo();
    let reads = 0;
    for (const field of ['size', 'read', 'write', 'stdout', 'stderr', 'exists', 'remove'] as const) {
      const hostileIo = new RecordingIo();
      Object.defineProperty(hostileIo, field, {
        enumerable: true,
        get() {
          reads += 1;
          return (io as unknown as Record<string, unknown>)[field];
        },
      });
      expect(() => runCli(['--version'], hostileIo, 'v-test')).toThrow(RangeError);
    }
    const hostileArgv = ['--version'];
    Object.defineProperty(hostileArgv, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return '--version';
      },
    });
    expect(() => runCli(hostileArgv, io, 'v-test')).toThrow(RangeError);
    const { proxy: revokedArgv, revoke: revokeArgv } = Proxy.revocable(['--version'], {});
    revokeArgv();
    expect(() => runCli(revokedArgv, io, 'v-test')).toThrow(RangeError);
    const { proxy: revokedIo, revoke: revokeIo } = Proxy.revocable(new RecordingIo(), {});
    revokeIo();
    expect(() => runCli(['--version'], revokedIo, 'v-test')).toThrow(RangeError);
    expect(() => runCli(['--version'], null as unknown as CliIo, 'v-test')).toThrow(RangeError);
    expect(() => runCli(['--version'], {} as unknown as CliIo, 'v-test')).toThrow(RangeError);
    const badMethodIo = new RecordingIo() as unknown as Record<string, unknown>;
    badMethodIo['read'] = 42;
    expect(() => runCli(['--version'], badMethodIo as unknown as CliIo, 'v-test')).toThrow(RangeError);
    const missingMethodIo = new RecordingIo();
    Object.defineProperty(missingMethodIo, 'size', { value: undefined, enumerable: true });
    expect(() => runCli(['--version'], missingMethodIo, 'v-test')).toThrow(RangeError);
    const optionalIo = new RecordingIo();
    const minimalIo: CliIo = {
      size: () => 0,
      read: () => '',
      write: () => {},
      stdout: () => {},
      stderr: () => {},
    };
    expect(runCli(['--version'], minimalIo, '1.0.0')).toBe(0);
    expect(runCli(['--version'], { ...minimalIo, exists: undefined }, '1.0.1')).toBe(0);
    expect(runCli(['--version'], optionalIo, '1.0.2')).toBe(0);
    expect(() => runCli(null as unknown as string[], io, 'v-test')).toThrow(RangeError);
    expect(() => runCli({} as unknown as string[], io, 'v-test')).toThrow(RangeError);
    expect(() => runCli([42] as unknown as string[], io, 'v-test')).toThrow(RangeError);
    const throwingArgv = new Proxy([] as string[], {
      getOwnPropertyDescriptor() {
        throw new Error('hostile descriptor');
      },
    });
    expect(() => runCli(throwingArgv, io, 'v-test')).toThrow(RangeError);
    const sparseArgv: string[] = [];
    sparseArgv.length = 1;
    expect(() => runCli(sparseArgv, io, 'v-test')).toThrow(RangeError);
    expect(reads).toBe(0);
    const ok = new RecordingIo();
    expect(runCli(['--version'], ok, '9.9.9')).toBe(0);
    expect(ok.out).toEqual(['9.9.9\n']);
  });
});

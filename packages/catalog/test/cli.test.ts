import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCatalog, type Catalog } from '@genui/gate';
import { runCatalogCli, type CatalogCliIo } from '../src';
import { CORE, cleanupTempDirs, evaluateCatalogModule, makeIo, makeTempDir } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupTempDirs);

describe('catalog CLI', () => {
  it('writes a JSON manifest to --out', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const { io, captured } = makeIo();
    const outPath = join(dir, 'catalog.json');
    const code = runCatalogCli([join(dir, 'entry.ts'), '--json', '--out', outPath], io, '0.1.0');
    expect(code).toBe(0);
    const parsed = JSON.parse(captured.written.get(outPath)!) as Catalog;
    expect(() => validateCatalog(parsed)).not.toThrow();
    expect(parsed.Text).toBeDefined();
    expect(captured.stderrText).toContain('generated 12 component catalog entries');
  });

  it('lints an existing JSON manifest with the gate validator', () => {
    const path = 'catalog.json';
    const catalog = {
      Text: {
        propsSchema: {
          type: 'object',
          properties: { label: { type: 'string' } },
          required: ['label'],
          additionalProperties: false,
        },
      },
    } satisfies Catalog;
    expect(() => validateCatalog(catalog)).not.toThrow();
    const { io, captured } = makeIo();
    captured.readable.set(path, JSON.stringify(catalog));
    expect(runCatalogCli(['--lint', path], io, '0.1.0')).toBe(0);
    expect(captured.stdoutText).toContain('OK: catalog manifest is valid (1 component(s))');
    expect(captured.stderrText).toBe('');
  });

  it('rejects malformed JSON and invalid schema through --lint', () => {
    const malformed = makeIo();
    malformed.captured.readable.set('malformed.json', '{');
    expect(runCatalogCli(['--lint', 'malformed.json'], malformed.io, '0.1.0')).toBe(1);
    expect(malformed.captured.stderrText).toContain('is not valid JSON');

    const invalid = makeIo();
    invalid.captured.readable.set(
      'invalid.json',
      JSON.stringify({ Text: { propsSchema: { type: 'object', additionalProperties: 'false' } } }),
    );
    expect(runCatalogCli(['--lint', 'invalid.json'], invalid.io, '0.1.0')).toBe(1);
    expect(invalid.captured.stderrText).toContain('additionalProperties');
    expect(invalid.captured.stdoutText).toBe('');
  });

  it('reports unreadable files and rejects generation options in lint mode', () => {
    const { io, captured } = makeIo();
    const missing = { ...io, read: () => { throw new Error('EACCES: permission denied'); } };
    expect(runCatalogCli(['--lint', 'missing.json'], missing, '0.1.0')).toBe(1);
    expect(captured.stderrText).toContain('cannot read catalog manifest');
    expect(captured.stderrText).toContain('EACCES');

    for (const argv of [
      ['--lint', 'catalog.json', '--json'],
      ['entry.ts', '--lint', 'catalog.json'],
    ]) {
      const conflict = makeIo();
      expect(runCatalogCli(argv, conflict.io, '0.1.0')).toBe(1);
      expect(conflict.captured.stderrText).toContain('--lint cannot be combined');
      expect(conflict.captured.stdoutText).toBe('');
    }
  });

  it('formats forged Error instances without invoking message getters', () => {
    let readGetterCalls = 0;
    const forgedRead = Object.create(Error.prototype) as Error;
    Object.defineProperty(forgedRead, 'message', {
      get() {
        readGetterCalls += 1;
        return 'FORGED_READ';
      },
    });
    const { io: baseIo, captured: readCaptured } = makeIo();
    const readIo = {
      ...baseIo,
      read: () => {
        throw forgedRead;
      },
    };
    expect(runCatalogCli(['--lint', 'catalog.json'], readIo, '0.1.0')).toBe(1);
    expect(readCaptured.stderrText).toContain('cannot read catalog manifest');
    expect(readCaptured.stderrText).not.toContain('FORGED_READ');
    expect(readGetterCalls).toBe(0);

    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    let writeGetterCalls = 0;
    const forgedWrite = Object.create(Error.prototype) as Error;
    Object.defineProperty(forgedWrite, 'message', {
      get() {
        writeGetterCalls += 1;
        throw new Error('GETTER_BOOM');
      },
    });
    const { io: writeBaseIo, captured: writeCaptured } = makeIo();
    const writeIo = {
      ...writeBaseIo,
      write: () => {
        throw forgedWrite;
      },
    };
    expect(runCatalogCli([join(dir, 'entry.ts'), '--out', 'out.json'], writeIo, '0.1.0')).toBe(1);
    expect(writeCaptured.stderrText).toContain('cannot write output file');
    expect(writeCaptured.stderrText).not.toContain('GETTER_BOOM');
    expect(writeGetterCalls).toBe(0);
  });

  it('rejects --out paths that overwrite the entry or tsconfig input', () => {
    const entry = makeIo();
    expect(runCatalogCli(['entry.ts', '--out', './entry.ts'], entry.io, '0.1.0')).toBe(1);
    expect(entry.captured.stderrText).toContain('--out must not overwrite the entry file');
    expect(entry.captured.written.size).toBe(0);

    const tsconfig = makeIo();
    expect(
      runCatalogCli(
        ['entry.ts', '--tsconfig', 'tsconfig.json', '--out', './tsconfig.json'],
        tsconfig.io,
        '0.1.0',
      ),
    ).toBe(1);
    expect(tsconfig.captured.stderrText).toContain('--out must not overwrite the tsconfig file');
    expect(tsconfig.captured.written.size).toBe(0);
  });

  it.runIf(process.platform === 'win32')('rejects case-variant Windows --out aliases of entry and tsconfig', () => {
    const entry = makeIo();
    expect(runCatalogCli(['entry.ts', '--out', 'ENTRY.TS'], entry.io, '0.1.0')).toBe(1);
    expect(entry.captured.stderrText).toContain('--out must not overwrite the entry file');
    expect(entry.captured.written.size).toBe(0);

    const tsconfig = makeIo();
    expect(
      runCatalogCli(
        ['entry.ts', '--tsconfig', 'tsconfig.json', '--out', 'TSCONFIG.JSON'],
        tsconfig.io,
        '0.1.0',
      ),
    ).toBe(1);
    expect(tsconfig.captured.stderrText).toContain('--out must not overwrite the tsconfig file');
    expect(tsconfig.captured.written.size).toBe(0);
  });

  it('accepts a UTF-8 BOM-prefixed manifest in --lint mode', () => {
    const { io, captured } = makeIo();
    captured.readable.set(
      'bom.json',
      '\uFEFF' + JSON.stringify({ Text: { propsSchema: { type: 'object' } } }),
    );
    expect(runCatalogCli(['--lint', 'bom.json'], io, '0.1.0')).toBe(0);
    expect(captured.stdoutText).toContain('OK: catalog manifest is valid (1 component(s))');
    expect(captured.stderrText).toBe('');
  });

  it('strips terminal control characters from --lint schema errors (PIT-008)', () => {
    const evilKey = 'x\u001b[2J\u001b[31mPWN';
    const manifest = { Text: { propsSchema: { type: 'object' }, [evilKey]: true } };
    const { io, captured } = makeIo();
    captured.readable.set('evil.json', JSON.stringify(manifest));
    expect(runCatalogCli(['--lint', 'evil.json'], io, '0.1.0')).toBe(1);
    expect(captured.stderrText).toContain('unknown key');
    expect(captured.stderrText.includes('\u001b')).toBe(false);
  });

  it('prints a TS module to stdout by default and echoes warnings to stderr', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const { io, captured } = makeIo();
    const code = runCatalogCli([join(dir, 'entry.ts')], io, '0.1.0');
    expect(code).toBe(0);
    expect(captured.stdoutText).toContain('export const genuiCatalog: Catalog =');
    const catalog = evaluateCatalogModule(captured.stdoutText);
    expect(() => validateCatalog(catalog)).not.toThrow();
    expect(catalog.Text!.propsSchema.properties!['tone']!.enum).toEqual(['default', 'muted', 'danger']);
    expect(captured.stderrText).toContain('warning: ');
    expect(captured.stderrText).toContain('generated 12 component catalog entries');
  });

  it('supports --map with a custom exported name', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'entry.ts'),
      "export type HostMap = { Text: { text: string } };\n",
      'utf8',
    );
    const { io, captured } = makeIo();
    const code = runCatalogCli([join(dir, 'entry.ts'), '--map', 'HostMap', '--json'], io, '0.1.0');
    expect(code).toBe(0);
    const parsed = JSON.parse(captured.stdoutText) as Catalog;
    expect(Object.keys(parsed)).toEqual(['Text']);
  });

  it('omits additionalProperties with --no-strict', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'entry.ts'),
      "export type GenuiCatalogProps = { Text: { text: string } };\n",
      'utf8',
    );
    const { io, captured } = makeIo();
    const code = runCatalogCli([join(dir, 'entry.ts'), '--json', '--no-strict'], io, '0.1.0');
    expect(code).toBe(0);
    const parsed = JSON.parse(captured.stdoutText) as Catalog;
    expect(parsed.Text!.propsSchema.additionalProperties).toBeUndefined();
  });

  it('reports a clean error (exit 1) when --out cannot be written', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const { io, captured } = makeIo();
    const outPath = join(dir, 'catalog.json');
    const failingIo = {
      ...io,
      write: () => {
        throw new Error('EACCES: permission denied');
      },
    };
    const code = runCatalogCli([join(dir, 'entry.ts'), '--json', '--out', outPath], failingIo, '0.1.0');
    expect(code).toBe(1);
    expect(captured.stderrText).toContain(`error: cannot write output file "${outPath}"`);
    expect(captured.stderrText).toContain('EACCES');
    expect(captured.stdoutText).toBe('');
  });

  it('reports usage errors', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const entry = join(dir, 'entry.ts');
    expect(runCatalogCli([], makeIo().io, '0.1.0')).toBe(1);
    expect(runCatalogCli([join(dir, 'missing.ts')], makeIo().io, '0.1.0')).toBe(1);
    expect(runCatalogCli([entry, '--bogus'], makeIo().io, '0.1.0')).toBe(1);
    expect(runCatalogCli([entry, 'extra-positional'], makeIo().io, '0.1.0')).toBe(1);
    expect(runCatalogCli([entry, '--map'], makeIo().io, '0.1.0')).toBe(1);
    const mapMissing = makeIo();
    expect(runCatalogCli([entry, '--map'], mapMissing.io, '0.1.0')).toBe(1);
    expect(mapMissing.captured.stderrText).toContain('--map requires a value');
    for (const arg of ['-x', '-']) {
      const single = makeIo();
      expect(runCatalogCli([arg], single.io, '0.1.0')).toBe(1);
      expect(single.captured.stderrText).toContain(`unknown flag "${arg}"`);
    }
  });

  it('rejects a following flag as an option value without writing anything', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const entry = join(dir, 'entry.ts');
    const cases: Array<[string[], string]> = [
      [[entry, '--map', '--json'], '--map requires a value'],
      [[entry, '--out', '--json'], '--out requires a value'],
      [[entry, '--tsconfig', '--json'], '--tsconfig requires a value'],
      [[entry, '--out', '-h'], '--out requires a value'],
    ];
    for (const [argv, message] of cases) {
      const { io, captured } = makeIo();
      expect(runCatalogCli(argv, io, '0.1.0'), argv.join(' ')).toBe(1);
      expect(captured.stderrText, argv.join(' ')).toContain(message);
      expect(captured.stdoutText, argv.join(' ')).toBe('');
      expect(captured.written.size, argv.join(' ')).toBe(0);
    }
  });

  it('treats whitespace-only option values as missing instead of reading or writing blank paths', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const entry = join(dir, 'entry.ts');
    for (const flag of ['--map', '--out', '--lint', '--tsconfig']) {
      for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
        const { io, captured } = makeIo();
        expect(runCatalogCli([entry, flag, blank], io, '0.1.0'), `${flag}=${JSON.stringify(blank)}`).toBe(1);
        expect(captured.stderrText, `${flag}=${JSON.stringify(blank)}`).toContain(`${flag} requires a value`);
        expect(captured.stdoutText, `${flag}=${JSON.stringify(blank)}`).toBe('');
        expect(captured.written.size, `${flag}=${JSON.stringify(blank)}`).toBe(0);
      }
    }
  });

  it('rejects blank positional entry paths instead of throwing from catalog derivation', () => {
    for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      const { io, captured } = makeIo();
      expect(runCatalogCli([blank], io, '0.1.0'), JSON.stringify(blank)).toBe(1);
      expect(captured.stderrText, JSON.stringify(blank)).toContain('entry file must be a non-empty path');
      expect(captured.stdoutText, JSON.stringify(blank)).toBe('');
      expect(captured.written.size, JSON.stringify(blank)).toBe(0);
    }
  });

  it('reports a directory entry path as a clean CLI error instead of throwing EISDIR', () => {
    const dir = makeTempDir();
    const { io, captured } = makeIo();
    expect(runCatalogCli([dir], io, '0.1.0')).toBe(1);
    expect(captured.stderrText).toContain('entry path is not a file');
    expect(captured.stdoutText).toBe('');
    expect(captured.written.size).toBe(0);
  });

  it('rejects duplicate value flags instead of silently using the last one', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.ts'), CORE, 'utf8');
    const entry = join(dir, 'entry.ts');
    const cases: Array<[string[], string]> = [
      [[entry, '--map', 'GenuiCatalogProps', '--map', 'OtherMap'], '--map'],
      [[entry, '--out', join(dir, 'a.json'), '--out', join(dir, 'b.json')], '--out'],
      [
        [entry, '--tsconfig', join(dir, 'tsconfig.json'), '--tsconfig', join(dir, 'tsconfig2.json')],
        '--tsconfig',
      ],
    ];
    for (const [argv, flag] of cases) {
      const { io, captured } = makeIo();
      expect(runCatalogCli(argv, io, '0.1.0'), flag).toBe(1);
      expect(captured.stderrText, flag).toContain(`error: duplicate option ${flag}`);
      expect(captured.stdoutText, flag).toBe('');
      expect(captured.written.size, flag).toBe(0);
    }
  });

  it('prints help and version', () => {
    const help = makeIo();
    expect(runCatalogCli(['--help'], help.io, '0.1.0')).toBe(0);
    expect(help.captured.stdoutText).toContain('Usage: genui-catalog');
    const version = makeIo();
    expect(runCatalogCli(['--version'], version.io, '0.1.0')).toBe(0);
    expect(version.captured.stdoutText).toBe('0.1.0\n');
  });

  it('sanitizes stdout and stderr at the IO choke point (PIT-008)', () => {
    const version = makeIo();
    expect(runCatalogCli(['--version'], version.io, '1.0\t\u001b[31m\u009b2J\nFORGED')).toBe(0);
    expect(version.captured.stdoutText).toBe('1.0[31m2JFORGED\n');

    const failure = makeIo();
    expect(
      runCatalogCli(['--lint', 'entry\t\u001b[31m\u009b2J\nFORGED.ts'], failure.io, '0.1.0'),
    ).toBe(1);
    expect(failure.captured.stderrText).toContain('entry[31m2JFORGED.ts');
    expect(failure.captured.stderrText).not.toContain('\nFORGED');
    expect(failure.captured.stderrText).not.toMatch(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
  });
  it('rejects non-string version values before writing output', () => {
    for (const version of [undefined, null, 123, { toString: () => '0.1.0' }] as unknown[]) {
      const { io, captured } = makeIo();
      expect(() => runCatalogCli(['--version'], io, version as string)).toThrow(
        /catalog: version must be an own data string/,
      );
      expect(captured.stdoutText).toBe('');
      expect(captured.written.size).toBe(0);
    }
  });

  it('rejects blank version values before writing output', () => {
    for (const version of ['', '   ', '\t', '\u001b']) {
      const { io, captured } = makeIo();
      expect(() => runCatalogCli(['--version'], io, version), JSON.stringify(version)).toThrow(
        /catalog: version must be a non-empty string/,
      );
      expect(captured.stdoutText).toBe('');
      expect(captured.written.size).toBe(0);
    }
  });

  it('rejects argv arrays carrying extra named or symbol properties', () => {
    for (const enumerable of [true, false]) {
      const argv = ['--help'];
      Object.defineProperty(argv, 'extra', { value: '--version', enumerable, configurable: true });
      expect(() => runCatalogCli(argv, makeIo().io, '0.1.0')).toThrow(RangeError);
    }
    const symbolArgv = ['--help'];
    (symbolArgv as unknown as Record<symbol, string>)[Symbol('extra')] = '--version';
    expect(() => runCatalogCli(symbolArgv, makeIo().io, '0.1.0')).toThrow(RangeError);
    expect(runCatalogCli(['--help'], makeIo().io, '0.1.0')).toBe(0);
  });

  it('rejects sparse argv proxies before scanning index descriptors', () => {
    const { io } = makeIo();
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
    expect(() => runCatalogCli(forged as unknown as string[], io, '0.1.0')).toThrow(/argv must not be sparse/);
    expect(reads).toBe(0);
  });

  it('reads argv and io via own descriptors without running getters', () => {
    let reads = 0;
    const { io } = makeIo();
    for (const method of ['stdout', 'stderr', 'read', 'write'] as const) {
      const hostile: Record<string, unknown> = { ...io };
      Object.defineProperty(hostile, method, {
        enumerable: true,
        get() {
          reads += 1;
          return io[method];
        },
      });
      expect(() => runCatalogCli(['--help'], hostile as unknown as CatalogCliIo, '0.1.0'), method).toThrow(/own data/);
    }
    const revokedIo = Proxy.revocable(io, {});
    revokedIo.revoke();
    expect(() => runCatalogCli(['--help'], revokedIo.proxy, '0.1.0')).toThrow(/own data/);
    expect(() => runCatalogCli(['--help'], { ...io, stdout: 'nope' } as unknown as CatalogCliIo, '0.1.0')).toThrow(/own data/);
    expect(() => runCatalogCli(['--help'], null as unknown as CatalogCliIo, '0.1.0')).toThrow(/own data/);
    const arrayIo = Object.assign([], io) as unknown as CatalogCliIo;
    expect(() => runCatalogCli(['--help'], arrayIo, '0.1.0')).toThrow(/own data/);

    const hostileArgv: unknown[] = ['--help'];
    Object.defineProperty(hostileArgv, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return '--help';
      },
    });
    expect(() => runCatalogCli(hostileArgv as string[], io, '0.1.0')).toThrow(/own data/);
    expect(() => runCatalogCli(['--help', 123 as unknown as string], io, '0.1.0')).toThrow(/own data/);
    expect(() => runCatalogCli(new Array(1) as string[], io, '0.1.0')).toThrow(/own data/);
    const revokedArgv = Proxy.revocable(['--help'], {});
    revokedArgv.revoke();
    expect(() => runCatalogCli(revokedArgv.proxy, io, '0.1.0')).toThrow(/own data/);
    expect(reads).toBe(0);

    const out: string[] = [];
    const boundIo: CatalogCliIo & { sink?: string[] } = {
      stdout(this: { sink?: string[] }, text: string) {
        (this.sink ??= []).push(text);
        out.push(...this.sink);
      },
      stderr() {},
      read() {
        return '';
      },
      write() {},
    };
    boundIo.sink = [];
    expect(runCatalogCli(['--help'], boundIo, '0.1.0')).toBe(0);
    expect(out.join('')).toContain('Usage: genui-catalog');
  });

  it('rejects non-plain CLI io records while keeping null-prototype io', () => {
    const makeBase = () => ({
      stdout: () => undefined,
      stderr: () => undefined,
      read: () => '',
      write: () => undefined,
    });
    class Io {
      stdout = () => undefined;
      stderr = () => undefined;
      read = () => '';
      write = () => undefined;
    }
    for (const io of [Object.assign(new Date(0), makeBase()), new Io()]) {
      expect(() => runCatalogCli(['--help'], io as unknown as CatalogCliIo, '0.1.0')).toThrow(
        /catalog: io must be a plain object/,
      );
    }
    const out: string[] = [];
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, makeBase(), {
      stdout: (text: string) => out.push(text),
    });
    expect(runCatalogCli(['--help'], nullProto as unknown as CatalogCliIo, '0.1.0')).toBe(0);
    expect(out.join('')).toContain('Usage: genui-catalog');
  });
});

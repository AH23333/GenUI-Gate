import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readBoundedUtf8File } from '../src/file-io';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'genui-audit-file-io-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('readBoundedUtf8File', () => {
  it('reads UTF-8 files at the byte limit', () => {
    const path = join(makeTempDir(), 'input.json');
    writeFileSync(path, 'é🙂', 'utf8');
    expect(readBoundedUtf8File(path, Buffer.byteLength('é🙂', 'utf8'))).toBe('é🙂');
  });

  it('rejects files that are not valid UTF-8 instead of replacing bytes', () => {
    const path = join(makeTempDir(), 'invalid.json');
    writeFileSync(path, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]));
    expect(() => readBoundedUtf8File(path, 1024)).toThrow('input is not valid UTF-8');
  });

  it('preserves a UTF-8 BOM so input bytes round-trip unchanged', () => {
    const path = join(makeTempDir(), 'bom.json');
    const bytes = Buffer.from('\uFEFF{"a":1}', 'utf8');
    writeFileSync(path, bytes);
    expect(readBoundedUtf8File(path, bytes.length)).toBe('\uFEFF{"a":1}');
  });

  it('rejects files larger than the configured limit', () => {
    const path = join(makeTempDir(), 'input.json');
    writeFileSync(path, '123456789', 'utf8');
    expect(() => readBoundedUtf8File(path, 8)).toThrow('exceeding the limit of 8 bytes');
  });

  it('rejects non-regular paths instead of reading devices or pipes', () => {
    expect(() => readBoundedUtf8File(makeTempDir(), 8)).toThrow('input is not a regular file');
  });

  it('rejects invalid byte limits', () => {
    expect(() => readBoundedUtf8File('unused', -1)).toThrow('byte limit must be a non-negative safe integer');
  });
});

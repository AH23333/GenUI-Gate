import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateCatalog } from '../src';
import { cleanupTempDirs, makeTempDir } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupTempDirs);

describe('catalog generation from the filesystem', () => {
  it('resolves Props types imported across files', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'props.ts'),
      "export interface TextProps { text: string; tone: 'default' | 'muted' }\n",
      'utf8',
    );
    writeFileSync(
      join(dir, 'entry.ts'),
      "import type { TextProps } from './props';\nexport type GenuiCatalogProps = { Text: TextProps };\n",
      'utf8',
    );
    const result = generateCatalog({ entryPath: join(dir, 'entry.ts') });
    expect(result.componentCount).toBe(1);
    expect(result.catalog.Text).toEqual({
      propsSchema: {
        type: 'object',
        properties: { text: { type: 'string' }, tone: { enum: ['default', 'muted'] } },
        required: ['text', 'tone'],
        additionalProperties: false,
      },
    });
  });

  it('resolves path aliases through a tsconfig', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'props.ts'),
      "export interface TextProps { text: string }\n",
      'utf8',
    );
    writeFileSync(
      join(dir, 'entry.ts'),
      "import type { TextProps } from '@/props';\nexport type GenuiCatalogProps = { Text: TextProps };\n",
      'utf8',
    );
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['./*'] },
          strict: true,
        },
      }),
      'utf8',
    );
    const result = generateCatalog({
      entryPath: join(dir, 'entry.ts'),
      tsconfigPath: join(dir, 'tsconfig.json'),
    });
    expect(result.componentCount).toBe(1);
    expect(result.catalog.Text!.propsSchema.required).toEqual(['text']);
  });
});

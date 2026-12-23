import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Catalog } from '@genui/gate';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { runCatalogCli, generateCatalog, type CatalogCliIo, type GenerateOptions, type GenerateResult } from '../src';

export function evaluateCatalogModule(source: string): Catalog {
  const output = transpileModule(source, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as Record<string, unknown> };
  new Function('exports', 'module', output)(module.exports, module);
  return module.exports['genuiCatalog'] as Catalog;
}

export const CORE = `
export interface ColumnProps {
  gap?: number;
  align?: 'start' | 'center' | 'end';
  ariaLabel?: string;
}
export interface TextProps {
  text: string;
  tone: 'default' | 'muted' | 'danger';
  lines?: 1 | 2 | 3;
}
export type RowProps = {
  columns: string[];
  wrap: boolean;
  disabled?: true;
};
export interface BannerProps extends ColumnProps {
  variant: 'info' | 'warn';
}
export type MixedProps = ColumnProps & { variant: 'info' | 'warn' };
export interface CallbackProps {
  onClick?: () => void;
  label: string;
}
export type LooseProps = { [key: string]: number; known?: string };
export interface ClockProps {
  clock: { getTime(): number; toISO(): string };
}
export enum Direction { Up = 'up', Down = 'down' }
export interface NavProps { direction: Direction; count: 1 | 2 }
export interface NullUnionProps { value: string | null }
export interface AnyProps { payload: unknown; raw: any }
export interface NeverShowProps { neverShow?: undefined; keep: boolean }
export type GenuiCatalogProps = {
  Column: ColumnProps;
  Text: TextProps;
  Row: RowProps;
  Banner: BannerProps;
  Mixed: MixedProps;
  Callback: CallbackProps;
  Loose: LooseProps;
  Clock: ClockProps;
  Nav: NavProps;
  NullUnion: NullUnionProps;
  Any: AnyProps;
  NeverShow: NeverShowProps;
};
`;

export function generateFromSource(source: string, overrides: Partial<GenerateOptions> = {}): GenerateResult {
  return generateCatalog({ source, ...overrides });
}

const tempDirs: string[] = [];

export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'genui-catalog-'));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface CapturedIo {
  stdoutText: string;
  stderrText: string;
  readable: Map<string, string>;
  written: Map<string, string>;
}

export function makeIo(): { io: CatalogCliIo; captured: CapturedIo } {
  const stdoutParts: string[] = [];
  const stderrParts: string[] = [];
  const readable = new Map<string, string>();
  const written = new Map<string, string>();
  const captured: CapturedIo = {
    get stdoutText() {
      return stdoutParts.join('');
    },
    get stderrText() {
      return stderrParts.join('');
    },
    readable,
    written,
  };
  const io: CatalogCliIo = {
    stdout: (text: string) => {
      stdoutParts.push(text);
    },
    stderr: (text: string) => {
      stderrParts.push(text);
    },
    read: (path: string) => {
      const text = readable.get(path);
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    write: (path: string, text: string) => {
      written.set(path, text);
    },
  };
  return { io, captured };
}

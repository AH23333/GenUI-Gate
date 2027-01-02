/**
 * Seed corpus for text-mode targets: the 53 official A2UI fixtures.
 * Corpus mutation gives the fuzzer structurally-realistic inputs instead
 * of starting from pure noise.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const CORPUS_ROOT: string = fileURLToPath(
  new URL('../../adapter-a2ui/test/fixtures/official', import.meta.url),
);

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...collectFiles(path));
    } else {
      out.push(path);
    }
  }
  return out;
}

let cache: string[] | null = null;

/** All official fixture texts (file contents, order = sorted directory walk — deterministic across platforms). */
export function loadCorpusTexts(): string[] {
  if (cache !== null) return cache;
  const texts: string[] = [];
  for (const path of collectFiles(CORPUS_ROOT)) {
    const text = readFileSync(path, 'utf8');
    if (text.length > 0) texts.push(text);
  }
  cache = texts;
  return texts;
}

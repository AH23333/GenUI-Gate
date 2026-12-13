/**
 * Hostile input generation for the fuzz harness.
 *
 * Two layers:
 *  - `randomJsonValue` — depth-bounded structured generation with hostile
 *    atoms (`__proto__` keys, control characters, lone surrogates, 2^53,
 *    -0, huge exponents, emoji). Values are valid JSON by construction so
 *    targets can assert "no throw" invariants that the contracts promise.
 *  - `mutateText` / `randomText` — byte/char level mutation of corpus seeds
 *    and synthetic text for the raw-text boundaries (CLI input, MCP lines,
 *    A2UI spec text). Mutations stay in the string domain (no encoding
 *    assumptions); JSON-destroying edits are the point.
 */

import type { JsonValue } from '@genui/ir';
import type { Rng } from './rng';

const HOSTILE_STRINGS: readonly string[] = [
  '',
  '__proto__',
  'constructor',
  'prototype',
  'length',
  'toString',
  'hasOwnProperty',
  'pollution',
  '\u0000\u0001\u001b\u007f',
  '\r\n\t',
  '"quote"',
  '\\backslash\\',
  'emoji-\u{1f600}-\u{1f9ff}',
  'surrogate-\ud800-alone',
  'e\u0301 combining',
  'RTL-\u202e-override',
  'A'.repeat(1024),
];

const HOSTILE_KEYS: readonly string[] = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'length',
  '0',
  '-1',
  'a'.repeat(64),
  '\u0000null',
  'emoji-\u{1f4a9}',
];

const HOSTILE_NUMBERS: readonly number[] = [
  0,
  -0,
  1,
  -1,
  53,
  1e21,
  -1e21,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  0.1,
  1 / 3,
  1e-7,
  123456789.123456789,
];

const MUTATION_CHARS: readonly string[] = [
  '{',
  '}',
  '[',
  ']',
  '"',
  "'",
  '\\',
  ':',
  ',',
  ' ',
  '\n',
  '\r',
  '\t',
  '\u0000',
  '\u007f',
  '\u{1f600}',
  '0',
  '-',
  '.',
  'e',
  'n',
  'a',
  'z',
];

function randomShortString(rng: Rng): string {
  if (rng.chance(0.5)) return rng.pick(HOSTILE_STRINGS);
  const length = rng.int(16);
  let out = '';
  for (let i = 0; i < length; i++) out += rng.pick(MUTATION_CHARS);
  return out;
}

function randomLongString(rng: Rng): string {
  const length = 256 + rng.int(2048);
  let out = '';
  for (let i = 0; i < length; i++) out += rng.pick(MUTATION_CHARS);
  return out;
}

function randomKey(rng: Rng): string {
  if (rng.chance(0.5)) return rng.pick(HOSTILE_KEYS);
  return randomShortString(rng);
}

/**
 * Depth-bounded random JSON value (valid JSON by construction: finite
 * numbers, no undefined/functions/cycles). Depth = max nesting of
 * arrays/objects still allowed at this point.
 */
export function randomJsonValue(rng: Rng, maxDepth: number): JsonValue {
  if (maxDepth <= 0 || rng.chance(0.45)) {
    const atom = rng.int(5);
    if (atom === 0) return null;
    if (atom === 1) return rng.chance(0.5);
    if (atom === 2) return rng.chance(0.5) ? rng.int(10000) : rng.pick(HOSTILE_NUMBERS);
    if (atom === 3) return rng.chance(0.8) ? randomShortString(rng) : randomLongString(rng);
    const small: number[] = [];
    const breadth = rng.int(4);
    for (let i = 0; i < breadth; i++) small.push(rng.int(100));
    return small;
  }
  if (rng.chance(0.5)) {
    const array: JsonValue[] = [];
    const breadth = rng.int(6);
    for (let i = 0; i < breadth; i++) array.push(randomJsonValue(rng, maxDepth - 1));
    return array;
  }
  const object: Record<string, JsonValue> = {};
  const breadth = rng.int(6);
  for (let i = 0; i < breadth; i++) {
    const key = randomKey(rng);
    // defineProperty, not assignment: `obj['__proto__'] = v` pollutes the
    // prototype instead of creating an own property, and the result would no
    // longer be JSON-representable (canonicalize rightly rejects it). JSON.parse
    // semantics — own, enumerable, writable, configurable — is the model.
    Object.defineProperty(object, key, {
      value: randomJsonValue(rng, maxDepth - 1),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return object;
}

/** Synthetic hostile text of exactly `length` UTF-16 code units (not necessarily valid JSON — that is the point). */
export function randomText(rng: Rng, length: number): string {
  let out = '';
  while (out.length < length) {
    const next = rng.pick(MUTATION_CHARS);
    // an astral pick (2 code units) at the tail would overshoot; a BMP
    // stand-in keeps the exact code-unit-length contract
    out += out.length + next.length > length ? '0' : next;
  }
  return out;
}

/** Mutate a corpus seed text: byte-level surgery, chunk ops, char injection. */
export function mutateText(rng: Rng, text: string, mutations: number): string {
  let out = text;
  for (let i = 0; i < mutations; i++) {
    const op = rng.int(6);
    const pos = rng.int(out.length + 1);
    switch (op) {
      case 0: {
        // insert random chars
        const count = 1 + rng.int(32);
        let chunk = '';
        for (let k = 0; k < count; k++) chunk += rng.pick(MUTATION_CHARS);
        out = out.slice(0, pos) + chunk + out.slice(pos);
        break;
      }
      case 1: {
        // delete a chunk
        const size = 1 + rng.int(Math.min(256, out.length - pos + 1));
        out = out.slice(0, pos) + out.slice(pos + size);
        break;
      }
      case 2: {
        // duplicate + splice a chunk elsewhere
        if (out.length === 0) break;
        const srcPos = rng.int(out.length);
        const srcSize = 1 + rng.int(Math.min(128, out.length - srcPos));
        const chunk = out.slice(srcPos, srcPos + srcSize);
        out = out.slice(0, pos) + chunk + out.slice(pos);
        break;
      }
      case 3: {
        // truncate
        out = out.slice(0, pos);
        break;
      }
      case 4: {
        // swap two chars (or inject if out of range)
        if (out.length >= 2 && pos < out.length - 1) {
          const a = out[pos];
          const b = out[pos + 1];
          out = out.slice(0, pos) + b + a + out.slice(pos + 2);
        } else {
          out += rng.pick(MUTATION_CHARS);
        }
        break;
      }
      default: {
        // overwrite a char in place
        if (out.length > 0 && pos < out.length) {
          out = out.slice(0, pos) + rng.pick(MUTATION_CHARS) + out.slice(pos + 1);
        }
        break;
      }
    }
  }
  return out;
}

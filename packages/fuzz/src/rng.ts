/**
 * Deterministic PRNG for the fuzz harness.
 *
 * Every fuzz iteration derives its input purely from (seed, target, index)
 * via `seedRng`, so any finding is exactly reproducible with the printed
 * seed + target + index — no sequential state, no replay ambiguity.
 */

export interface Rng {
  /** Next raw 32-bit value. */
  nextUint32(): number;
  /** Uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
  /** Uniform pick from a non-empty list. */
  pick<T>(items: readonly T[]): T;
  /** True with probability p. */
  chance(p: number): boolean;
}

/** xmur3 string hash — seeds the 32-bit state from arbitrary text. */
function xmur3(str: string): () => number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
}

/** mulberry32 — small, fast, well-distributed 32-bit PRNG. */
function mulberry32(a: number): () => number {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    // >>> 0 only: a trailing | 0 would re-sign the value and negative
    // rand() % length would index arrays out of range.
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** Build a deterministic RNG from arbitrary string parts (joined with ':'). */
export function seedRng(...parts: string[]): Rng {
  const next = xmur3(parts.join(':'));
  const rand = mulberry32(next());
  return {
    nextUint32: () => rand(),
    int: (maxExclusive: number) => {
      if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
        throw new RangeError(`int() expects a positive safe integer, got ${maxExclusive}`);
      }
      if (maxExclusive <= 0x100000000) return rand() % maxExclusive;
      // One 32-bit draw cannot cover > 2^32 values; build a 53-bit draw and
      // reject the short tail so the result stays uniform across the range.
      const random53Range = 0x20000000000000;
      const limit = Math.floor(random53Range / maxExclusive) * maxExclusive;
      for (;;) {
        const value = (rand() & 0x1fffff) * 0x100000000 + rand();
        if (value < limit) return value % maxExclusive;
      }
    },
    pick: <T>(items: readonly T[]): T => {
      if (items.length === 0) throw new RangeError('pick() of empty list');
      const item: T | undefined = items[rand() % items.length];
      if (item === undefined) throw new RangeError('pick() index out of range');
      return item;
    },
    chance: (p: number) => rand() / 0x100000000 < p,
  };
}

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isJsonValue } from '@genui/ir';
import { loadCorpusTexts } from '../src/corpus';
import { mutateText, randomJsonValue, randomText } from '../src/gen';
import { seedRng } from '../src/rng';
import {
  InvariantViolation,
  makeIterationInput,
  runAllTargets,
  runFuzzTarget,
  type FuzzTarget,
  type RunOptions,
} from '../src/runner';
import { coerceIrNode, FUZZ_TARGETS } from '../src/targets';

const SMOKE_OPTIONS = (iterations: number): RunOptions => ({
  seed: 'fuzz-smoke',
  iterations,
  timeBudgetMs: 10_000,
  corpusTexts: loadCorpusTexts(),
});

describe('rng', () => {
  it('same seed produces identical sequences; different seeds diverge', () => {
    const a = seedRng('seed', 'a', '0');
    const b = seedRng('seed', 'a', '0');
    const c = seedRng('seed', 'a', '1');
    for (let i = 0; i < 16; i++) {
      expect(a.nextUint32()).toBe(b.nextUint32());
    }
    const first = a.nextUint32();
    const other = c.nextUint32();
    expect(first).not.toBe(other);
  });

  it('int/pick respect bounds and fail loud on misuse', () => {
    const rng = seedRng('bounds');
    expect(rng.int(1)).toBe(0);
    for (let i = 0; i < 64; i++) {
      const value = rng.int(100);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(100);
    }
    expect(() => rng.int(0)).toThrow(RangeError);
    expect(() => rng.pick([])).toThrow(RangeError);
    expect(rng.pick([7])).toBe(7);
  });

  it('int covers ranges above 32 bits and rejects non-safe bounds', () => {
    const rng = seedRng('wide-range');
    const upper = 2 ** 40;
    let sawHigh = false;
    for (let i = 0; i < 64; i++) {
      const value = rng.int(upper);
      expect(Number.isSafeInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(upper);
      if (value >= 2 ** 32) sawHigh = true;
    }
    expect(sawHigh).toBe(true);
    expect(() => rng.int(2 ** 53)).toThrow(RangeError);
    expect(() => rng.int(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
  });
});

describe('gen', () => {
  it('randomJsonValue respects the depth bound and produces JSON-safe values', () => {
    const measure = (value: unknown, depth: number): number => {
      let max = depth;
      if (Array.isArray(value)) {
        for (const entry of value) {
          const child = measure(entry, depth + 1);
          if (child > max) max = child;
        }
        return max;
      }
      if (typeof value === 'object' && value !== null) {
        const entries: unknown[] = Object.values(value as Record<string, unknown>);
        for (const entry of entries) {
          const child = measure(entry, depth + 1);
          if (child > max) max = child;
        }
      }
      return max;
    };
    for (let i = 0; i < 30; i++) {
      const value = randomJsonValue(seedRng('depth-test', String(i)), 5);
      // maxDepth bounds the recursive container nesting; the terminal "atom"
      // may itself be a flat number array, hence the +1
      expect(measure(value, 0)).toBeLessThanOrEqual(6);
      // valid JSON by construction: stringify→parse→stringify is stable
      // (identity modulo -0, whose sign JSON cannot carry by design)
      const text = JSON.stringify(value);
      expect(JSON.stringify(JSON.parse(text))).toBe(text);
    }
  });

  it('mutateText is deterministic and stays in the string domain', () => {
    const text = '{"a":[1,2,3],"b":"x"}';
    const first = mutateText(seedRng('mut', '0'), text, 5);
    const second = mutateText(seedRng('mut', '0'), text, 5);
    expect(first).toBe(second);
    expect(typeof first).toBe('string');
    expect(mutateText(seedRng('mut', '1'), '', 8)).toBeTypeOf('string');
  });

  it('randomText produces the requested length', () => {
    const text = randomText(seedRng('text'), 100);
    expect(text).toHaveLength(100);
  });
});

describe('harness mechanics', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const invariantCanary: FuzzTarget = {
    name: 'canary-invariant',
    description: 'throws InvariantViolation every iteration',
    input: 'value',
    allowedErrors: [],
    run: () => {
      throw new InvariantViolation('boom');
    },
  };

  it('iteration input derivation is a pure function of seed/target/index', () => {
    const options: RunOptions = { seed: 'pure', iterations: 4, timeBudgetMs: 60_000 };
    for (const target of FUZZ_TARGETS) {
      for (let index = 0; index < 4; index++) {
        const first = makeIterationInput(target, options, index);
        const second = makeIterationInput(target, options, index);
        expect(second).toEqual(first);
        if (target.input === 'text') {
          expect(typeof first).toBe('string');
        } else {
          // structured JSON value: a bare string atom is legal here, a raw
          // corpus mutation is not — both must still be JSON-safe
          expect(isJsonValue(first)).toBe(true);
        }
      }
    }
  });

  it('InvariantViolation is recorded as an invariant finding', () => {
    const result = runFuzzTarget(invariantCanary, { seed: 's', iterations: 3, timeBudgetMs: 60_000 });
    expect(result.iterations).toBe(3);
    expect(result.findings).toHaveLength(3);
    expect(result.findings[0]!.kind).toBe('invariant');
    expect(result.findings[0]!.message).toBe('boom');
  });

  it('non-declared errors are unexpected-throw findings; string throws included', () => {
    const typeErrorCanary: FuzzTarget = {
      name: 'canary-type',
      description: 'throws TypeError every iteration',
      input: 'value',
      allowedErrors: [],
      run: () => {
        throw new TypeError('nope');
      },
    };
    const result = runFuzzTarget(typeErrorCanary, { seed: 's', iterations: 1, timeBudgetMs: 60_000 });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.kind).toBe('unexpected-throw');
    expect(result.findings[0]!.errorName).toBe('TypeError');

    const stringCanary: FuzzTarget = {
      name: 'canary-string',
      description: 'throws a bare string every iteration',
      input: 'value',
      allowedErrors: [],
      run: () => {
        throw 'oops';
      },
    };
    const stringResult = runFuzzTarget(stringCanary, { seed: 's', iterations: 1, timeBudgetMs: 60_000 });
    expect(stringResult.findings).toHaveLength(1);
    expect(stringResult.findings[0]!.kind).toBe('unexpected-throw');
    expect(stringResult.findings[0]!.errorName).toBe('string');
  });

  it('records hostile thrown values as findings without letting classification or formatting throw', () => {
    const hostileObjectTarget: FuzzTarget = {
      name: 'canary-hostile-object',
      description: 'throws an object whose toString throws',
      input: 'value',
      allowedErrors: [],
      run: () => {
        throw {
          toString() {
            throw new Error('toString exploded');
          },
        };
      },
    };
    const objectResult = runFuzzTarget(hostileObjectTarget, { seed: 's', iterations: 1, timeBudgetMs: 60_000 });
    expect(objectResult.findings).toHaveLength(1);
    expect(objectResult.findings[0]!.kind).toBe('unexpected-throw');
    expect(objectResult.findings[0]!.errorName).toBe('object');
    expect(objectResult.findings[0]!.message).toBe('non-Error thrown: <object>');

    const hostileError = new Error('placeholder');
    Object.defineProperty(hostileError, 'message', {
      configurable: true,
      get() {
        throw new Error('message exploded');
      },
    });
    Object.defineProperty(hostileError, 'name', {
      configurable: true,
      get() {
        throw new Error('name exploded');
      },
    });
    const errorTarget: FuzzTarget = {
      name: 'canary-hostile-error',
      description: 'throws an Error whose message/name getters throw',
      input: 'value',
      allowedErrors: [],
      run: () => {
        throw hostileError;
      },
    };
    const errorResult = runFuzzTarget(errorTarget, { seed: 's', iterations: 1, timeBudgetMs: 60_000 });
    expect(errorResult.findings).toHaveLength(1);
    expect(errorResult.findings[0]!.kind).toBe('unexpected-throw');
    expect(errorResult.findings[0]!.errorName).toBe('Error');
    expect(errorResult.findings[0]!.message).toBe('Error');

    const hostileProxy = new Proxy(new Error('proxied'), {
      getPrototypeOf() {
        throw new Error('prototype exploded');
      },
    });
    const proxyTarget: FuzzTarget = {
      name: 'canary-hostile-proxy',
      description: 'throws an Error proxy whose prototype trap throws',
      input: 'value',
      allowedErrors: [],
      run: () => {
        throw hostileProxy;
      },
    };
    const proxyResult = runFuzzTarget(proxyTarget, { seed: 's', iterations: 1, timeBudgetMs: 60_000 });
    expect(proxyResult.findings).toHaveLength(1);
    expect(proxyResult.findings[0]!.kind).toBe('unexpected-throw');
    expect(proxyResult.findings[0]!.message).toContain('non-Error thrown');
  });

  it('declared allowed errors are not findings', () => {
    const allowedCanary: FuzzTarget = {
      name: 'canary-allowed',
      description: 'throws a declared RangeError every iteration',
      input: 'value',
      allowedErrors: [RangeError],
      run: () => {
        throw new RangeError('declared fail-loud');
      },
    };
    const result = runFuzzTarget(allowedCanary, { seed: 's', iterations: 5, timeBudgetMs: 60_000 });
    expect(result.findings).toHaveLength(0);
    expect(result.iterations).toBe(5);
  });

  it('findings are persisted as JSON artifacts with repro fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'genui-fuzz-artifacts-'));
    tempDirs.push(dir);
    const result = runFuzzTarget(invariantCanary, {
      seed: 'artifact-seed',
      iterations: 1,
      timeBudgetMs: 60_000,
      artifactDir: dir,
    });
    expect(result.findings).toHaveLength(1);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^canary-invariant-0-[0-9a-f]{12}\.json$/);
    const artifact = JSON.parse(readFileSync(join(dir, files[0]!), 'utf8')) as Record<string, unknown>;
    expect(artifact['target']).toBe('canary-invariant');
    expect(artifact['index']).toBe(0);
    expect(artifact['kind']).toBe('invariant');
    expect(artifact['message']).toBe('boom');
  });

  it('zero iterations and the time budget both stop the loop', () => {
    const zero = runFuzzTarget(invariantCanary, { seed: 's', iterations: 0, timeBudgetMs: 60_000 });
    expect(zero.iterations).toBe(0);
    expect(zero.findings).toHaveLength(0);

    const passive: FuzzTarget = {
      name: 'canary-passive',
      description: 'accepts everything (busy loop fodder)',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const budgeted = runFuzzTarget(passive, { seed: 's', iterations: 1_000_000, timeBudgetMs: 5 });
    expect(budgeted.iterations).toBeGreaterThan(0);
    expect(budgeted.iterations).toBeLessThan(1_000_000);
  });
});

describe('seed corpus', () => {
  it('loads the 53 official fixtures as non-empty texts', () => {
    const texts = loadCorpusTexts();
    expect(texts.length).toBeGreaterThanOrEqual(50);
    for (const text of texts) {
      expect(typeof text).toBe('string');
      expect(text.length).toBeGreaterThan(0);
    }
  });

  it('sorts directory entries regardless of readdir order', async () => {
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const readdirMock = vi.fn((dir: unknown, options?: unknown) => {
      const result = (actualFs.readdirSync as (...args: unknown[]) => unknown)(dir, options);
      if (
        typeof dir === 'string' &&
        dir.includes('fixtures') &&
        dir.includes('official') &&
        Array.isArray(result)
      ) {
        return [...result].reverse();
      }
      return result;
    });
    vi.doMock('node:fs', () => ({ ...actualFs, readdirSync: readdirMock }));
    try {
      const { loadCorpusTexts: loadWithReversedReaddir } = await import('../src/corpus');
      const texts = loadWithReversedReaddir();
      expect(readdirMock).toHaveBeenCalled();
      expect(texts[0]).toMatch(/^# Official A2UI fixtures/);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});

describe('fuzz IR coercion', () => {
  it('preserves a JSON own slot named __proto__ without changing the slots prototype', () => {
    const input = JSON.parse('{"slots":{"__proto__":[{"type":"Text"}]}}') as unknown;
    const node = coerceIrNode(input, 1, 'root');
    expect(Object.getPrototypeOf(node.slots)).toBe(Object.prototype);
    expect(Object.hasOwn(node.slots, '__proto__')).toBe(true);
    expect(node.slots['__proto__']).toHaveLength(1);
  });
});

describe('fuzz smoke: every target under a small deterministic budget', () => {
  it('target registry is well-formed with unique names', () => {
    const names = FUZZ_TARGETS.map((target) => target.name);
    expect(new Set(names).size).toBe(names.length);
    for (const target of FUZZ_TARGETS) {
      expect(target.input === 'text' || target.input === 'value').toBe(true);
      expect(target.description.length).toBeGreaterThan(0);
    }
  });

  for (const target of FUZZ_TARGETS) {
    it(`smoke: ${target.name} (40 iterations, seed fuzz-smoke)`, () => {
      const result = runFuzzTarget(target, SMOKE_OPTIONS(40));
      expect(result.iterations).toBe(40);
      expect(result.findings).toEqual([]);
    });
  }
});

describe('fuzz harness descriptor boundaries', () => {
  it('rejects duplicate target names before running any target', () => {
    let runs = 0;
    const makeTarget = (name: string): FuzzTarget => ({
      name,
      description: 'duplicate-name probe',
      input: 'text',
      allowedErrors: [],
      run: () => {
        runs += 1;
      },
    });
    const options = { seed: 'dup', iterations: 1, timeBudgetMs: 60_000, corpusTexts: ['seed'] };
    expect(() => runAllTargets([makeTarget('same'), makeTarget('same')], options)).toThrow(
      /duplicate fuzz target name "same"/,
    );
    expect(runs).toBe(0);
    expect(runAllTargets([makeTarget('one'), makeTarget('two')], options)).toHaveLength(2);
    expect(runs).toBe(2);
  });

  it('rejects unknown target keys, invalid descriptions, and non-Error allowed constructors', () => {
    const baseTarget: FuzzTarget = {
      name: 'contract-target',
      description: 'contract probe',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const options: RunOptions = { seed: 'contract', iterations: 1, timeBudgetMs: 60_000 };
    const missingDescription = { ...baseTarget } as Record<string, unknown>;
    delete missingDescription['description'];
    expect(() => runFuzzTarget(missingDescription as unknown as FuzzTarget, options)).toThrow(
      /fuzz target\.description must be an own data property/,
    );
    expect(() => runFuzzTarget({ ...baseTarget, description: 42 } as unknown as FuzzTarget, options)).toThrow(
      /fuzz target\.description must be a string/,
    );
    const unknownKey = { ...baseTarget, allowedError: [] } as unknown as FuzzTarget;
    expect(() => runFuzzTarget(unknownKey, options)).toThrow(/fuzz target has unknown key "allowedError"/);
    const symbolKey = { ...baseTarget, [Symbol('extra')]: true } as unknown as FuzzTarget;
    expect(() => runFuzzTarget(symbolKey, options)).toThrow(/fuzz target has unknown key/);
    const hiddenUnknown = { ...baseTarget };
    Object.defineProperty(hiddenUnknown, 'hiddenExtra', { value: true, enumerable: false });
    expect(() => runFuzzTarget(hiddenUnknown, options)).toThrow(/fuzz target has unknown key "hiddenExtra"/);
    class NotError {}
    expect(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: [NotError as unknown as ErrorConstructor] }, options),
    ).toThrow(/allowedErrors must contain Error subclass constructors/);
    expect(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: [Object as unknown as ErrorConstructor] }, options),
    ).toThrow(/allowedErrors must contain Error subclass constructors/);
    class CustomError extends Error {}
    expect(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: [Error, RangeError, CustomError] }, options),
    ).not.toThrow();
  });

  it('reads targets, options and lists via own data descriptors without running getters', () => {
    const baseTarget: FuzzTarget = {
      name: 'desc-target',
      description: 'passive',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const throwingTarget: FuzzTarget = {
      name: 'desc-thrower',
      description: 'throws RangeError',
      input: 'text',
      allowedErrors: [RangeError],
      run: () => {
        throw new RangeError('declared');
      },
    };
    const baseOptions: RunOptions = { seed: 'desc-seed', iterations: 1, timeBudgetMs: 60_000 };
    let reads = 0;
    const withGetter = <T extends object>(base: T, field: keyof T & string, value: () => unknown): T => {
      const copy = { ...base };
      Object.defineProperty(copy, field, {
        enumerable: true,
        get() {
          reads += 1;
          return value();
        },
      });
      return copy;
    };
    for (const field of ['seed', 'iterations', 'timeBudgetMs', 'corpusTexts', 'artifactDir'] as const) {
      const hostileOptions = withGetter(baseOptions, field, () => {
        if (field === 'seed') return 'desc-seed';
        if (field === 'iterations') return 1;
        if (field === 'timeBudgetMs') return 60_000;
        if (field === 'corpusTexts') return [];
        return undefined;
      });
      expect(() => runFuzzTarget(baseTarget, hostileOptions)).toThrow(RangeError);
    }
    expect(() => makeIterationInput(baseTarget, withGetter(baseOptions, 'seed', () => 'desc-seed'), 0)).toThrow(
      RangeError,
    );
    for (const field of ['name', 'input', 'allowedErrors', 'run'] as const) {
      const hostileTarget = withGetter(baseTarget, field, () => {
        if (field === 'name') return 'desc-target';
        if (field === 'input') return 'text';
        if (field === 'allowedErrors') return [];
        return baseTarget.run;
      });
      expect(() => runFuzzTarget(hostileTarget, baseOptions)).toThrow(RangeError);
    }
    const hostileAllowed = withGetter(throwingTarget, 'allowedErrors', () => [RangeError]);
    expect(() => runFuzzTarget(hostileAllowed, baseOptions)).toThrow(RangeError);
    const hostileAllowedList = [RangeError];
    Object.defineProperty(hostileAllowedList, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return RangeError;
      },
    });
    expect(() => runFuzzTarget({ ...throwingTarget, allowedErrors: hostileAllowedList }, baseOptions)).toThrow(
      RangeError,
    );
    const hostileCorpus = ['corpus'];
    Object.defineProperty(hostileCorpus, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return 'corpus';
      },
    });
    expect(() =>
      makeIterationInput(baseTarget, { ...baseOptions, corpusTexts: hostileCorpus }, 0),
    ).toThrow(RangeError);
    const hostileTargets = [baseTarget];
    Object.defineProperty(hostileTargets, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return baseTarget;
      },
    });
    expect(() => runAllTargets(hostileTargets, baseOptions)).toThrow(RangeError);
    const { proxy: revokedTarget, revoke: revokeTarget } = Proxy.revocable(baseTarget, {});
    revokeTarget();
    expect(() => runFuzzTarget(revokedTarget, baseOptions)).toThrow(RangeError);
    const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable(baseOptions, {});
    revokeOptions();
    expect(() => runFuzzTarget(baseTarget, revokedOptions)).toThrow(RangeError);
    const arrayTarget = Object.assign([], baseTarget) as unknown as FuzzTarget;
    const arrayOptions = Object.assign([], baseOptions) as unknown as RunOptions;
    expect(() => runFuzzTarget(arrayTarget, baseOptions)).toThrow(RangeError);
    expect(() => makeIterationInput(arrayTarget, baseOptions, 0)).toThrow(RangeError);
    expect(() => runFuzzTarget(baseTarget, arrayOptions)).toThrow(RangeError);
    expect(() => makeIterationInput(baseTarget, arrayOptions, 0)).toThrow(RangeError);
    const rejects = (fn: () => unknown): void => {
      expect(fn).toThrow(RangeError);
    };
    rejects(() => runFuzzTarget({ ...baseTarget, name: 123 } as unknown as FuzzTarget, baseOptions));
    rejects(() => runFuzzTarget({ ...baseTarget, input: 'bad' } as unknown as FuzzTarget, baseOptions));
    rejects(() => runFuzzTarget({ ...baseTarget, allowedErrors: null } as unknown as FuzzTarget, baseOptions));
    rejects(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: { length: 0 } } as unknown as FuzzTarget, baseOptions),
    );
    const { proxy: revokedErrors, revoke: revokeErrors } = Proxy.revocable([], {});
    revokeErrors();
    rejects(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: revokedErrors } as unknown as FuzzTarget, baseOptions),
    );
    rejects(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: ['not-ctor'] } as unknown as FuzzTarget, baseOptions),
    );
    const sparseErrors: unknown[] = [];
    sparseErrors.length = 1;
    rejects(() =>
      runFuzzTarget({ ...baseTarget, allowedErrors: sparseErrors } as unknown as FuzzTarget, baseOptions),
    );
    rejects(() => runFuzzTarget({ ...baseTarget, run: 42 } as unknown as FuzzTarget, baseOptions));
    const missingName = { ...baseTarget } as Record<string, unknown>;
    delete missingName['name'];
    rejects(() => runFuzzTarget(missingName as unknown as FuzzTarget, baseOptions));
    rejects(() => makeIterationInput({ ...baseTarget, name: 123 } as unknown as FuzzTarget, baseOptions, 0));
    rejects(() => makeIterationInput(baseTarget, null as unknown as RunOptions, 0));
    rejects(() => makeIterationInput(baseTarget, { ...baseOptions, seed: 42 } as unknown as RunOptions, 0));
    rejects(() =>
      makeIterationInput(baseTarget, { ...baseOptions, corpusTexts: 'x' } as unknown as RunOptions, 0),
    );
    rejects(() =>
      makeIterationInput(baseTarget, { ...baseOptions, corpusTexts: [42] } as unknown as RunOptions, 0),
    );
    rejects(() => makeIterationInput(baseTarget, baseOptions, -1));
    rejects(() => makeIterationInput(baseTarget, baseOptions, 1.5));
    rejects(() => makeIterationInput(baseTarget, baseOptions, Number.NaN));
    rejects(() => makeIterationInput(baseTarget, baseOptions, Number.POSITIVE_INFINITY));
    rejects(() => makeIterationInput(baseTarget, baseOptions, Number.MAX_SAFE_INTEGER + 1));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, iterations: Number.NaN }));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, iterations: '1' } as unknown as RunOptions));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, timeBudgetMs: Number.NaN }));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, timeBudgetMs: '1' } as unknown as RunOptions));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, artifactDir: 42 } as unknown as RunOptions));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, artifactDir: '' }));
    rejects(() => runFuzzTarget(baseTarget, { ...baseOptions, artifactDir: '   ' }));
    expect(
      runFuzzTarget(baseTarget, { ...baseOptions, artifactDir: '/tmp/genui-unused', corpusTexts: ['seed'] }).iterations,
    ).toBe(1);
    expect(
      runFuzzTarget(baseTarget, { ...baseOptions, artifactDir: undefined, corpusTexts: undefined }).iterations,
    ).toBe(1);
    expect(makeIterationInput(baseTarget, { ...baseOptions, corpusTexts: ['seed'] }, 0)).toBeTypeOf('string');
    rejects(() => runAllTargets(null as unknown as FuzzTarget[], baseOptions));
    rejects(() => runAllTargets({} as unknown as FuzzTarget[], baseOptions));
    const { proxy: revokedTargets, revoke: revokeTargets } = Proxy.revocable([], {});
    revokeTargets();
    rejects(() => runAllTargets(revokedTargets as unknown as FuzzTarget[], baseOptions));
    const sparseTargets: FuzzTarget[] = [];
    sparseTargets.length = 1;
    rejects(() => runAllTargets(sparseTargets, baseOptions));
    rejects(() =>
      runAllTargets([baseTarget], baseOptions, 'x' as unknown as (result: unknown) => void),
    );
    expect(reads).toBe(0);
    expect(runFuzzTarget(baseTarget, baseOptions).iterations).toBe(1);
    expect(runAllTargets([baseTarget], baseOptions)).toHaveLength(1);
    expect(
      runAllTargets([baseTarget], baseOptions, (result) => {
        expect(result.target).toBe('desc-target');
      }),
    ).toHaveLength(1);
    expect(typeof makeIterationInput(baseTarget, baseOptions, 0)).toBe('string');
  });

  it('rejects sparse fuzz array surfaces before scanning index descriptors', () => {
    const length = 20_000;
    const makeForged = (descriptorFor: (prop: string) => PropertyDescriptor) => {
      let reads = 0;
      const forged = new Proxy([] as unknown[], {
        getOwnPropertyDescriptor(_target, prop) {
          if (prop === 'length') {
            return { value: length, writable: true, enumerable: false, configurable: false };
          }
          reads += 1;
          return descriptorFor(String(prop));
        },
        ownKeys() {
          return ['length'];
        },
      });
      return { forged, reads: () => reads };
    };
    const target: FuzzTarget = {
      name: 'base',
      description: 'base',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const options: RunOptions = { seed: 's', iterations: 0, timeBudgetMs: 1 };

    const errors = makeForged(() => ({ value: RangeError, writable: true, enumerable: true, configurable: true }));
    expect(() =>
      runFuzzTarget({ ...target, allowedErrors: errors.forged as unknown as ErrorConstructor[] }, options),
    ).toThrow('fuzz target.allowedErrors must not be sparse');
    expect(errors.reads()).toBe(0);

    const corpus = makeForged(() => ({ value: 'seed', writable: true, enumerable: true, configurable: true }));
    expect(() =>
      runFuzzTarget(target, { ...options, corpusTexts: corpus.forged as unknown as string[] }),
    ).toThrow('fuzz options.corpusTexts must not be sparse');
    expect(corpus.reads()).toBe(0);

    const targets = makeForged((prop) => ({
      value: { ...target, name: `t${prop}` },
      writable: true,
      enumerable: true,
      configurable: true,
    }));
    expect(() => runAllTargets(targets.forged as unknown as FuzzTarget[], options)).toThrow(
      'fuzz targets must not be sparse',
    );
    expect(targets.reads()).toBe(0);
  });

  it('rejects budgets that would silently run zero iterations and report a green run', () => {
    const passive: FuzzTarget = {
      name: 'budget-canary',
      description: 'accepts everything',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const baseOptions: RunOptions = { seed: 'budget', iterations: 1, timeBudgetMs: 60_000 };
    const rejects = (run: () => unknown): void => {
      expect(run).toThrow(RangeError);
    };
    // A 0/negative/sub-1ms budget (e.g. `--seconds 0.0001` rounded to 0ms) exits
    // the loop before the first iteration: "no findings" without fuzzing anything.
    rejects(() => runFuzzTarget(passive, { ...baseOptions, timeBudgetMs: 0 }));
    rejects(() => runFuzzTarget(passive, { ...baseOptions, timeBudgetMs: -5 }));
    rejects(() => runFuzzTarget(passive, { ...baseOptions, timeBudgetMs: 0.5 }));
    rejects(() => runFuzzTarget(passive, { ...baseOptions, timeBudgetMs: Number.POSITIVE_INFINITY }));
    // Iterations must count whole runs: fractional/negative/infinite caps are nonsense.
    rejects(() => runFuzzTarget(passive, { ...baseOptions, iterations: -1 }));
    rejects(() => runFuzzTarget(passive, { ...baseOptions, iterations: 2.5 }));
    rejects(() => runFuzzTarget(passive, { ...baseOptions, iterations: Number.POSITIVE_INFINITY }));
    rejects(() => runAllTargets([passive], { ...baseOptions, timeBudgetMs: 0 }));
    expect(runFuzzTarget(passive, { ...baseOptions, iterations: 0 }).iterations).toBe(0);
    expect(runFuzzTarget(passive, { ...baseOptions, timeBudgetMs: 1 }).iterations).toBe(1);
  });

  it('rejects unknown option keys instead of silently dropping corpus or artifact output', () => {
    const passive: FuzzTarget = {
      name: 'keys-canary',
      description: 'accepts everything',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const baseOptions: RunOptions = { seed: 'keys', iterations: 1, timeBudgetMs: 60_000 };
    // "corpusText" / "artifactDirectory" typos used to be ignored: the run
    // fuzzed without the corpus and persisted no finding artifacts, silently.
    expect(() =>
      runFuzzTarget(passive, { ...baseOptions, corpusText: ['seed'] } as unknown as RunOptions),
    ).toThrow(RangeError);
    expect(() =>
      runFuzzTarget(passive, { ...baseOptions, artifactDirectory: '/tmp/unused' } as unknown as RunOptions),
    ).toThrow(RangeError);
    expect(() =>
      makeIterationInput(passive, { ...baseOptions, corpusText: ['seed'] } as unknown as RunOptions, 0),
    ).toThrow(RangeError);
  });

  it('rejects listed optional run options whose descriptors disappear', () => {
    const passive: FuzzTarget = {
      name: 'vanished-options-canary',
      description: 'accepts everything',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const baseOptions: RunOptions = { seed: 'vanished', iterations: 1, timeBudgetMs: 60_000 };
    const hide = <T extends object>(target: T, hidden: string): T =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === hidden ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });

    for (const field of ['corpusTexts', 'artifactDir'] as const) {
      const target = {
        ...baseOptions,
        ...(field === 'corpusTexts' ? { corpusTexts: ['seed'] } : { artifactDir: '/tmp/unused' }),
      };
      const hiddenOptions = hide(target, field);
      expect(() => runFuzzTarget(passive, hiddenOptions)).toThrow(
        new RegExp(`fuzz options\\.${field} must be an own data property`),
      );
      expect((hiddenOptions as Record<string, unknown>)[field]).toBe(
        (target as Record<string, unknown>)[field],
      );
    }
    const hiddenCorpus = hide({ ...baseOptions, corpusTexts: ['seed'] }, 'corpusTexts');
    expect(() => makeIterationInput(passive, hiddenCorpus, 0)).toThrow(
      /fuzz options\.corpusTexts must be an own data property/,
    );
  });

  it('rejects non-enumerable unknown run option keys', () => {
    const passive: FuzzTarget = {
      name: 'hidden-keys-canary',
      description: 'accepts everything',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const hiddenOptions: Record<string, unknown> = { seed: 'keys', iterations: 1, timeBudgetMs: 60_000 };
    Object.defineProperty(hiddenOptions, 'corpusText', { value: ['seed'], enumerable: false });
    expect(() => runFuzzTarget(passive, hiddenOptions as unknown as RunOptions)).toThrow(
      /unknown key "corpusText"/,
    );
    expect(() => makeIterationInput(passive, hiddenOptions as unknown as RunOptions, 0)).toThrow(
      /unknown key "corpusText"/,
    );
  });

  it('rejects symbol run option keys', () => {
    const passive: FuzzTarget = {
      name: 'symbol-keys-canary',
      description: 'accepts everything',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const options: Record<PropertyKey, unknown> = { seed: 'keys', iterations: 1, timeBudgetMs: 60_000 };
    options[Symbol('unknown')] = true;
    expect(() => runFuzzTarget(passive, options as unknown as RunOptions)).toThrow(RangeError);
    expect(() => makeIterationInput(passive, options as unknown as RunOptions, 0)).toThrow(RangeError);
  });

  it('rejects non-plain run options instead of silently dropping inherited corpus and artifacts', () => {
    const passive: FuzzTarget = {
      name: 'plain-options-canary',
      description: 'accepts everything',
      input: 'text',
      allowedErrors: [],
      run: () => undefined,
    };
    const baseOptions: RunOptions = { seed: 'plain', iterations: 1, timeBudgetMs: 60_000 };
    const inherited = Object.assign(
      Object.create({ corpusTexts: ['seed'], artifactDir: '/tmp/unused' }),
      baseOptions,
    ) as RunOptions;
    expect(() => runFuzzTarget(passive, inherited)).toThrow(/fuzz options must be a plain object/);
    expect(() => runAllTargets([passive], inherited)).toThrow(/fuzz options must be a plain object/);
    expect(() => makeIterationInput(passive, inherited, 0)).toThrow(/fuzz options must be a plain object/);
    const throwingProto = new Proxy(baseOptions, {
      getPrototypeOf() {
        throw new Error('boom');
      },
    });
    expect(() => runFuzzTarget(passive, throwingProto)).toThrow(RangeError);
    expect(() => runFuzzTarget(passive, throwingProto)).toThrow(/fuzz options must be an object/);
    const nullProto = Object.assign(Object.create(null), baseOptions, { corpusTexts: ['seed'] }) as RunOptions;
    expect(makeIterationInput(passive, nullProto, 0)).toBe(
      makeIterationInput(passive, { ...baseOptions, corpusTexts: ['seed'] }, 0),
    );
    expect(runFuzzTarget(passive, Object.assign(Object.create(null), baseOptions) as RunOptions).iterations).toBe(1);
  });

  it('rejects target names that could escape artifactDir before writing artifacts', () => {
    const baseTarget: FuzzTarget = {
      name: 'safe-target',
      description: 'fails every iteration',
      input: 'text',
      allowedErrors: [],
      run: () => {
        throw new InvariantViolation('boom');
      },
    };
    const root = mkdtempSync(join(tmpdir(), 'genui-fuzz-name-'));
    try {
      const artifactDir = join(root, 'artifacts');
      for (const badName of ['../escape', 'nested/name', 'nested\\name', '..', '']) {
        const target = { ...baseTarget, name: badName };
        expect(() =>
          runFuzzTarget(target, { seed: 'safety', iterations: 1, timeBudgetMs: 60_000, artifactDir }),
        ).toThrow(RangeError);
        expect(() =>
          makeIterationInput(target, { seed: 'safety', iterations: 1, timeBudgetMs: 60_000 }, 0),
        ).toThrow(RangeError);
      }
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Fuzz harness core.
 *
 * Contract: every iteration's input is a pure function of
 * (seed, target.name, index) — a finding printed with its seed/target/index
 * reproduces exactly. Structural invariant violations (target assertions)
 * and non-declared exceptions are findings; declared fail-loud errors listed
 * in `allowedErrors` are expected outcomes, not findings.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { JsonValue } from '@genui/ir';
import { mutateText, randomJsonValue, randomText } from './gen';
import { seedRng } from './rng';

/** Thrown by targets when a fuzz invariant is violated — always a finding. */
export class InvariantViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvariantViolation';
  }
}

export type FuzzInput = string | JsonValue;

/** Any Error subclass constructor (built-ins and custom fail-loud errors alike). */
export type ErrorCtor = new (...args: never[]) => Error;

export interface RunContext {
  readonly index: number;
}

export interface FuzzTarget {
  readonly name: string;
  readonly description: string;
  readonly input: 'text' | 'value';
  /** Declared fail-loud constructors that may escape without being findings. */
  readonly allowedErrors: readonly ErrorCtor[];
  run(input: FuzzInput, ctx: RunContext): void;
}

export interface Finding {
  readonly target: string;
  readonly index: number;
  readonly kind: 'invariant' | 'unexpected-throw';
  readonly message: string;
  readonly errorName: string;
  readonly errorStack?: string;
  readonly inputText: string;
  readonly inputHash: string;
}

export interface RunOptions {
  readonly seed: string;
  readonly iterations: number;
  readonly timeBudgetMs: number;
  readonly corpusTexts?: readonly string[];
  /** Directory to persist finding artifacts into; undefined = no artifacts. */
  readonly artifactDir?: string;
}

export interface RunResult {
  readonly target: string;
  readonly iterations: number;
  readonly elapsedMs: number;
  readonly findings: readonly Finding[];
}

export function serializeInput(input: FuzzInput): string {
  return typeof input === 'string' ? input : JSON.stringify(input);
}

export function hashInput(inputText: string): string {
  return createHash('sha256').update(inputText, 'utf8').digest('hex');
}

/** Pure derivation of an iteration's input from (seed, target, index). */
export function makeIterationInput(
  target: FuzzTarget,
  options: RunOptions,
  index: number,
): FuzzInput {
  const rng = seedRng(options.seed, target.name, String(index));
  if (target.input === 'value') {
    return randomJsonValue(rng, 7);
  }
  const corpus = options.corpusTexts ?? [];
  if (corpus.length > 0 && rng.chance(0.6)) {
    return mutateText(rng, rng.pick(corpus), 1 + rng.int(8));
  }
  return randomText(rng, 1 + rng.int(4096));
}

function toFinding(
  target: FuzzTarget,
  index: number,
  input: FuzzInput,
  error: unknown,
): Finding {
  const inputText = serializeInput(input);
  if (error instanceof InvariantViolation) {
    return {
      target: target.name,
      index,
      kind: 'invariant',
      message: error.message,
      errorName: error.name,
      errorStack: error.stack,
      inputText,
      inputHash: hashInput(inputText),
    };
  }
  if (error instanceof Error) {
    return {
      target: target.name,
      index,
      kind: 'unexpected-throw',
      message: error.message,
      errorName: error.name,
      errorStack: error.stack,
      inputText,
      inputHash: hashInput(inputText),
    };
  }
  return {
    target: target.name,
    index,
    kind: 'unexpected-throw',
    message: `non-Error thrown: ${String(error)}`,
    errorName: typeof error,
    inputText,
    inputHash: hashInput(inputText),
  };
}

function writeArtifacts(artifactDir: string, findings: readonly Finding[]): void {
  mkdirSync(artifactDir, { recursive: true });
  for (const finding of findings) {
    const name = `${finding.target}-${finding.index}-${finding.inputHash.slice(0, 12)}.json`;
    writeFileSync(
      `${artifactDir}/${name}`,
      JSON.stringify(
        {
          target: finding.target,
          index: finding.index,
          kind: finding.kind,
          errorName: finding.errorName,
          message: finding.message,
          stack: finding.errorStack,
          input: finding.inputText,
        },
        null,
        2,
      ),
      'utf8',
    );
  }
}

/** Fuzz one target under a seed + iteration/time budget. Never throws for target errors — they become findings. */
export function runFuzzTarget(target: FuzzTarget, options: RunOptions): RunResult {
  const started = Date.now();
  const findings: Finding[] = [];
  let index = 0;
  for (; index < options.iterations; index++) {
    if (Date.now() - started >= options.timeBudgetMs) break;
    const input = makeIterationInput(target, options, index);
    try {
      target.run(input, { index });
    } catch (error) {
      if (error instanceof InvariantViolation) {
        findings.push(toFinding(target, index, input, error));
        continue;
      }
      const allowed =
        error instanceof Error && target.allowedErrors.some((ctor) => error instanceof ctor);
      if (!allowed) findings.push(toFinding(target, index, input, error));
    }
  }
  if (options.artifactDir !== undefined && findings.length > 0) {
    writeArtifacts(options.artifactDir, findings);
  }
  return { target: target.name, iterations: index, elapsedMs: Date.now() - started, findings };
}

/** Fuzz a list of targets sequentially, reporting each result as it lands. */
export function runAllTargets(
  targets: readonly FuzzTarget[],
  options: RunOptions,
  onResult?: (result: RunResult) => void,
): RunResult[] {
  const results: RunResult[] = [];
  for (const target of targets) {
    const result = runFuzzTarget(target, options);
    onResult?.(result);
    results.push(result);
  }
  return results;
}

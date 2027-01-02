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

type OwnField = { present: true; value: unknown } | { present: false };

function assertRecordObject(value: unknown, label: string): void {
  if (value === null || typeof value !== 'object') {
    throw new RangeError(`${label} must be an object`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be an object`);
  }
  if (isArray) throw new RangeError(`${label} must be an object`);
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError(`${label} must be an object`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError(`${label} must be a plain object`);
  }
}

function readOwnField(target: unknown, key: string, label: string): OwnField {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined) return { present: false };
  if (!('value' in descriptor)) throw new RangeError(`${label}.${key} must be an own data property`);
  return { present: true, value: descriptor.value };
}

function readRequiredField(target: unknown, key: string, label: string): unknown {
  const field = readOwnField(target, key, label);
  if (!field.present) throw new RangeError(`${label}.${key} must be an own data property`);
  return field.value;
}

function assertDenseArrayIndexes(value: object, length: number, label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} keys are not readable`);
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError(`${label} must not carry extra properties`);
  }
  // Reject sparse arrays / proxies before scanning one descriptor per index.
  if (indexCount !== length) throw new RangeError(`${label} must not be sparse`);
}

function snapshotStringArray(value: unknown, label: string): string[] {
  if (value === null || typeof value !== 'object') throw new RangeError(`${label} must be an array`);
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be an array`);
  }
  if (!isArray) throw new RangeError(`${label} must be an array`);
  const lengthField = readOwnField(value, 'length', label);
  if (
    !lengthField.present ||
    typeof lengthField.value !== 'number' ||
    !Number.isSafeInteger(lengthField.value) ||
    lengthField.value < 0
  ) {
    throw new RangeError(`${label} must have a readable length`);
  }
  assertDenseArrayIndexes(value, lengthField.value, label);
  const result: string[] = [];
  for (let index = 0; index < lengthField.value; index += 1) {
    const item = readOwnField(value, String(index), label);
    if (!item.present || typeof item.value !== 'string') {
      throw new RangeError(`${label} must contain own data strings`);
    }
    result.push(item.value);
  }
  return result;
}

interface SnapshotTarget {
  readonly name: string;
  readonly input: 'text' | 'value';
  readonly allowedErrors: readonly ErrorCtor[];
  readonly run: (input: FuzzInput, ctx: RunContext) => void;
}

interface SnapshotRunOptions {
  readonly seed: string;
  readonly iterations: number;
  readonly timeBudgetMs: number;
  readonly corpusTexts?: readonly string[];
  readonly artifactDir?: string;
}

const TARGET_KEYS = ['name', 'description', 'input', 'allowedErrors', 'run'] as const;

function assertKnownTargetKeys(target: object): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(target);
  } catch {
    throw new RangeError('fuzz target keys are not readable');
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !TARGET_KEYS.includes(key as (typeof TARGET_KEYS)[number])) {
      throw new RangeError(
        `fuzz target has unknown key "${String(key)}" (known: ${TARGET_KEYS.join(', ')})`,
      );
    }
  }
}

function isErrorConstructor(value: unknown): value is ErrorCtor {
  const prototypeField = readOwnField(value, 'prototype', 'fuzz target.allowedErrors');
  if (!prototypeField.present) return false;
  const prototype = prototypeField.value;
  if (prototype === null || typeof prototype !== 'object') return false;
  try {
    return prototype === Error.prototype || Error.prototype.isPrototypeOf(prototype);
  } catch {
    return false;
  }
}

function snapshotTarget(target: FuzzTarget): SnapshotTarget {
  assertRecordObject(target, 'fuzz target');
  assertKnownTargetKeys(target);
  const name = readRequiredField(target, 'name', 'fuzz target');
  if (typeof name !== 'string') throw new RangeError('fuzz target.name must be a string');
  // Artifact filenames embed target.name; keep it a single traversal-free segment.
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
    throw new RangeError('fuzz target.name must be a safe file-name segment');
  }
  const description = readRequiredField(target, 'description', 'fuzz target');
  if (typeof description !== 'string') throw new RangeError('fuzz target.description must be a string');
  const input = readRequiredField(target, 'input', 'fuzz target');
  if (input !== 'text' && input !== 'value') {
    throw new RangeError('fuzz target.input must be "text" or "value"');
  }
  const errorsValue = readRequiredField(target, 'allowedErrors', 'fuzz target');
  if (errorsValue === null || typeof errorsValue !== 'object') {
    throw new RangeError('fuzz target.allowedErrors must be an array');
  }
  let errorsIsArray: boolean;
  try {
    errorsIsArray = Array.isArray(errorsValue);
  } catch {
    throw new RangeError('fuzz target.allowedErrors must be an array');
  }
  if (!errorsIsArray) throw new RangeError('fuzz target.allowedErrors must be an array');
  const errorsLength = readOwnField(errorsValue, 'length', 'fuzz target.allowedErrors');
  if (
    !errorsLength.present ||
    typeof errorsLength.value !== 'number' ||
    !Number.isSafeInteger(errorsLength.value) ||
    errorsLength.value < 0
  ) {
    throw new RangeError('fuzz target.allowedErrors must have a readable length');
  }
  assertDenseArrayIndexes(errorsValue, errorsLength.value, 'fuzz target.allowedErrors');
  const allowedErrors: ErrorCtor[] = [];
  for (let index = 0; index < errorsLength.value; index += 1) {
    const item = readOwnField(errorsValue, String(index), 'fuzz target.allowedErrors');
    if (!item.present || typeof item.value !== 'function') {
      throw new RangeError('fuzz target.allowedErrors must contain own data constructors');
    }
    if (!isErrorConstructor(item.value)) {
      throw new RangeError('fuzz target.allowedErrors must contain Error subclass constructors');
    }
    allowedErrors.push(item.value);
  }
  const runValue = readRequiredField(target, 'run', 'fuzz target');
  if (typeof runValue !== 'function') throw new RangeError('fuzz target.run must be an own data function');
  const runFn = runValue as (this: FuzzTarget, input: FuzzInput, ctx: RunContext) => void;
  return {
    name,
    input,
    allowedErrors,
    run: (inputValue, ctx) => runFn.call(target, inputValue, ctx),
  };
}

const RUN_OPTION_KEYS = ['seed', 'iterations', 'timeBudgetMs', 'corpusTexts', 'artifactDir'];

function assertKnownRunOptionKeys(options: unknown): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(options as object);
  } catch {
    throw new RangeError('fuzz options keys are not readable');
  }
  const listedKeys = new Set<string>();
  for (const key of keys) {
    // A misspelled option key ("corpusText", "artifactDirectory") used to be
    // ignored: the corpus was never consulted and finding artifacts were never
    // persisted while the run still reported a clean result.
    if (typeof key !== 'string' || !RUN_OPTION_KEYS.includes(key)) {
      throw new RangeError(`fuzz options has unknown key "${String(key)}" (known: ${RUN_OPTION_KEYS.join(', ')})`);
    }
    listedKeys.add(key);
  }
  return listedKeys;
}

function readListedField(
  target: object,
  key: string,
  label: string,
  listedKeys: ReadonlySet<string>,
): OwnField {
  const field = readOwnField(target, key, label);
  // A stateful Proxy that lists an optional option in ownKeys and then hides
  // its descriptor must fail loud instead of silently dropping the corpus or
  // the artifact directory.
  if (!field.present && listedKeys.has(key)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return field;
}

function snapshotRunOptions(options: RunOptions): SnapshotRunOptions {
  assertRecordObject(options, 'fuzz options');
  const listedKeys = assertKnownRunOptionKeys(options);
  const seed = readRequiredField(options, 'seed', 'fuzz options');
  if (typeof seed !== 'string') throw new RangeError('fuzz options.seed must be a string');
  const iterations = readRequiredField(options, 'iterations', 'fuzz options');
  if (
    typeof iterations !== 'number' ||
    !Number.isSafeInteger(iterations) ||
    iterations < 0
  ) {
    throw new RangeError('fuzz options.iterations must be a non-negative safe integer');
  }
  const timeBudgetMs = readRequiredField(options, 'timeBudgetMs', 'fuzz options');
  // A budget below 1ms (or a non-integer one) exits the loop before the first
  // iteration: the run reports "no findings" without fuzzing anything.
  if (
    typeof timeBudgetMs !== 'number' ||
    !Number.isSafeInteger(timeBudgetMs) ||
    timeBudgetMs < 1
  ) {
    throw new RangeError('fuzz options.timeBudgetMs must be a positive safe integer (milliseconds)');
  }
  const corpusField = readListedField(options, 'corpusTexts', 'fuzz options', listedKeys);
  const corpusTexts =
    corpusField.present && corpusField.value !== undefined
      ? snapshotStringArray(corpusField.value, 'fuzz options.corpusTexts')
      : undefined;
  const artifactField = readListedField(options, 'artifactDir', 'fuzz options', listedKeys);
  let artifactDir: string | undefined;
  if (artifactField.present && artifactField.value !== undefined) {
    if (typeof artifactField.value !== 'string' || artifactField.value.trim() === '') {
      throw new RangeError('fuzz options.artifactDir must be a non-empty string');
    }
    artifactDir = artifactField.value;
  }
  return {
    seed,
    iterations,
    timeBudgetMs,
    ...(corpusTexts !== undefined ? { corpusTexts } : {}),
    ...(artifactDir !== undefined ? { artifactDir } : {}),
  };
}

function snapshotDerivationOptions(options: RunOptions): Pick<SnapshotRunOptions, 'seed' | 'corpusTexts'> {
  assertRecordObject(options, 'fuzz options');
  const listedKeys = assertKnownRunOptionKeys(options);
  const seed = readRequiredField(options, 'seed', 'fuzz options');
  if (typeof seed !== 'string') throw new RangeError('fuzz options.seed must be a string');
  const corpusField = readListedField(options, 'corpusTexts', 'fuzz options', listedKeys);
  const corpusTexts =
    corpusField.present && corpusField.value !== undefined
      ? snapshotStringArray(corpusField.value, 'fuzz options.corpusTexts')
      : undefined;
  return { seed, ...(corpusTexts !== undefined ? { corpusTexts } : {}) };
}
export function serializeInput(input: FuzzInput): string {
  return typeof input === 'string' ? input : JSON.stringify(input);
}

export function hashInput(inputText: string): string {
  return createHash('sha256').update(inputText, 'utf8').digest('hex');
}

/** Pure derivation of an iteration's input from (seed, target, index). */
function deriveIterationInput(
  target: Pick<SnapshotTarget, 'name' | 'input'>,
  options: Pick<SnapshotRunOptions, 'seed' | 'corpusTexts'>,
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

export function makeIterationInput(
  target: FuzzTarget,
  options: RunOptions,
  index: number,
): FuzzInput {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError('iteration index must be a non-negative safe integer');
  }
  const safeTarget = snapshotTarget(target);
  const safeOptions = snapshotDerivationOptions(options);
  return deriveIterationInput(safeTarget, safeOptions, index);
}

function toFinding(
  target: Pick<SnapshotTarget, 'name'>,
  index: number,
  input: FuzzInput,
  error: unknown,
): Finding {
  const inputText = serializeInput(input);
  if (safeInstanceOf(error, InvariantViolation)) {
    return {
      target: target.name,
      index,
      kind: 'invariant',
      message: readThrownField(error as object, 'message') ?? 'Error',
      errorName: readThrownField(error as object, 'name') ?? 'Error',
      errorStack: readThrownField(error as object, 'stack'),
      inputText,
      inputHash: hashInput(inputText),
    };
  }
  if (safeInstanceOf(error, Error)) {
    return {
      target: target.name,
      index,
      kind: 'unexpected-throw',
      message: readThrownField(error as object, 'message') ?? 'Error',
      errorName: readThrownField(error as object, 'name') ?? 'Error',
      errorStack: readThrownField(error as object, 'stack'),
      inputText,
      inputHash: hashInput(inputText),
    };
  }
  return {
    target: target.name,
    index,
    kind: 'unexpected-throw',
    message: `non-Error thrown: ${describeThrownValue(error)}`,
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

function runSnapshotTarget(target: SnapshotTarget, options: SnapshotRunOptions): RunResult {
  const started = Date.now();
  const findings: Finding[] = [];
  let index = 0;
  for (; index < options.iterations; index++) {
    if (Date.now() - started >= options.timeBudgetMs) break;
    const input = deriveIterationInput(target, options, index);
    try {
      target.run(input, { index });
    } catch (error) {
      if (safeInstanceOf(error, InvariantViolation)) {
        findings.push(toFinding(target, index, input, error));
        continue;
      }
      const allowed =
        safeInstanceOf(error, Error) && target.allowedErrors.some((ctor) => safeInstanceOf(error, ctor));
      if (!allowed) findings.push(toFinding(target, index, input, error));
    }
  }
  if (options.artifactDir !== undefined && findings.length > 0) {
    writeArtifacts(options.artifactDir, findings);
  }
  return { target: target.name, iterations: index, elapsedMs: Date.now() - started, findings };
}

/** Fuzz one target under a seed + iteration/time budget. Never throws for target errors — they become findings. */
export function runFuzzTarget(target: FuzzTarget, options: RunOptions): RunResult {
  return runSnapshotTarget(snapshotTarget(target), snapshotRunOptions(options));
}

function snapshotTargetList(targets: readonly FuzzTarget[]): SnapshotTarget[] {
  if (targets === null || typeof targets !== 'object') throw new RangeError('fuzz targets must be an array');
  let isArray: boolean;
  try {
    isArray = Array.isArray(targets);
  } catch {
    throw new RangeError('fuzz targets must be an array');
  }
  if (!isArray) throw new RangeError('fuzz targets must be an array');
  const lengthField = readOwnField(targets, 'length', 'fuzz targets');
  if (
    !lengthField.present ||
    typeof lengthField.value !== 'number' ||
    !Number.isSafeInteger(lengthField.value) ||
    lengthField.value < 0
  ) {
    throw new RangeError('fuzz targets must have a readable length');
  }
  assertDenseArrayIndexes(targets, lengthField.value, 'fuzz targets');
  const result: SnapshotTarget[] = [];
  const seenNames = new Set<string>();
  for (let index = 0; index < lengthField.value; index += 1) {
    const item = readOwnField(targets, String(index), 'fuzz targets');
    if (!item.present) throw new RangeError('fuzz targets must contain own data items');
    const safeTarget = snapshotTarget(item.value as FuzzTarget);
    if (seenNames.has(safeTarget.name)) {
      throw new RangeError(`duplicate fuzz target name "${safeTarget.name}"`);
    }
    seenNames.add(safeTarget.name);
    result.push(safeTarget);
  }
  return result;
}

/** Fuzz a list of targets sequentially, reporting each result as it lands. */
export function runAllTargets(
  targets: readonly FuzzTarget[],
  options: RunOptions,
  onResult?: (result: RunResult) => void,
): RunResult[] {
  const safeTargets = snapshotTargetList(targets);
  const safeOptions = snapshotRunOptions(options);
  if (onResult !== undefined && typeof onResult !== 'function') {
    throw new RangeError('onResult must be a function');
  }
  const results: RunResult[] = [];
  for (let index = 0; index < safeTargets.length; index += 1) {
    const result = runSnapshotTarget(safeTargets[index]!, safeOptions);
    onResult?.(result);
    results.push(result);
  }
  return results;
}

function safeInstanceOf(value: unknown, ctor: new (...args: never[]) => object): boolean {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function readThrownField(error: object, key: 'message' | 'name' | 'stack'): string | undefined {
  let current: object | null = error;
  for (let depth = 0; current !== null && depth < 64; depth += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, key);
    } catch {
      return undefined;
    }
    if (descriptor !== undefined) {
      if (!('value' in descriptor)) return undefined;
      return typeof descriptor.value === 'string' ? descriptor.value : undefined;
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function describeThrownValue(error: unknown): string {
  if (typeof error === 'string') return error;
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') return String(error);
  if (typeof error === 'symbol') {
    try {
      return error.toString();
    } catch {
      return '<symbol>';
    }
  }
  if (error === null) return 'null';
  if (error === undefined) return 'undefined';
  return `<${typeof error}>`;
}

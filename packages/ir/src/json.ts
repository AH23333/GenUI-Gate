import type { JsonValue } from './types';

export const MAX_JSON_DEPTH = 256;

export class CanonicalizationError extends Error {
  readonly path: string;

  constructor(reason: string, path: string) {
    super(`canonicalization failed at ${path || '<root>'}: ${reason}`);
    this.name = 'CanonicalizationError';
    this.path = path;
  }
}

function isPlainObjectOrArray(value: object): boolean {
  try {
    if (Array.isArray(value)) return true;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnDataProperty(target: object, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined || !('value' in descriptor)) return { ok: false };
    return { ok: true, value: descriptor.value };
  } catch {
    return { ok: false };
  }
}

function hasOnlyArrayIndexKeys(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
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
    return false;
  }
  // A sparse array (or Proxy advertising a huge length with no index keys)
  // must be rejected before callers scan length index descriptors.
  return indexCount === length;
}

interface OwnEntry {
  key: string;
  value: unknown;
}

/**
 * Enumerate own enumerable string properties from a single ownKeys view and
 * capture their data values from the same descriptor reads. Stateful Proxies
 * cannot hide a key between validation and canonical emission.
 */
function readEnumerableOwnEntries(value: object): OwnEntry[] | null {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  for (const key of keys) {
    if (typeof key !== 'string') return null;
  }
  const entries: OwnEntry[] = [];
  for (const key of keys as string[]) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return null;
    }
    if (descriptor === undefined) return null;
    if (!descriptor.enumerable) continue;
    if (!('value' in descriptor)) return null;
    entries.push({ key, value: descriptor.value });
  }
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return entries;
}

type EnterTask = { kind: 'enter'; value: unknown; depth: number };
type ExitTask = { kind: 'exit'; container: object };
type Task = EnterTask | ExitTask;

export function isJsonValue(value: unknown): boolean {
  try {
    const stack: Task[] = [{ kind: 'enter', value, depth: 0 }];
    const onPath = new Set<object>();
    while (stack.length > 0) {
      const task = stack.pop()!;
      if (task.kind === 'exit') {
        onPath.delete(task.container);
        continue;
      }
      const { value: current, depth } = task;
      if (current === null) continue;
      if (typeof current === 'boolean' || typeof current === 'string') continue;
      if (typeof current === 'number') {
        if (!Number.isFinite(current)) return false;
        continue;
      }
      if (typeof current !== 'object') return false;
      if (depth >= MAX_JSON_DEPTH) return false;
      if (!isPlainObjectOrArray(current)) return false;
      if (onPath.has(current)) return false;
      onPath.add(current);
      stack.push({ kind: 'exit', container: current });
      if (Array.isArray(current)) {
        const lengthRead = readOwnDataProperty(current, 'length');
        if (
          !lengthRead.ok ||
          typeof lengthRead.value !== 'number' ||
          !Number.isSafeInteger(lengthRead.value) ||
          lengthRead.value < 0
        ) {
          return false;
        }
        if (!hasOnlyArrayIndexKeys(current, lengthRead.value)) return false;
        for (let i = lengthRead.value - 1; i >= 0; i--) {
          const read = readOwnDataProperty(current, String(i));
          if (!read.ok) return false;
          stack.push({ kind: 'enter', value: read.value, depth: depth + 1 });
        }
      } else {
        // Symbols cannot be represented in JSON and must not disappear from the
        // validated value; enumerate and read values from one descriptor view.
        const entries = readEnumerableOwnEntries(current);
        if (entries === null) return false;
        for (let i = entries.length - 1; i >= 0; i--) {
          stack.push({ kind: 'enter', value: entries[i]!.value, depth: depth + 1 });
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

type Frame =
  | {
      kind: 'array';
      length: number;
      index: number;
      path: string;
      container: object;
    }
  | {
      kind: 'object';
      entries: OwnEntry[];
      index: number;
      path: string;
      container: object;
    };

export function canonicalize(root: JsonValue): string {
  const out: string[] = [];
  const stack: Frame[] = [];
  const onPath = new Set<object>();

  function emit(value: JsonValue, path: string): void {
    if (value === null) {
      out.push('null');
      return;
    }
    if (typeof value === 'string') {
      out.push(JSON.stringify(value));
      return;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new CanonicalizationError('number is not finite', path);
      }
      out.push(String(value));
      return;
    }
    if (typeof value === 'boolean') {
      out.push(value ? 'true' : 'false');
      return;
    }
    if (typeof value !== 'object') {
      throw new CanonicalizationError(`value of type ${typeof value} is not a JSON value`, path);
    }
    if (!isPlainObjectOrArray(value)) {
      throw new CanonicalizationError('only plain objects and arrays are supported', path);
    }
    let isArray: boolean;
    try {
      // getPrototypeOf trap 可在上一步检查后撤销 Proxy：第二次 IsArray 不得泄漏 TypeError。
      isArray = Array.isArray(value);
    } catch {
      throw new CanonicalizationError('only plain objects and arrays are supported', path);
    }
    if (stack.length >= MAX_JSON_DEPTH) {
      throw new CanonicalizationError(`depth exceeds ${MAX_JSON_DEPTH}`, path);
    }
    if (onPath.has(value)) {
      throw new CanonicalizationError('cyclic reference', path);
    }
    onPath.add(value);
    if (isArray) {
      const lengthRead = readOwnDataProperty(value, 'length');
      if (
        !lengthRead.ok ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        throw new CanonicalizationError('array length is not an own data property', path);
      }
      if (!hasOnlyArrayIndexKeys(value, lengthRead.value)) {
        throw new CanonicalizationError('array has extra own properties', path);
      }
      stack.push({ kind: 'array', length: lengthRead.value, index: 0, path, container: value });
      out.push('[');
    } else {
      const entries = readEnumerableOwnEntries(value);
      if (entries === null) {
        throw new CanonicalizationError('object contains a symbol key or its keys are unreadable', path);
      }
      stack.push({
        kind: 'object',
        entries,
        index: 0,
        path,
        container: value,
      });
      out.push('{');
    }
  }

  emit(root, '<root>');

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === 'array') {
      if (frame.index >= frame.length) {
        out.push(']');
        stack.pop();
        onPath.delete(frame.container);
        continue;
      }
      if (frame.index > 0) out.push(',');
      const childPath = `${frame.path}[${frame.index}]`;
      const read = readOwnDataProperty(frame.container, String(frame.index));
      if (!read.ok) {
        throw new CanonicalizationError('array element is not an own data property', childPath);
      }
      emit(read.value as JsonValue, childPath);
      frame.index += 1;
    } else {
      if (frame.index >= frame.entries.length) {
        out.push('}');
        stack.pop();
        onPath.delete(frame.container);
        continue;
      }
      const entry = frame.entries[frame.index]!;
      const childPath = `${frame.path}.${entry.key}`;
      if (frame.index > 0) out.push(',');
      out.push(`${JSON.stringify(entry.key)}:`);
      emit(entry.value as JsonValue, childPath);
      frame.index += 1;
    }
  }

  return out.join('');
}

import type { JsonValue } from '@genui/ir';

/** Mirrors the canonical JSON nesting limit in `@genui/ir` (256 levels). */
const MAX_JSON_SNAPSHOT_DEPTH = 256;

export type JsonSnapshotResult =
  | { readonly ok: true; readonly value: JsonValue }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly reason?: 'hidden-accessor' | 'invalid';
      readonly path?: string;
    };

function invalid(
  label: string,
  reason: 'hidden-accessor' | 'invalid' = 'invalid',
  path: string = label,
): JsonSnapshotResult {
  return { ok: false, detail: `${label} must be a JSON value`, reason, path };
}

function readDataValue(
  target: object,
  key: string,
): { ok: true; value: unknown } | { ok: false; hiddenAccessor: boolean } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return { ok: false, hiddenAccessor: false };
  }
  if (descriptor === undefined) return { ok: false, hiddenAccessor: false };
  if (!('value' in descriptor)) {
    return { ok: false, hiddenAccessor: descriptor.enumerable === false };
  }
  return { ok: true, value: descriptor.value };
}

/**
 * Descriptor-safe deep snapshot of a JSON value. Unlike JSON.stringify it never
 * invokes accessors or Proxy get traps, and unlike a shallow copy it breaks
 * every shared reference so later mutations in a policy evaluator, fixer
 * closure or caller cannot rewrite evidence already returned in a trace entry.
 */
export function cloneJsonValueSnapshot(value: unknown, label: string): JsonSnapshotResult {
  return cloneAt(value, label, 0, new Set<object>());
}

function cloneAt(value: unknown, label: string, depth: number, active: Set<object>): JsonSnapshotResult {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : invalid(label);
  }
  if (typeof value !== 'object') return invalid(label);
  if (depth >= MAX_JSON_SNAPSHOT_DEPTH) return invalid(label);
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return invalid(label);
  }
  if (!isArray) {
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      return invalid(label);
    }
    if (proto !== Object.prototype && proto !== null) return invalid(label);
  }
  if (active.has(value)) return invalid(label);
  active.add(value);
  try {
    if (isArray) {
      const lengthRead = readDataValue(value, 'length');
      if (
        !lengthRead.ok ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        return invalid(label);
      }
      const length = lengthRead.value;
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        return invalid(label);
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
        return invalid(label);
      }
      if (indexCount !== length) return invalid(label);
      const out: JsonValue[] = [];
      for (let index = 0; index < length; index += 1) {
        const item = readDataValue(value, String(index));
        if (!item.ok) return invalid(label);
        const cloned = cloneAt(item.value, `${label}[${index}]`, depth + 1, active);
        if (!cloned.ok) return cloned;
        out.push(cloned.value);
      }
      return { ok: true, value: out };
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      return invalid(label);
    }
    const out: Record<string, JsonValue> = {};
    for (const key of keys) {
      if (typeof key !== 'string') return invalid(label);
      const item = readDataValue(value, key);
      if (!item.ok) {
        return item.hiddenAccessor
          ? invalid(label, 'hidden-accessor', `${label}.${key}`)
          : invalid(label);
      }
      const cloned = cloneAt(item.value, `${label}.${key}`, depth + 1, active);
      if (!cloned.ok) return cloned;
      Object.defineProperty(out, key, {
        value: cloned.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return { ok: true, value: out };
  } finally {
    active.delete(value);
  }
}

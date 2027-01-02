import type { JsonValue } from '@genui/ir';

function readOwnData(target: object, key: string): { present: true; value: unknown } | { present: false } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined || !('value' in descriptor)) return { present: false };
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

const MAX_JSON_SNAPSHOT_DEPTH = 256;

function cloneValue(value: unknown, depth: number, active: Set<object>): JsonValue {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('value must be a JSON value');
    return value;
  }
  if (typeof value !== 'object') throw new RangeError('value must be a JSON value');
  if (depth >= MAX_JSON_SNAPSHOT_DEPTH) throw new RangeError('value must be a JSON value');
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('value must be a JSON value');
  }
  if (active.has(value)) throw new RangeError('value must be a JSON value');
  active.add(value);
  try {
    if (isArray) {
      const length = readOwnData(value, 'length');
      if (
        !length.present ||
        typeof length.value !== 'number' ||
        !Number.isSafeInteger(length.value) ||
        length.value < 0
      ) {
        throw new RangeError('value must be a JSON value');
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value as object);
      } catch {
        throw new RangeError('value must be a JSON value');
      }
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key === 'string') {
          const index = Number(key);
          if (Number.isSafeInteger(index) && index >= 0 && index < length.value && String(index) === key) {
            indexCount += 1;
            continue;
          }
        }
        throw new RangeError('value must be a JSON value');
      }
      if (indexCount !== length.value) throw new RangeError('value must be a JSON value');
      const items: JsonValue[] = [];
      for (let i = 0; i < length.value; i++) {
        const item = readOwnData(value, String(i));
        if (!item.present) throw new RangeError('value must be a JSON value');
        items.push(cloneValue(item.value, depth + 1, active));
      }
      return items;
    }
    const record = value as Record<string, unknown>;
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(record);
    } catch {
      throw new RangeError('value must be a JSON value');
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('value must be a JSON value');
    }
    // The array branch already fails closed on extra symbol properties; object
    // records must reject symbol own keys too instead of silently dropping them
    // from the snapshot (which would commit a different action than was validated).
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(record);
    } catch {
      throw new RangeError('value must be a JSON value');
    }
    const entries: { key: string; value: unknown }[] = [];
    for (const key of ownKeys) {
      if (typeof key !== 'string') throw new RangeError('value must be a JSON value');
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(record, key);
      } catch {
        throw new RangeError('value must be a JSON value');
      }
      if (descriptor === undefined) throw new RangeError('value must be a JSON value');
      if (!('value' in descriptor)) {
        if (!descriptor.enumerable) continue;
        throw new RangeError('value must be a JSON value');
      }
      entries.push({ key, value: descriptor.value });
    }
    const copy: Record<string, JsonValue> = {};
    for (const entry of entries) {
      Object.defineProperty(copy, entry.key, {
        value: cloneValue(entry.value, depth + 1, active),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    active.delete(value);
  }
}

/**
 * Snapshot a validated JSON value into plain JSON data.
 *
 * Walks own data descriptors instead of JSON.stringify so hidden non-enumerable
 * `toJSON` getters (which isJsonValue ignores) are never invoked, and preserves
 * the original own-property order.
 */
export function cloneJsonValue<T extends JsonValue>(value: T): T {
  return cloneValue(value, 0, new Set<object>()) as T;
}
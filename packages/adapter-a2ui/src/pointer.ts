const POINTER_MAX_TOKENS = 256;

/**
 * 数组写入索引硬上限（上界不含）：防止 `path: "/arr/<巨大 index>"` 触发无界 null
 * 填充循环或超大稀疏数组（updateDataModel 的 path 来自不可信 A2UI 消息）。
 */
export const POINTER_MAX_ARRAY_LENGTH = 100_000;

export class PointerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PointerError';
  }
}

export function pointerTokens(pointer: string): string[] {
  if (typeof pointer !== 'string') {
    throw new PointerError('pointer must be a string');
  }
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) {
    throw new PointerError(`pointer must be empty or start with "/": ${pointer}`);
  }
  const raw = pointer.slice(1).split('/');
  if (raw.length > POINTER_MAX_TOKENS) {
    throw new PointerError(`pointer has more than ${POINTER_MAX_TOKENS} tokens: ${pointer}`);
  }
  return raw.map((token) => {
    if (/~(?:[^01]|$)/.test(token)) {
      throw new PointerError(`pointer token contains an invalid "~" escape sequence: ${token}`);
    }
    return token.replace(/~1/g, '/').replace(/~0/g, '~');
  });
}

interface Cursor {
  container: Record<string, unknown> | unknown[];
  key: string;
}

function toIndex(token: string): number | undefined {
  if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
  const value = Number(token);
  return Number.isSafeInteger(value) ? value : undefined;
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null;
}

type OwnRead =
  | { readonly kind: 'data'; readonly value: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'hostile' };

/** 仅按自有数据描述符读取：accessor 不执行 getter，revoked Proxy 不抛原始 TypeError。 */
function readOwn(record: object, key: string): OwnRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { kind: 'missing' };
    if (!('value' in descriptor)) return { kind: 'hostile' };
    return { kind: 'data', value: descriptor.value };
  } catch {
    return { kind: 'hostile' };
  }
}

function classifyArray(value: unknown): 'array' | 'object' | 'hostile' {
  try {
    return Array.isArray(value) ? 'array' : 'object';
  } catch {
    return 'hostile';
  }
}

/** 自有属性写入，绝不触发 `__proto__` setter（PIT-009）。 */
function writeOwn(record: object, key: string, value: unknown): void {
  try {
    Object.defineProperty(record, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } catch {
    throw new PointerError(`cannot write property "${key}"`);
  }
}

function arrayLength(container: object): number {
  const length = readOwn(container, 'length');
  if (
    length.kind !== 'data' ||
    typeof length.value !== 'number' ||
    !Number.isSafeInteger(length.value) ||
    length.value < 0
  ) {
    throw new PointerError('array length is not readable');
  }
  // A forged Proxy can advertise an unbounded length that drives deleteArrayEntry's
  // splice loop (and padding) far past the pointer array limit.
  if (length.value > POINTER_MAX_ARRAY_LENGTH) {
    throw new PointerError(`array length exceeds the pointer array limit ${POINTER_MAX_ARRAY_LENGTH}`);
  }
  return length.value;
}

type ArrayDeleteSource = { readonly kind: 'data'; readonly value: unknown } | { readonly kind: 'missing' };

function deleteArrayEntry(container: object, index: number, length: number): void {
  // Preflight every source read, overwrite/delete target and the final
  // length shrink before mutating anything. A hostile accessor or a locked
  // slot later in the array must throw without shifting earlier elements
  // into a half-spliced array.
  const sources: ArrayDeleteSource[] = [];
  for (let i = index; i < length - 1; i++) {
    const next = readOwn(container, String(i + 1));
    if (next.kind === 'hostile') {
      throw new PointerError(`array entry ${i + 1} is not an own data property`);
    }
    sources.push(next.kind === 'data' ? { kind: 'data', value: next.value } : { kind: 'missing' });
  }
  for (let offset = 0; offset < sources.length; offset++) {
    const targetKey = String(index + offset);
    let targetDescriptor: PropertyDescriptor | undefined;
    try {
      targetDescriptor = Object.getOwnPropertyDescriptor(container, targetKey);
    } catch {
      throw new PointerError(`cannot read array entry ${index + offset}`);
    }
    if (targetDescriptor === undefined) {
      if (sources[offset]!.kind === 'data') {
        let extensible = false;
        try {
          extensible = Object.isExtensible(container);
        } catch {
          throw new PointerError(`cannot write property "${targetKey}"`);
        }
        if (!extensible) throw new PointerError(`cannot write property "${targetKey}"`);
      }
      continue;
    }
    if (!('value' in targetDescriptor) || !targetDescriptor.configurable) {
      throw new PointerError(
        sources[offset]!.kind === 'missing'
          ? `cannot delete array entry ${index + offset}`
          : `cannot write property "${targetKey}"`,
      );
    }
  }
  let lastDescriptor: PropertyDescriptor | undefined;
  try {
    lastDescriptor = Object.getOwnPropertyDescriptor(container, String(length - 1));
  } catch {
    throw new PointerError(`cannot delete array entry ${length - 1}`);
  }
  if (lastDescriptor !== undefined && !lastDescriptor.configurable) {
    throw new PointerError(`cannot delete array entry ${length - 1}`);
  }
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(container, 'length');
  } catch {
    throw new PointerError('cannot shrink array length');
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    lengthDescriptor.writable !== true ||
    lengthDescriptor.value !== length
  ) {
    throw new PointerError('cannot shrink array length');
  }

  for (let offset = 0; offset < sources.length; offset++) {
    const i = index + offset;
    const source = sources[offset]!;
    if (source.kind === 'missing') {
      try {
        if (!Reflect.deleteProperty(container, String(i))) {
          throw new PointerError(`cannot delete array entry ${i}`);
        }
      } catch (error) {
        if (error instanceof PointerError) throw error;
        throw new PointerError(`cannot delete array entry ${i}`);
      }
    } else {
      writeOwn(container, String(i), source.value);
    }
  }
  try {
    if (!Reflect.deleteProperty(container, String(length - 1))) {
      throw new PointerError(`cannot delete array entry ${length - 1}`);
    }
    Object.defineProperty(container, 'length', { value: length - 1 });
  } catch (error) {
    if (error instanceof PointerError) throw error;
    throw new PointerError('cannot shrink array length');
  }
}

/**
 * Resolves the parent container and final key for `tokens` inside `root`,
 * creating intermediate plain objects along the way (upsert semantics).
 * Own-property semantics throughout: inherited properties never act as
 * intermediate containers, and intermediates are created via defineProperty
 * so an "__proto__" token becomes an own JSON key, never a prototype swap.
 */
function resolve(root: Record<string, unknown>, tokens: string[], createMissing: boolean): Cursor | null {
  let container: Record<string, unknown> | unknown[] = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i]!;
    let ensured: unknown;
    const kind = classifyArray(container);
    if (kind === 'hostile') {
      throw new PointerError('pointer container is not readable');
    }
    if (kind === 'array') {
      const index = toIndex(token);
      if (index === undefined) {
        throw new PointerError(`token "${token}" is not a valid array index`);
      }
      if (index >= POINTER_MAX_ARRAY_LENGTH) {
        throw new PointerError(`array index "${token}" exceeds the pointer array limit ${POINTER_MAX_ARRAY_LENGTH}`);
      }
      const length = arrayLength(container);
      if (createMissing && index > length) {
        for (let pad = length; pad < index; pad++) writeOwn(container, String(pad), null);
      }
      const existing = readOwn(container, String(index));
      if (existing.kind === 'hostile') {
        throw new PointerError(`path segment ${tokens.slice(0, i + 1).join('/')} is not an own data property`);
      }
      if (existing.kind === 'missing' || existing.value === undefined || existing.value === null) {
        if (!createMissing) return null;
        writeOwn(container, String(index), {});
      }
      const ensuredRead = readOwn(container, String(index));
      if (ensuredRead.kind !== 'data') {
        throw new PointerError(`path segment ${tokens.slice(0, i + 1).join('/')} is not readable`);
      }
      ensured = ensuredRead.value;
    } else {
      const existing = readOwn(container, token);
      if (existing.kind === 'hostile') {
        throw new PointerError(`path segment ${tokens.slice(0, i + 1).join('/')} is not an own data property`);
      }
      if (existing.kind === 'missing' || existing.value === undefined || existing.value === null) {
        if (!createMissing) return null;
        writeOwn(container, token, {});
      }
      const ensuredRead = readOwn(container, token);
      if (ensuredRead.kind !== 'data') {
        throw new PointerError(`path segment ${tokens.slice(0, i + 1).join('/')} is not readable`);
      }
      ensured = ensuredRead.value;
    }
    if (!isContainer(ensured)) {
      throw new PointerError(`path segment ${tokens.slice(0, i + 1).join('/')} is not an object or array`);
    }
    container = ensured;
  }
  return { container, key: tokens[tokens.length - 1]! };
}

/**
 * RFC 6901 evaluation; returns undefined when the path does not resolve.
 * Own-property semantics: a JSON document has no prototype chain, so
 * inherited properties (toString, constructor, ...) never resolve.
 */
export function pointerGet(root: Record<string, unknown>, pointer: string): unknown {
  const tokens = pointerTokens(pointer);
  let current: unknown = root;
  for (const token of tokens) {
    if (current === null || typeof current !== 'object') return undefined;
    const kind = classifyArray(current);
    if (kind === 'hostile') return undefined;
    if (kind === 'array') {
      const length = readOwn(current, 'length');
      if (
        length.kind !== 'data' ||
        typeof length.value !== 'number' ||
        !Number.isSafeInteger(length.value) ||
        length.value < 0
      ) {
        return undefined;
      }
      const index = toIndex(token);
      if (index === undefined || index >= length.value) return undefined;
      const entry = readOwn(current, String(index));
      if (entry.kind !== 'data') return undefined;
      current = entry.value;
      continue;
    }
    const entry = readOwn(current, token);
    if (entry.kind !== 'data') return undefined;
    current = entry.value;
  }
  return current;
}

/**
 * RFC 6901-style upsert. Replaces (or creates) the value at `pointer`.
 * When `value` is null the key at `pointer` is removed (A2UI null-means-delete).
 * Own-property semantics: writes never reach the prototype chain (PIT-009).
 */
export function pointerSet(root: Record<string, unknown>, pointer: string, value: unknown): void {
  if (!isContainer(root)) {
    throw new PointerError('pointer root must be an object or array');
  }
  const tokens = pointerTokens(pointer);
  if (tokens.length === 0) {
    throw new PointerError('cannot replace the whole document through pointerSet');
  }
  const cursor = resolve(root, tokens, value !== null);
  if (cursor === null) return;
  const { container, key } = cursor;
  const kind = classifyArray(container);
  if (kind === 'hostile') {
    throw new PointerError('pointer container is not readable');
  }
  if (kind === 'array') {
    const index = toIndex(key);
    if (index === undefined) {
      throw new PointerError(`token "${key}" is not a valid array index`);
    }
    if (index >= POINTER_MAX_ARRAY_LENGTH) {
      throw new PointerError(`array index "${key}" exceeds the pointer array limit ${POINTER_MAX_ARRAY_LENGTH}`);
    }
    const length = arrayLength(container);
    const existing = index < length ? readOwn(container, String(index)) : { kind: 'missing' as const };
    if (existing.kind === 'hostile') {
      throw new PointerError(`array entry "${key}" is not an own data property`);
    }
    if (value === null) {
      if (index < length) deleteArrayEntry(container, index, length);
      return;
    }
    if (index > length) {
      for (let pad = length; pad < index; pad++) writeOwn(container, String(pad), null);
    }
    writeOwn(container, String(index), value);
    return;
  }
  if (value === null) {
    const existing = readOwn(container, key);
    if (existing.kind === 'hostile') {
      throw new PointerError(`property "${key}" is not an own data property`);
    }
    if (existing.kind === 'data') {
      try {
        if (!Reflect.deleteProperty(container, key)) {
          throw new PointerError(`cannot delete property "${key}"`);
        }
      } catch (error) {
        if (error instanceof PointerError) throw error;
        throw new PointerError(`cannot delete property "${key}"`);
      }
    }
    return;
  }
  const existing = readOwn(container, key);
  if (existing.kind === 'hostile') {
    throw new PointerError(`property "${key}" is not an own data property`);
  }
  writeOwn(container, key, value);
}

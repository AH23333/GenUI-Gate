import type { IRNode, JsonValue } from '@genui/ir';
import { slotNodePath } from './slot-path';
import type { TraceEntry } from './types';

export interface Limits {
  maxDepth: number;
  maxNodes: number;
  maxChildrenPerNode: number;
  maxPropBytes: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxDepth: 32,
  maxNodes: 2000,
  maxChildrenPerNode: 64,
  maxPropBytes: 16384,
};

const PROP_SCAN_BUDGET = 100_000;

/** UTF-8 byte length of JSON.stringify(value), including its quote delimiters. */
function jsonStringByteSize(value: string): number {
  let total = 2;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      // Quotes and backslashes each gain one escape character.
      total += 2;
    } else if (code <= 0x1f) {
      // JSON uses short escapes for the five named controls and \u00XX for the rest.
      total += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        total += 4;
        i += 1;
      } else {
        // Well-formed JSON.stringify emits lone surrogates as \uXXXX.
        total += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      total += 6;
    } else if (code <= 0x7f) {
      total += 1;
    } else if (code <= 0x7ff) {
      total += 2;
    } else {
      total += 3;
    }
  }
  return total;
}

interface ArrayIndexScan {
  hasExtra: boolean;
  isDense: boolean;
}

function scanArrayIndexes(value: object, length: number): ArrayIndexScan | null {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  let count = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        count += 1;
        continue;
      }
    }
    return { hasExtra: true, isDense: false };
  }
  return { hasExtra: false, isDense: count === length };
}

/**
 * JSON-serialized size of a prop subtree. Counts escaped string bytes (UTF-8) *and*
 * object keys and non-string scalars: keys and digit strings are attacker-
 * controlled JSON too, so counting only string values let a payload like
 * `{ ["k".repeat(4000)]: 1 }` or a 90k-element numeric array weigh 0 bytes and
 * slip past maxPropBytes entirely (a silently disabled size limit).
 */
function propByteSize(value: JsonValue): number {
  // Most IR props are scalar JSON values. Avoid allocating a one-entry stack
  // for that common case; containers still use the bounded iterative scan.
  if (typeof value === 'string') return jsonStringByteSize(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).length : Number.POSITIVE_INFINITY;
  }
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (value === null) return 4;

  let total = 0;
  let budget = PROP_SCAN_BUDGET;
  const stack: JsonValue[] = [value];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (budget-- <= 0) return Number.POSITIVE_INFINITY;
    if (typeof current === 'string') {
      total += jsonStringByteSize(current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return Number.POSITIVE_INFINITY;
      total += String(current).length;
      continue;
    }
    if (typeof current === 'boolean') {
      total += current ? 4 : 5;
      continue;
    }
    if (current === null) {
      total += 4;
      continue;
    }
    if (typeof current !== 'object') return Number.POSITIVE_INFINITY;
    let isArray: boolean;
    try {
      isArray = Array.isArray(current);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
    if (isArray) {
      let lengthDescriptor: PropertyDescriptor | undefined;
      try {
        lengthDescriptor = Object.getOwnPropertyDescriptor(current, 'length');
      } catch {
        return Number.POSITIVE_INFINITY;
      }
      const length =
        lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        return Number.POSITIVE_INFINITY;
      }
      // A single array larger than the whole scan budget cannot fit; fail closed
      // before pushing/visiting one stack entry per index (huge sparse arrays OOM).
      if (length > PROP_SCAN_BUDGET) return Number.POSITIVE_INFINITY;
      const arrayScan = scanArrayIndexes(current as object, length);
      if (arrayScan === null || arrayScan.hasExtra || !arrayScan.isDense) return Number.POSITIVE_INFINITY;
      // Structural bytes: brackets plus one comma per element separator.
      total += 2 + Math.max(length - 1, 0);
      for (let i = length - 1; i >= 0; i--) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(current, String(i));
        } catch {
          return Number.POSITIVE_INFINITY;
        }
        if (descriptor === undefined || !('value' in descriptor)) return Number.POSITIVE_INFINITY;
        stack.push(descriptor.value as JsonValue);
      }
      continue;
    }
    // IR props are JSON objects. A nested Date/Map/class instance has no JSON
    // representation under the gate contract; counting its enumerable surface
    // as `{}` would let hostile values bypass maxPropBytes.
    if (!isPlainRecord(current)) return Number.POSITIVE_INFINITY;
    let keys: string[];
    try {
      // Count every own string key, including non-enumerable ones: the gate
      // already traverses hidden props, so skipping them here would let an
      // oversized nested value bypass maxPropBytes.
      const ownKeys = Reflect.ownKeys(current);
      for (const key of ownKeys) {
        if (typeof key !== 'string') return Number.POSITIVE_INFINITY;
      }
      keys = ownKeys as string[];
    } catch {
      return Number.POSITIVE_INFINITY;
    }
    if (keys.length > PROP_SCAN_BUDGET) return Number.POSITIVE_INFINITY;
    // Structural bytes: braces plus each key's UTF-8 bytes, quotes and colon.
    total += 2 + Math.max(keys.length - 1, 0);
    for (let i = keys.length - 1; i >= 0; i--) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        total += jsonStringByteSize(keys[i]!) + 1;
        descriptor = Object.getOwnPropertyDescriptor(current, keys[i]!);
      } catch {
        return Number.POSITIVE_INFINITY;
      }
      if (descriptor === undefined || !('value' in descriptor)) return Number.POSITIVE_INFINITY;
      stack.push(descriptor.value as JsonValue);
    }
  }
  return total;
}

interface Frame {
  kind: 'enter' | 'exit';
  node: IRNode;
  path: string;
  depth: number;
}

type OwnRead =
  | { readonly kind: 'data'; readonly value: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

function readOwnDataField(target: unknown, key: string): OwnRead {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    return { kind: 'unreadable' };
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined) return { kind: 'missing' };
    if (!('value' in descriptor)) return { kind: 'unreadable' };
    return { kind: 'data', value: descriptor.value };
  } catch {
    return { kind: 'unreadable' };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function pushUnreadable(violations: TraceEntry[], path: string, message: string): void {
  violations.push({
    ruleId: 'limits.unreadable-node',
    severity: 'critical',
    action: 'block',
    nodePath: path,
    message,
  });
}

const LIMIT_KEYS: readonly (keyof Limits)[] = ['maxDepth', 'maxNodes', 'maxChildrenPerNode', 'maxPropBytes'];

export function snapshotLimits(limits: Limits): Limits {
  if (limits === null || typeof limits !== 'object') {
    throw new RangeError('limits must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(limits);
  } catch {
    throw new RangeError('limits must be an object');
  }
  if (isArray) throw new RangeError('limits must be an object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(limits);
  } catch {
    throw new RangeError('limits must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('limits must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(limits);
  } catch {
    throw new RangeError('limits must be a readable object');
  }
  for (const key of keys) {
    // A misspelled key (maxNode) must not merge as a silent no-op:
    // the host would believe the limit tightened while the default stayed in force.
    if (typeof key !== 'string' || !(LIMIT_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(`limits has unknown key "${String(key)}" (known: ${LIMIT_KEYS.join(', ')})`);
    }
  }
  const copy: Partial<Record<keyof Limits, number>> = {};
  for (const key of LIMIT_KEYS) {
    const read = readOwnDataField(limits, key);
    if (read.kind !== 'data') {
      throw new RangeError(`limits.${key} must be an own data property`);
    }
    const value = read.value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`limits.${key} must be a finite non-negative number (safe integer)`);
    }
    copy[key] = value;
  }
  return copy as Limits;
}

export function checkLimits(
  root: IRNode,
  limits: Limits,
  visitProp?: (path: string, key: string | symbol, value: unknown, readable: boolean) => void,
): TraceEntry[] {
  // Snapshot and validate before traversal: NaN/Infinity silently disable every
  // comparison (`size > NaN` is false), and direct property reads could run getters.
  const resolved = snapshotLimits(limits);
  const violations: TraceEntry[] = [];
  let nodeCount = 0;
  let aborted = false;
  // Ancestor path only: a shared node in two sibling slots is a DAG, not a
  // cycle, while any back-edge on the current path must be pruned even when
  // this exported function is called directly with a large maxNodes limit.
  const onPath = new Set<IRNode>();
  const stack: Frame[] = [{ kind: 'enter', node: root, path: '<root>', depth: 1 }];

  while (stack.length > 0 && !aborted) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      onPath.delete(frame.node);
      continue;
    }
    const { node, path, depth } = frame;
    if (onPath.has(node)) {
      violations.push({
        ruleId: 'limits.tree-cycle',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `slot cycle detected at ${path}; recursive IR is not allowed`,
      });
      continue;
    }
    nodeCount += 1;

    if (!isPlainRecord(node)) {
      pushUnreadable(violations, path, `node at ${path} is not a plain object`);
      continue;
    }

    if (nodeCount > resolved.maxNodes) {
      violations.push({
        ruleId: 'limits.node-count',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `node count ${nodeCount} exceeds limit ${resolved.maxNodes}`,
      });
      aborted = true;
      continue;
    }

    onPath.add(node);
    stack.push({ kind: 'exit', node, path, depth });

    if (depth > resolved.maxDepth) {
      violations.push({
        ruleId: 'limits.tree-depth',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `depth ${depth} exceeds limit ${resolved.maxDepth}`,
      });
    }

    const propsRead = readOwnDataField(node, 'props');
    if (propsRead.kind !== 'data' || !isPlainRecord(propsRead.value)) {
      pushUnreadable(violations, path, `node props at ${path} are not readable own data`);
      continue;
    }
    const slotsRead = readOwnDataField(node, 'slots');
    if (slotsRead.kind !== 'data' || !isPlainRecord(slotsRead.value)) {
      pushUnreadable(violations, path, `node slots at ${path} are not readable own data`);
      continue;
    }
    const props = propsRead.value;
    const slots = slotsRead.value;

    let propKeys: (string | symbol)[];
    try {
      propKeys = Reflect.ownKeys(props);
    } catch {
      pushUnreadable(violations, path, `node props keys at ${path} are not readable`);
      continue;
    }
    for (const key of propKeys) {
      if (typeof key !== 'string') {
        visitProp?.(path, key, undefined, false);
        violations.push({
          ruleId: 'limits.prop-size',
          severity: 'critical',
          action: 'block',
          nodePath: `${path}.props.${String(key)}`,
          message: `prop "${String(key)}" is over scan budget, exceeds limit ${resolved.maxPropBytes}`,
        });
        continue;
      }
      const read = readOwnDataField(props, key);
      if (read.kind !== 'data') {
        visitProp?.(path, key, undefined, false);
        violations.push({
          ruleId: 'limits.prop-size',
          severity: 'critical',
          action: 'block',
          nodePath: `${path}.props.${key}`,
          message: `prop "${key}" is over scan budget, exceeds limit ${resolved.maxPropBytes}`,
        });
        continue;
      }
      const size = propByteSize(read.value as JsonValue);
      if (size > resolved.maxPropBytes) {
        violations.push({
          ruleId: 'limits.prop-size',
          severity: 'critical',
          action: 'block',
          nodePath: `${path}.props.${key}`,
          message: `prop "${key}" is ${size === Number.POSITIVE_INFINITY ? 'over scan budget' : `${size} bytes`}, exceeds limit ${resolved.maxPropBytes}`,
        });
      }
      visitProp?.(path, key, read.value, true);
    }

    let slotNames: (string | symbol)[];
    try {
      slotNames = Reflect.ownKeys(slots);
    } catch {
      pushUnreadable(violations, path, `node slots keys at ${path} are not readable`);
      continue;
    }
    let childCount = 0;
    const resolvedSlots: Array<{ readonly name: string; readonly children: unknown; readonly length: number }> = [];
    for (const slotName of slotNames) {
      if (typeof slotName !== 'string') {
        pushUnreadable(
          violations,
          slotNodePath(path, String(slotName)),
          'slot name must be a string (symbol keys are not allowed)',
        );
        continue;
      }
      const slotBase = slotNodePath(path, slotName);
      const slotRead = readOwnDataField(slots, slotName);
      if (slotRead.kind !== 'data') {
        pushUnreadable(violations, slotBase, `slot "${slotName}" at ${path} is not an own data property`);
        continue;
      }
      const children = slotRead.value;
      let isArray: boolean;
      try {
        isArray = Array.isArray(children);
      } catch {
        pushUnreadable(violations, slotBase, `slot "${slotName}" at ${path} is not readable`);
        continue;
      }
      if (!isArray) {
        pushUnreadable(violations, slotBase, `slot "${slotName}" at ${path} is not an array`);
        continue;
      }
      const lengthRead = readOwnDataField(children, 'length');
      if (
        lengthRead.kind !== 'data' ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        pushUnreadable(violations, slotBase, `slot "${slotName}" length at ${path} is not readable`);
        continue;
      }
      childCount += lengthRead.value;
      if (childCount > resolved.maxChildrenPerNode) {
        violations.push({
          ruleId: 'limits.children-count',
          severity: 'critical',
          action: 'block',
          nodePath: path,
          message: `node has ${childCount} children, exceeds limit ${resolved.maxChildrenPerNode}`,
        });
        return violations;
      }
      const childrenScan = scanArrayIndexes(children as object, lengthRead.value);
      if (childrenScan === null || childrenScan.hasExtra) {
        pushUnreadable(
          violations,
          slotBase,
          `slot children carry extra properties at ${slotBase}`,
        );
        continue;
      }
      if (!childrenScan.isDense) {
        pushUnreadable(
          violations,
          slotBase,
          `slot children must not be sparse at ${slotBase}`,
        );
        continue;
      }
      resolvedSlots.push({ name: slotName, children, length: lengthRead.value });
    }

    for (let s = resolvedSlots.length - 1; s >= 0; s--) {
      const slot = resolvedSlots[s]!;
      for (let j = slot.length - 1; j >= 0; j--) {
        const childRead = readOwnDataField(slot.children, String(j));
        const childPath = slotNodePath(path, slot.name, j);
        if (childRead.kind !== 'data') {
          pushUnreadable(violations, childPath, `slot entry at ${childPath} is not an own data property`);
          break;
        }
        stack.push({
          kind: 'enter',
          node: childRead.value as IRNode,
          path: childPath,
          depth: depth + 1,
        });
      }
    }
  }

  return violations;
}

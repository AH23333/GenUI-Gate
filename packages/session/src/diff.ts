import { canonicalize } from '@genui/ir';
import type { IRNode, JsonValue } from '@genui/ir';

const MAX_DIFF_JSON_DEPTH = 256;

function readPropsData(target: object, key: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError('props descriptor is not readable');
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError('props value must be an own data property');
  }
  return descriptor.value;
}

/**
 * Descriptor-safe snapshot of props for canonical comparison. Unlike
 * canonicalize() alone, hidden non-enumerable own data properties are included
 * (policy/gate traversal sees them) and accessors are rejected without running.
 */
function snapshotPropsJson(value: unknown, depth: number, active: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('props must contain only finite numbers');
    return value;
  }
  if (typeof value !== 'object') throw new RangeError('props must be a JSON value');
  if (depth >= MAX_DIFF_JSON_DEPTH || active.has(value)) {
    throw new RangeError('props exceeds depth limit or contains a cycle');
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('props value is not readable');
  }
  active.add(value);
  try {
    if (isArray) {
      const lengthValue = readPropsData(value, 'length');
      if (typeof lengthValue !== 'number' || !Number.isSafeInteger(lengthValue) || lengthValue < 0) {
        throw new RangeError('props array length is invalid');
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        throw new RangeError('props array keys are not readable');
      }
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key === 'string') {
          const index = Number(key);
          if (Number.isSafeInteger(index) && index >= 0 && index < lengthValue && String(index) === key) {
            indexCount += 1;
            continue;
          }
        }
        throw new RangeError('props array carries extra properties');
      }
      if (indexCount !== lengthValue) throw new RangeError('props array must not be sparse');
      const items: JsonValue[] = [];
      for (let index = 0; index < lengthValue; index += 1) {
        items.push(snapshotPropsJson(readPropsData(value, String(index)), depth + 1, active));
      }
      return items;
    }
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      throw new RangeError('props prototype is not readable');
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('props must contain only plain JSON objects');
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      throw new RangeError('props object keys are not readable');
    }
    const copy: Record<string, JsonValue> = {};
    for (const key of keys) {
      if (typeof key !== 'string') throw new RangeError('props objects must not carry symbol keys');
      const child = snapshotPropsJson(readPropsData(value, key), depth + 1, active);
      Object.defineProperty(copy, key, {
        value: child,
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
 * 提案 diff（v2 §9.1：stage 时生成 IR′ + diff）。
 *
 * 语义（MVP，KAN-025）：路径键控的结构 diff——
 * - 路径 = gate nodePath 约定 `<root>/slots.<name>[<idx>]`；槽名中的 `% / [ ]`
 *   转义为 `%25 %2F %5B %5D`，避免病态槽名与结构分隔符碰撞导致 Map 覆盖丢节点；
 * - added：IR′ 中存在、基线中不存在的路径；
 * - removed：基线中存在、IR′ 中不存在的路径；
 * - changed：同路径但组件 type 或 props 规范化文本不同；
 * - unchangedCount：同路径且 type/props 全等的信息计数。
 *
 * 位置键控的已知局限：兄弟节点插入会使后续兄弟的索引路径整体偏移（计为
 * added+removed 而非移动），预览语义偏保守但确定。语义级移动检测（按 id）留给
 * devtools 增强，不进核心。列表按文档序（插入序）排列，确定性。
 */
export interface ProposalDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly unchangedCount: number;
}

interface NodeInfo {
  readonly type: string;
  readonly propsCanonical: string;
}

interface CollectFrame {
  readonly kind: 'enter' | 'exit';
  readonly node: IRNode;
  readonly path: string;
}

/**
 * 显式栈、文档序（与 policy 主遍历同序：槽名键序 + 索引序）收集路径 → 节点摘要。
 * 环状 slots（如被投毒的调试快照）不能无限展开：祖先路径上重现同一节点引用
 * 即抛 RangeError，由调用方决定按损坏快照处理（buildTimeline 的 safeCounts 捕获）。
 */
function isObjectLike(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnData(target: unknown, key: string, where: string): unknown {
  if (!isObjectLike(target)) {
    throw new RangeError(`diffTrees: invalid node at ${where}`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError(`diffTrees: unreadable node at ${where}`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`diffTrees: ${where}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function isArraySafe(value: unknown, where: string): value is unknown[] {
  try {
    if (Array.isArray(value)) return true;
  } catch {
    throw new RangeError(`diffTrees: unreadable value at ${where}`);
  }
  return false;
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

/** Encode path delimiters inside slot names so every tree node maps to a unique path. */
function encodeSlotName(slotName: string): string {
  return slotName
    .replace(/%/g, '%25')
    .replace(/\//g, '%2F')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}

function collect(root: IRNode, out: Map<string, NodeInfo>): void {
  const onPath = new Set<object>();
  const stack: CollectFrame[] = [{ kind: 'enter', node: root, path: '<root>' }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      onPath.delete(frame.node as object);
      continue;
    }
    const rawNode: unknown = frame.node;
    if (!isPlainRecord(rawNode)) {
      throw new RangeError(`diffTrees: invalid node at ${frame.path}`);
    }
    const idValue = readOwnData(rawNode, 'id', frame.path);
    if (
      typeof idValue !== 'string' ||
      (idValue.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(idValue))
    ) {
      throw new RangeError(`diffTrees: ${frame.path}.id must be a non-empty string`);
    }
    const typeValue = readOwnData(rawNode, 'type', frame.path);
    if (typeof typeValue !== 'string' || typeValue.trim() === '') {
      throw new RangeError(`diffTrees: ${frame.path}.type must be a non-empty string`);
    }
    const propsValue = readOwnData(rawNode, 'props', frame.path);
    if (!isPlainRecord(propsValue)) {
      throw new RangeError(`diffTrees: ${frame.path}.props must be a plain object`);
    }
    const slotsValue = readOwnData(rawNode, 'slots', frame.path);
    if (!isPlainRecord(slotsValue)) {
      throw new RangeError(`diffTrees: ${frame.path}.slots must be a plain object`);
    }
    if (onPath.has(rawNode as object)) {
      throw new RangeError(`diffTrees: slot cycle detected at ${frame.path}`);
    }
    onPath.add(rawNode as object);
    stack.push({ kind: 'exit', node: frame.node, path: frame.path });
    let propsCanonical: string;
    try {
      propsCanonical = canonicalize(snapshotPropsJson(propsValue, 0, new Set<object>()));
    } catch {
      throw new RangeError(`diffTrees: invalid props at ${frame.path}`);
    }
    out.set(frame.path, { type: typeValue, propsCanonical });

    if (!isObjectLike(slotsValue) || isArraySafe(slotsValue, `${frame.path}.slots`)) {
      throw new RangeError(`diffTrees: ${frame.path}.slots must be an object`);
    }
    let names: (string | symbol)[];
    try {
      // Diff every own slot name, including hidden non-enumerable ones, so the
      // proposal diff matches the policy/gate tree traversal.
      names = Reflect.ownKeys(slotsValue);
    } catch {
      throw new RangeError(`diffTrees: unreadable slots at ${frame.path}`);
    }
    for (let n = names.length - 1; n >= 0; n--) {
      const slotName = names[n]!;
      if (typeof slotName !== 'string') {
        throw new RangeError(`diffTrees: ${frame.path}.slots must not carry symbol keys`);
      }
      const where = `${frame.path}/slots.${encodeSlotName(slotName)}`;
      const children = readOwnData(slotsValue, slotName, `${frame.path}.slots`);
      if (!isArraySafe(children, where)) {
        throw new RangeError(`diffTrees: ${where} must be an array`);
      }
      let lengthDescriptor: PropertyDescriptor | undefined;
      try {
        lengthDescriptor = Object.getOwnPropertyDescriptor(children, 'length');
      } catch {
        throw new RangeError(`diffTrees: unreadable slot array at ${where}`);
      }
      const length =
        lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        throw new RangeError(`diffTrees: invalid slot array length at ${where}`);
      }
      const childrenScan = scanArrayIndexes(children as object, length);
      if (childrenScan === null || childrenScan.hasExtra) {
        throw new RangeError(`diffTrees: ${where} must not carry extra properties`);
      }
      if (!childrenScan.isDense) {
        throw new RangeError(`diffTrees: ${where} must not be sparse`);
      }
      for (let i = length - 1; i >= 0; i--) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(children, String(i));
        } catch {
          throw new RangeError(`diffTrees: unreadable slot entry at ${where}[${i}]`);
        }
        if (descriptor === undefined || !('value' in descriptor)) {
          throw new RangeError(`diffTrees: ${where}[${i}] must be an own data property`);
        }
        const child = descriptor.value as IRNode;
        const childPath = `${where}[${i}]`;
        if (!isObjectLike(child)) {
          throw new RangeError(`diffTrees: invalid node at ${childPath}`);
        }
        stack.push({ kind: 'enter', node: child, path: childPath });
      }
    }
  }
}

export function diffTrees(previous: IRNode | null, next: IRNode): ProposalDiff {
  const prevMap = new Map<string, NodeInfo>();
  if (previous !== null) collect(previous, prevMap);
  const nextMap = new Map<string, NodeInfo>();
  collect(next, nextMap);

  const added: string[] = [];
  const changed: string[] = [];
  let unchangedCount = 0;
  for (const [path, info] of nextMap) {
    const prev = prevMap.get(path);
    if (prev === undefined) {
      added.push(path);
    } else if (prev.type !== info.type || prev.propsCanonical !== info.propsCanonical) {
      changed.push(path);
    } else {
      unchangedCount += 1;
    }
  }
  const removed: string[] = [];
  for (const path of prevMap.keys()) {
    if (!nextMap.has(path)) removed.push(path);
  }
  return { added, removed, changed, unchangedCount };
}

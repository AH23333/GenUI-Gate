import type { IRNode, JsonValue } from '@genui/ir';
import { cloneJsonValueSnapshot } from './json-clone';
import { checkLimits, DEFAULT_LIMITS, snapshotLimits, type Limits } from './limits';
import type { Severity, TraceEntry } from './types';

/** 单帧 fix 链应用次数上限（v2 §6.6），超次降级 block */
export const MAX_FIX_CHAIN = 50;
/** fix 路径段数上限：applyFixes 独立使用时的递归深度护栏（与 limits.maxDepth 对齐） */
export const MAX_FIX_PATH_DEPTH = 32;
const FIXER_INPUT_STOP_RULES = new Set([
  'limits.unreadable-node',
  'limits.tree-cycle',
  'limits.node-count',
  'limits.children-count',
  'limits.prop-size',
]);

/**
 * 具名修复器（v2 §6.4）：纯函数，输入目标节点，输出修复后节点 + before/after 快照。
 * 完备性契约：修复后触发该规则的判定不得再次命中；无法修复时返回 null（fail-closed 升级 block）。
 */
export type Fixer = (node: IRNode) => FixerResult | null;

export interface FixerResult {
  node: IRNode;
  before: JsonValue;
  after: JsonValue;
}

export interface FixRequest {
  ruleId: string;
  severity: Severity;
  nodePath: string;
  fixer: string;
  message: string;
}

export interface FixResult {
  ir: IRNode;
  trace: TraceEntry[];
  applied: number;
}

interface PathSegment {
  slot: string;
  index: number;
}

interface Applied {
  node: IRNode;
  before: JsonValue;
  after: JsonValue;
}

/**
 * 解析 trace nodePath（`<root>/slots.a[0]/slots.b[2]` 形态）。
 * 槽名中的 `% / [ ]` 按路径约定编码为 `%25 %2F %5B %5D`，解析时还原；
 * 返回 null 表示不可解析（非法转义、原始病态字符或格式非法）。
 */
const SLOT_ESCAPES: Readonly<Record<string, string>> = {
  '%25': '%',
  '%2F': '/',
  '%5B': '[',
  '%5D': ']',
};

function decodeSlotName(encoded: string): string | null {
  let decoded = '';
  for (let i = 0; i < encoded.length; i += 1) {
    const ch = encoded[i]!;
    if (ch !== '%') {
      decoded += ch;
      continue;
    }
    const code = encoded.slice(i, i + 3).toUpperCase();
    const replacement = SLOT_ESCAPES[code];
    if (code.length !== 3 || replacement === undefined) return null;
    decoded += replacement;
    i += 2;
  }
  return decoded;
}

export function parseNodePath(path: string): PathSegment[] | null {
  const ROOT = '<root>';
  if (path === ROOT) return [];
  if (!path.startsWith(`${ROOT}/slots.`)) return null;
  const segments: PathSegment[] = [];
  let rest = path.slice(ROOT.length);
  while (rest.length > 0) {
    const match = /^\/slots\.([^\[\]/]*)\[(0|[1-9]\d*)\]/.exec(rest);
    if (match === null) return null;
    const slot = decodeSlotName(match[1]!);
    const index = Number(match[2]);
    if (slot === null || !Number.isSafeInteger(index)) return null;
    segments.push({ slot, index });
    rest = rest.slice(match[0].length);
  }
  return segments;
}

interface OwnField {
  ok: boolean;
  present: boolean;
  value: unknown;
}

function readOwnField(record: object, key: string): OwnField {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { ok: true, present: false, value: undefined };
    if (!('value' in descriptor)) return { ok: false, present: true, value: undefined };
    return { ok: true, present: true, value: descriptor.value };
  } catch {
    return { ok: false, present: true, value: undefined };
  }
}

function readSlotsRecord(node: object): Record<string, unknown> | null {
  const read = readOwnField(node, 'slots');
  if (!read.ok || !read.present || typeof read.value !== 'object' || read.value === null) return null;
  try {
    if (Array.isArray(read.value)) return null;
  } catch {
    return null;
  }
  return read.value as Record<string, unknown>;
}

const MAX_FIXER_INPUT_DEPTH = 256;
const MAX_FIXER_INPUT_VALUES = 200_000;

interface FixerCloneState {
  remaining: number;
}

class FixerInputCloneError extends Error {
  readonly structural: boolean;
  constructor(message: string, structural: boolean) {
    super(message);
    this.name = 'FixerInputCloneError';
    this.structural = structural;
  }
}

function failFixerInputClone(message: string, structural = true): never {
  throw new FixerInputCloneError(message, structural);
}

function cloneFixerInput(
  value: unknown,
  state: FixerCloneState = { remaining: MAX_FIXER_INPUT_VALUES },
  depth = 0,
  active = new Set<object>(),
  allowNonJsonLeaves = false,
): unknown {
  if (state.remaining <= 0) failFixerInputClone('fixer input exceeds value budget');
  state.remaining -= 1;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      if (allowNonJsonLeaves) return value;
      failFixerInputClone('fixer input contains a non-finite number', false);
    }
    return value;
  }
  if (typeof value !== 'object') {
    if (allowNonJsonLeaves) return value;
    failFixerInputClone('fixer input contains a non-JSON value', false);
  }
  if (depth >= MAX_FIXER_INPUT_DEPTH) failFixerInputClone('fixer input exceeds depth budget');
  if (active.has(value)) failFixerInputClone('fixer input contains a cycle');
  active.add(value);
  try {
    const isArray = Array.isArray(value);
    if (!isArray) {
      let proto: object | null;
      try {
        proto = Object.getPrototypeOf(value);
      } catch {
        failFixerInputClone('fixer input has an unreadable prototype');
      }
      if (proto !== Object.prototype && proto !== null) {
        // Snapshot fixer results still detach the JSON-shaped shell around a
        // non-JSON leaf (Date, Map, class instance) so post-fix limits and
        // policy checks inspect the same view the fixer returned. The opaque
        // leaf itself is kept by reference for those checks to reject.
        if (allowNonJsonLeaves) return value;
        failFixerInputClone('fixer input contains a non-plain object', false);
      }
    }
    if (isArray) {
      const length = readOwnField(value, 'length');
      if (
        !length.ok ||
        !length.present ||
        typeof length.value !== 'number' ||
        !Number.isSafeInteger(length.value) ||
        length.value < 0
      ) {
        failFixerInputClone('fixer input has an unreadable array');
      }
      if (!hasOnlyArrayIndexes(value, length.value)) {
        failFixerInputClone('fixer input has a sparse array');
      }
      const copy: unknown[] = [];
      for (let i = 0; i < length.value; i += 1) {
        const item = readOwnField(value, String(i));
        if (!item.ok || !item.present) failFixerInputClone('fixer input has an unreadable array item');
        copy.push(cloneFixerInput(item.value, state, depth + 1, active, allowNonJsonLeaves));
      }
      return copy;
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      failFixerInputClone('fixer input has unreadable keys');
    }
    if (keys.some((key) => typeof key !== 'string')) failFixerInputClone('fixer input has a symbol key');
    const copy: Record<string, unknown> = {};
    for (const key of keys as string[]) {
      const field = readOwnField(value, key);
      if (!field.ok || !field.present) failFixerInputClone('fixer input has an unreadable field');
      Object.defineProperty(copy, key, {
        value: cloneFixerInput(field.value, state, depth + 1, active, allowNonJsonLeaves),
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

function hasOnlyArrayIndexes(value: object, length: number): boolean {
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
  return indexCount === length;
}

function copyDataArray(value: object, length: number): unknown[] | null {
  const out = new Array<unknown>(length);
  for (let i = 0; i < length; i++) {
    const read = readOwnField(value, String(i));
    if (!read.ok || !read.present) return null;
    out[i] = read.value;
  }
  return out;
}

interface OwnEntry {
  key: string;
  value: unknown;
  enumerable: boolean;
  writable: boolean;
  configurable: boolean;
}

function snapshotOwnEntries(record: object): OwnEntry[] | null {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    return null;
  }
  const entries: OwnEntry[] = [];
  for (const key of keys) {
    if (typeof key !== 'string') return null;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(record, key);
    } catch {
      return null;
    }
    if (descriptor === undefined || !('value' in descriptor)) return null;
    entries.push({
      key,
      value: descriptor.value,
      enumerable: descriptor.enumerable === true,
      writable: descriptor.writable === true,
      configurable: descriptor.configurable === true,
    });
  }
  return entries;
}

function cloneSlotsWithUpdate(
  entries: readonly OwnEntry[],
  updatedSlot: string,
  newChildren: IRNode[],
): Record<string, IRNode[]> {
  const out: Record<string, IRNode[]> = {};
  for (const entry of entries) {
    const value = entry.key === updatedSlot ? newChildren : (entry.value as IRNode[]);
    Object.defineProperty(out, entry.key, {
      value,
      writable: entry.writable,
      enumerable: entry.enumerable,
      configurable: entry.configurable,
    });
  }
  return out;
}

function snapshotFixerResult(result: unknown): FixerResult | null {
  if (result === null || typeof result !== 'object') return null;
  let isArray: boolean;
  try {
    isArray = Array.isArray(result);
  } catch {
    return null;
  }
  if (isArray) return null;
  let resultProto: object | null;
  try {
    resultProto = Object.getPrototypeOf(result);
  } catch {
    return null;
  }
  if (resultProto !== Object.prototype && resultProto !== null) return null;
  let resultKeys: (string | symbol)[];
  try {
    resultKeys = Reflect.ownKeys(result);
  } catch {
    return null;
  }
  for (const key of resultKeys) {
    // A typo or hidden field in a fixer result must not silently disappear:
    // the fixer contract is closed to node/before/after.
    if (typeof key !== 'string' || (key !== 'node' && key !== 'before' && key !== 'after')) return null;
  }
  const nodeRead = readOwnField(result, 'node');
  const beforeRead = readOwnField(result, 'before');
  const afterRead = readOwnField(result, 'after');
  if (!nodeRead.ok || !nodeRead.present) return null;
  if (!beforeRead.ok || !beforeRead.present || !afterRead.ok || !afterRead.present) return null;
  const before = cloneJsonValueSnapshot(beforeRead.value, 'fixer result.before');
  const after = cloneJsonValueSnapshot(afterRead.value, 'fixer result.after');
  if (!before.ok || !after.ok) return null;
  const node = nodeRead.value;
  if (node === null || typeof node !== 'object') return null;
  try {
    if (Array.isArray(node)) return null;
  } catch {
    return null;
  }
  let nodeProto: object | null;
  try {
    nodeProto = Object.getPrototypeOf(node);
  } catch {
    return null;
  }
  if (nodeProto !== Object.prototype && nodeProto !== null) return null;
  // The returned node is the next IR view handed to post-fix limits, schema,
  // policy recheck and eventually the host. Snapshot it once through the same
  // descriptor-safe cloner used for fixer input so a stateful Proxy/accessor
  // cannot pass those checks with one view and later render another. Non-JSON
  // leaves (Date, Map, NaN) are preserved inside the detached copy so post-fix
  // limits still reject them with limits.prop-size instead of bypassing the
  // snapshot and returning the raw caller-owned node.
  let clonedNode: unknown;
  try {
    clonedNode = cloneFixerInput(
      node,
      { remaining: MAX_FIXER_INPUT_VALUES },
      0,
      new Set<object>(),
      true,
    );
  } catch {
    return null;
  }
  if (clonedNode === null || typeof clonedNode !== 'object' || Array.isArray(clonedNode)) return null;
  return { node: clonedNode as IRNode, before: before.value, after: after.value };
}

function cloneNodeWithSlots(entries: readonly OwnEntry[], nextSlots: Record<string, IRNode[]>): IRNode {
  const out: Record<string, unknown> = {};
  let placedSlots = false;
  for (const entry of entries) {
    if (entry.key === 'slots') {
      Object.defineProperty(out, 'slots', {
        value: nextSlots,
        writable: entry.writable,
        enumerable: entry.enumerable,
        configurable: entry.configurable,
      });
      placedSlots = true;
      continue;
    }
    Object.defineProperty(out, entry.key, {
      value: entry.value,
      writable: entry.writable,
      enumerable: entry.enumerable,
      configurable: entry.configurable,
    });
  }
  if (!placedSlots) {
    Object.defineProperty(out, 'slots', {
      value: nextSlots,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out as unknown as IRNode;
}

function applyAtPath(
  node: IRNode,
  segments: PathSegment[],
  fixer: Fixer,
  limits: Limits,
  enforceSubtreeDepth: boolean,
  pathDepth = 0,
): Applied | null {
  if (segments.length === 0) {
    let rawResult: unknown;
    try {
      const fixerInput = cloneFixerInput(node);
      if (fixerInput === null || typeof fixerInput !== 'object' || Array.isArray(fixerInput)) return null;
      // The clone is a single isolated snapshot of the target node. Re-check it
      // against the same limits so a stateful Proxy cannot pass the global
      // preflight with one view and hand a different oversized/invalid view to
      // the fixer. When the root input satisfies maxDepth, the subtree sits
      // pathDepth levels below the root and only the remaining depth budget
      // applies; legacy direct calls on already-too-deep inputs keep the full
      // subtree budget so paths within the recursion guard stay addressable.
      const subtreeLimits: Limits = {
        ...limits,
        maxDepth: enforceSubtreeDepth
          ? Math.max(1, limits.maxDepth - pathDepth)
          : limits.maxDepth,
      };
      if (checkLimits(fixerInput as IRNode, subtreeLimits).length > 0) return null;
      rawResult = fixer(fixerInput as IRNode);
    } catch {
      return null;
    }
    const result = snapshotFixerResult(rawResult);
    if (result === null) return null;
    return { node: result.node, before: result.before, after: result.after };
  }
  if (node === null || typeof node !== 'object') return null;
  const seg = segments[0]!;
  const slots = readSlotsRecord(node);
  if (slots === null) return null;
  // Snapshot the ancestor node/slots/child arrays before descending: a fixer
  // closure can still reach the caller's original root and mutate it while the
  // recursive fixer runs. Rebuilding from live originals afterwards would leak
  // those unrecorded mutations (or sparse children) into the returned IR.
  const rawNodeEntries = snapshotOwnEntries(node);
  if (rawNodeEntries === null) return null;
  const nodeEntries: OwnEntry[] = [];
  for (const entry of rawNodeEntries) {
    if (entry.key === 'slots') {
      nodeEntries.push(entry);
      continue;
    }
    try {
      nodeEntries.push({
        key: entry.key,
        value: cloneFixerInput(entry.value, { remaining: MAX_FIXER_INPUT_VALUES }, 0, new Set<object>(), true),
        enumerable: entry.enumerable,
        writable: entry.writable,
        configurable: entry.configurable,
      });
    } catch {
      return null;
    }
  }
  const slotsEntries = snapshotOwnEntries(slots);
  if (nodeEntries === null || slotsEntries === null) return null;
  const slotRead = readOwnField(slots, seg.slot);
  if (!slotRead.ok || !slotRead.present) return null;
  const children = slotRead.value;
  let isArray = false;
  try {
    isArray = Array.isArray(children);
  } catch {
    isArray = false;
  }
  if (!isArray) return null;
  const lengthRead = readOwnField(children as object, 'length');
  if (
    !lengthRead.ok ||
    !lengthRead.present ||
    typeof lengthRead.value !== 'number' ||
    !Number.isSafeInteger(lengthRead.value) ||
    lengthRead.value < 0
  ) {
    return null;
  }
  if (!hasOnlyArrayIndexes(children as object, lengthRead.value)) return null;
  if (seg.index >= lengthRead.value) return null;
  const copied = copyDataArray(children as object, lengthRead.value);
  if (copied === null) return null;
  const childValue = copied[seg.index];
  const slotsSnapshots: OwnEntry[] = [];
  let replacedTargetSlot = false;
  for (const entry of slotsEntries) {
    if (entry.key === seg.slot) {
      slotsSnapshots.push({
        key: entry.key,
        value: copied,
        enumerable: entry.enumerable,
        writable: entry.writable,
        configurable: entry.configurable,
      });
      replacedTargetSlot = true;
      continue;
    }
    let entryIsArray = false;
    try {
      entryIsArray = Array.isArray(entry.value);
    } catch {
      return null;
    }
    if (!entryIsArray) {
      slotsSnapshots.push(entry);
      continue;
    }
    const entryLength = readOwnField(entry.value as object, 'length');
    if (
      !entryLength.ok ||
      !entryLength.present ||
      typeof entryLength.value !== 'number' ||
      !Number.isSafeInteger(entryLength.value) ||
      entryLength.value < 0
    ) {
      return null;
    }
    if (!hasOnlyArrayIndexes(entry.value as object, entryLength.value)) return null;
    const copiedSlot = copyDataArray(entry.value as object, entryLength.value);
    if (copiedSlot === null) return null;
    slotsSnapshots.push({
      key: entry.key,
      value: copiedSlot,
      enumerable: entry.enumerable,
      writable: entry.writable,
      configurable: entry.configurable,
    });
  }
  if (!replacedTargetSlot) return null;
  const appliedNode = applyAtPath(
    childValue as IRNode,
    segments.slice(1),
    fixer,
    limits,
    enforceSubtreeDepth,
    pathDepth + 1,
  );
  if (appliedNode === null) return null;
  const newChildren = copied as IRNode[];
  newChildren[seg.index] = appliedNode.node;
  const nextSlots = cloneSlotsWithUpdate(slotsSnapshots, seg.slot, newChildren);
  const clonedNode = cloneNodeWithSlots(nodeEntries, nextSlots);
  return { node: clonedNode, before: appliedNode.before, after: appliedNode.after };
}

function degrade(request: FixRequest, reason: string): TraceEntry {
  return {
    ruleId: request.ruleId,
    severity: 'error',
    action: 'block',
    nodePath: request.nodePath,
    message: `${request.message}; ${reason}`,
  };
}

const FIX_REQUEST_KEYS = ['ruleId', 'severity', 'nodePath', 'fixer', 'message'] as const;
const FIX_REQUEST_STRING_KEYS = ['ruleId', 'nodePath', 'fixer', 'message'] as const;

/**
 * A request is only usable when its fields have the declared types: a non-string
 * nodePath would make `parseNodePath` throw TypeError out of applyFixes (breaking
 * the fail-closed contract), and an unknown severity would leak an invalid value
 * into the gate trace, which downstream consumers treat as a closed enum.
 */
function isUsableFixRequest(copy: Record<string, unknown>): boolean {
  for (const key of FIX_REQUEST_STRING_KEYS) {
    const value = copy[key];
    if (typeof value !== 'string' || value.trim() === '') return false;
  }
  // A successful request emits severity/action = <request severity>/transform.
  // Only warn/transform and error/transform are legal v2 combinations; info and
  // critical requests would leak an illegal trace entry into downstream consumers.
  return copy['severity'] === 'warn' || copy['severity'] === 'error';
}

function snapshotFixRequests(raw: unknown): FixRequest[] | null {
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    isArray = false;
  }
  if (!isArray) return null;
  const lengthRead = readOwnField(raw as object, 'length');
  if (
    !lengthRead.ok ||
    !lengthRead.present ||
    typeof lengthRead.value !== 'number' ||
    !Number.isSafeInteger(lengthRead.value) ||
    lengthRead.value < 0
  ) {
    return null;
  }
  let arrayKeys: (string | symbol)[];
  try {
    arrayKeys = Reflect.ownKeys(raw as object);
  } catch {
    return null;
  }
  let indexCount = 0;
  for (const key of arrayKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < lengthRead.value && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    return null;
  }
  if (indexCount !== lengthRead.value) return null;
  const requests: FixRequest[] = [];
  for (let i = 0; i < lengthRead.value; i++) {
    const itemRead = readOwnField(raw as object, String(i));
    if (!itemRead.ok || !itemRead.present) return null;
    const value = itemRead.value;
    if (typeof value !== 'object' || value === null) return null;
    let valueIsArray = false;
    try {
      valueIsArray = Array.isArray(value);
    } catch {
      return null;
    }
    if (valueIsArray) return null;
    let valueProto: object | null;
    try {
      valueProto = Object.getPrototypeOf(value);
    } catch {
      return null;
    }
    if (valueProto !== Object.prototype && valueProto !== null) return null;
    let valueKeys: (string | symbol)[];
    try {
      valueKeys = Reflect.ownKeys(value);
    } catch {
      return null;
    }
    for (const key of valueKeys) {
      if (typeof key !== 'string' || !(FIX_REQUEST_KEYS as readonly string[]).includes(key)) return null;
    }
    const copy: Record<string, unknown> = {};
    for (const key of FIX_REQUEST_KEYS) {
      const fieldRead = readOwnField(value, key);
      if (!fieldRead.ok || !fieldRead.present) return null;
      copy[key] = fieldRead.value;
    }
    if (!isUsableFixRequest(copy)) return null;
    requests.push(copy as unknown as FixRequest);
  }
  return requests;
}

function readOwnFixer(fixers: unknown, name: string): Fixer | undefined {
  if (typeof fixers !== 'object' || fixers === null) return undefined;
  const read = readOwnField(fixers, name);
  if (!read.ok || !read.present) return undefined;
  return typeof read.value === 'function' ? (read.value as Fixer) : undefined;
}

function unreadableRequestTrace(): TraceEntry {
  return {
    ruleId: 'fix.unreadable-request',
    severity: 'error',
    action: 'block',
    nodePath: '<root>',
    message: 'fix requests are unreadable (own data descriptors required)',
  };
}

/**
 * 应用 fix 链（v2 §6.1 fix 阶段 / §6.4 / §6.6）。
 * 逐请求串行应用；任何失败（未知修复器、路径失效、修复器拒绝、路径过深）
 * 一律 fail-closed 降级为 error+block，绝不静默跳过。
 * 请求总数超过 `MAX_FIX_CHAIN` 时**整批拒绝**（全部降级 error+block、不应用任何修复、
 * IR 原样返回）——分批「修前 50 降级其余」会让二次 gate 继续修复剩余请求，
 * 违反 §15.0 幂等性（IR 不动点），故超限语义为全有或全无。
 * 返回的 ir 与输入不共享可变结构（路径上结构重建，其余共享）。
 */
export function applyFixes(
  root: IRNode,
  requests: readonly FixRequest[],
  fixers: Readonly<Record<string, Fixer>>,
  limits: Limits = DEFAULT_LIMITS,
): FixResult {
  const trace: TraceEntry[] = [];
  const safeRequests = snapshotFixRequests(requests);
  if (safeRequests === null) {
    return { ir: root, trace: [unreadableRequestTrace()], applied: 0 };
  }
  if (safeRequests.length > MAX_FIX_CHAIN) {
    for (const request of safeRequests) {
      trace.push(degrade(request, `fix chain exceeded ${MAX_FIX_CHAIN} applications, all fixes rejected`));
    }
    return { ir: root, trace, applied: 0 };
  }
  if (safeRequests.length === 0) return { ir: root, trace, applied: 0 };
  // Fixers receive a deep isolated copy. Validate the input with the same
  // structural and prop-size limits before cloning so a policy mutation or a
  // direct applyFixes call cannot make a sparse hostile array an unbounded walk.
  const resolvedLimits = snapshotLimits(limits);
  const inputLimits = checkLimits(root, resolvedLimits);
  const inputLimitTrace = inputLimits.filter((entry) => FIXER_INPUT_STOP_RULES.has(entry.ruleId));
  if (inputLimitTrace.length > 0) return { ir: root, trace: inputLimitTrace, applied: 0 };
  const enforceSubtreeDepth = !inputLimits.some((entry) => entry.ruleId === 'limits.tree-depth');
  let ir = root;
  let applied = 0;

  for (const request of safeRequests) {
    const fixer = readOwnFixer(fixers, request.fixer);
    if (typeof fixer !== 'function') {
      trace.push(degrade(request, `unknown fixer "${request.fixer}"`));
      continue;
    }
    const segments = parseNodePath(request.nodePath);
    if (segments === null || segments.length > MAX_FIX_PATH_DEPTH) {
      trace.push(degrade(request, `unusable fix path "${request.nodePath}"`));
      continue;
    }
    const result = applyAtPath(ir, segments, fixer, resolvedLimits, enforceSubtreeDepth);
    if (result === null) {
      trace.push(degrade(request, `fixer "${request.fixer}" not applicable`));
      continue;
    }
    ir = result.node;
    applied += 1;
    trace.push({
      ruleId: request.ruleId,
      severity: request.severity,
      action: 'transform',
      nodePath: request.nodePath,
      message: request.message,
      before: result.before,
      after: result.after,
    });
  }

  return { ir, trace, applied };
}

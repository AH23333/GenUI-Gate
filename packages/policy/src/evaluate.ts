import type { FixRequest, TraceEntry } from '@genui/gate';
import type { IRNode } from '@genui/ir';
import {
  a11yRoleFromProps,
  builtinCheckApplies,
  LANDMARK_ROLES,
  NAME_SCAN_BUDGET,
  nodeDeclaresLangFromProps,
  parseHeadingLevel,
} from './checks';
import type { CompiledPolicy, CompiledRule, PolicyEvaluation, TreeContext } from './types';

function matchesRule(rule: CompiledRule, props: Record<string, unknown>): boolean {
  for (const prop of rule.presentProps) {
    if (!Object.hasOwn(props, prop)) return false;
  }
  for (const prop of rule.absentProps) {
    if (Object.hasOwn(props, prop)) return false;
  }
  return true;
}

interface WalkFrame {
  node: IRNode;
  path: string;
  exit: boolean;
  depth: number;
}

/**
 * 文档序显式栈遍历（slots 键序 + 子索引序），带祖先环检测。
 * 共享子树（DAG）按引用各展开一次，只拒绝真正的祖先环——绕过适配器直调
 * evaluatePolicy/computeTreeContext 的病态 IR 不会无限循环。
 */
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

/**
 * Freeze one ownKeys/descriptor view of node props into a plain data record.
 * Accessor keys are preserved as own data properties with value undefined so
 * ownDataValue never invokes getters while Object.hasOwn presence checks keep
 * their original semantics. Nested plain records (for example accessibility
 * metadata or action payloads) are snapshotted from the same traversal view so
 * a stateful nested Proxy cannot expose a different label/role/text to rule
 * checks than the one a renderer or earlier traversal step would observe.
 */
const PROPS_SNAPSHOT_MAX_DEPTH = 64;

function snapshotPropsReadOnce(raw: Record<string, unknown>): Record<string, unknown> {
  return snapshotPlainRecordReadOnce(raw, new Set<object>(), 0);
}

function snapshotPlainRecordReadOnce(
  raw: Record<string, unknown>,
  active: Set<object>,
  depth: number,
): Record<string, unknown> {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw);
  } catch {
    throw new RangeError('policy traversal: node props are not readable');
  }
  const copy: Record<string, unknown> = {};
  active.add(raw);
  try {
    for (const key of keys) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(raw, key);
      } catch {
        throw new RangeError(`policy traversal: node props.${String(key)} is not readable`);
      }
      if (descriptor === undefined) {
        throw new RangeError(
          `policy traversal: node props.${String(key)} must be an own data property`,
        );
      }
      let value: unknown = 'value' in descriptor ? descriptor.value : undefined;
      if (
        'value' in descriptor &&
        depth < PROPS_SNAPSHOT_MAX_DEPTH &&
        isPlainRecord(value) &&
        !active.has(value)
      ) {
        value = snapshotPlainRecordReadOnce(value, active, depth + 1);
      }
      Object.defineProperty(copy, key, {
        value,
        writable: true,
        enumerable: descriptor.enumerable,
        configurable: true,
      });
    }
  } finally {
    active.delete(raw);
  }
  return copy;
}

interface SlotSnapshotEntry {
  readonly slotName: string;
  readonly children: readonly unknown[];
}

function snapshotSlotsReadOnce(
  slots: Record<string, unknown>,
  path: string,
): { view: Record<string, unknown[]>; entries: readonly SlotSnapshotEntry[] } {
  let slotNames: (string | symbol)[];
  try {
    slotNames = Reflect.ownKeys(slots);
  } catch {
    throw new RangeError(`policy traversal: slots at ${path} are not readable`);
  }
  const entries: SlotSnapshotEntry[] = [];
  const childrenBySlot = new Map<string, unknown[]>();
  for (let i = slotNames.length - 1; i >= 0; i--) {
    const slotName = slotNames[i]!;
    if (typeof slotName !== 'string') {
      throw new RangeError(`policy traversal: slots at ${path} must not carry symbol keys`);
    }
    const slotRead = readOwnDataField(slots, slotName);
    if (slotRead.kind !== 'data') {
      throw new RangeError(`policy traversal: slot "${slotName}" at ${path} is not an own data property`);
    }
    let isArray: boolean;
    try {
      isArray = Array.isArray(slotRead.value);
    } catch {
      throw new RangeError(`policy traversal: slot "${slotName}" at ${path} is not readable`);
    }
    if (!isArray) {
      throw new RangeError(`policy traversal: slot "${slotName}" at ${path} is not an array`);
    }
    const children = slotRead.value;
    const lengthRead = readOwnDataField(children, 'length');
    if (
      lengthRead.kind !== 'data' ||
      typeof lengthRead.value !== 'number' ||
      !Number.isSafeInteger(lengthRead.value) ||
      lengthRead.value < 0
    ) {
      throw new RangeError(`policy traversal: slot "${slotName}" length at ${path} is not readable`);
    }
    const childrenScan = scanArrayIndexes(children as object, lengthRead.value);
    if (childrenScan === null || childrenScan.hasExtra) {
      throw new RangeError(`policy traversal: slot "${slotName}" at ${path} carries extra properties`);
    }
    if (!childrenScan.isDense) {
      throw new RangeError(`policy traversal: slot "${slotName}" at ${path} must not be sparse`);
    }
    const childrenSnapshot: unknown[] = new Array(lengthRead.value);
    for (let j = lengthRead.value - 1; j >= 0; j--) {
      const childRead = readOwnDataField(children, String(j));
      if (childRead.kind !== 'data') {
        throw new RangeError(
          `policy traversal: slot "${slotName}[${j}]" at ${path} is not an own data property`,
        );
      }
      childrenSnapshot[j] = childRead.value;
    }
    childrenBySlot.set(slotName, childrenSnapshot);
    entries.push({ slotName, children: childrenSnapshot });
  }
  const view: Record<string, unknown[]> = {};
  for (const slotName of slotNames as string[]) {
    Object.defineProperty(view, slotName, {
      value: childrenBySlot.get(slotName)!,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return { view, entries };
}

/** Encode path delimiters inside slot names so every tree node maps to a unique path. */
function encodeSlotName(slotName: string): string {
  return slotName
    .replace(/%/g, '%25')
    .replace(/\//g, '%2F')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}

function walkTree(
  root: IRNode,
  visit: (
    node: IRNode,
    path: string,
    type: string,
    props: Record<string, unknown>,
    depth: number,
  ) => void,
): void {
  const onPath = new Set<IRNode>();
  const stack: WalkFrame[] = [{ node: root, path: '<root>', exit: false, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.exit) {
      onPath.delete(frame.node);
      continue;
    }
    const rawNode: unknown = frame.node;
    if (rawNode === null || typeof rawNode !== 'object') {
      throw new RangeError(`policy traversal: node at ${frame.path} is not an object`);
    }
    const typeRead = readOwnDataField(rawNode, 'type');
    if (typeRead.kind !== 'data' || typeof typeRead.value !== 'string') {
      throw new RangeError(`policy traversal: node type at ${frame.path} is not an own data string`);
    }
    const propsRead = readOwnDataField(rawNode, 'props');
    if (propsRead.kind !== 'data' || !isPlainRecord(propsRead.value)) {
      throw new RangeError(`policy traversal: node props at ${frame.path} are not readable own data`);
    }
    const slotsRead = readOwnDataField(rawNode, 'slots');
    if (slotsRead.kind !== 'data' || !isPlainRecord(slotsRead.value)) {
      throw new RangeError(`policy traversal: node slots at ${frame.path} are not readable own data`);
    }
    if (onPath.has(frame.node)) {
      throw new RangeError(`policy traversal: cycle detected at ${frame.path}`);
    }
    onPath.add(frame.node);
    // Bind the validated descriptor view into a plain node snapshot so rule
    // checks cannot re-read a stateful Proxy node and see a different props/
    // type/slots view than traversal matched and context collection observed.
    const idRead = readOwnDataField(rawNode, 'id');
    const propsSnapshot = snapshotPropsReadOnce(propsRead.value as Record<string, unknown>);
    const slotsSnapshot = snapshotSlotsReadOnce(slotsRead.value as Record<string, unknown>, frame.path);
    const view: Record<string, unknown> = {};
    Object.defineProperties(view, {
      id: {
        value: idRead.kind === 'data' ? idRead.value : undefined,
        writable: true,
        enumerable: true,
        configurable: true,
      },
      type: {
        value: typeRead.value,
        writable: true,
        enumerable: true,
        configurable: true,
      },
      props: {
        value: propsSnapshot,
        writable: true,
        enumerable: true,
        configurable: true,
      },
      slots: {
        value: slotsSnapshot.view,
        writable: true,
        enumerable: true,
        configurable: true,
      },
    });
    visit(view as unknown as IRNode, frame.path, typeRead.value as string, propsSnapshot, frame.depth);
    stack.push({ node: frame.node, path: frame.path, exit: true, depth: frame.depth });
    for (const entry of slotsSnapshot.entries) {
      const children = entry.children;
      for (let j = children.length - 1; j >= 0; j--) {
        stack.push({
          node: children[j] as IRNode,
          path: `${frame.path}/slots.${encodeSlotName(entry.slotName)}[${j}]`,
          exit: false,
          depth: frame.depth + 1,
        });
      }
    }
  }
}

/**
 * 组合级检查的树级上下文预计算（1.5）：
 * 单遍文档序遍历（显式栈、slots 键序 + 子索引序，与主遍历同序），
 * 收集 landmark/main 计数、文档语言声明与标题跳级序列。纯读，不改 IR。
 */
interface PolicyNode {
  node: IRNode;
  path: string;
  type: string;
  props: Record<string, unknown>;
  depth: number;
  hasText: boolean;
}

function collectPolicyContext(root: IRNode): { ctx: TreeContext; nodes: PolicyNode[] } {
  const headingPrev = new Map<string, number | null>();
  const nodes: PolicyNode[] = [];
  let landmarks = 0;
  let mains = 0;
  let hasLang = false;
  let lastHeadingLevel: number | null = null;

  walkTree(root, (node, path, type, props, depth) => {
    const textRead = readOwnDataField(props, 'text');
    const text = textRead.kind === 'data' ? textRead.value : undefined;
    const hasText = typeof text === 'string' && text.trim() !== '';
    nodes.push({ node, path, type, props, depth, hasText });
    const role = a11yRoleFromProps(props);
    if (role !== null && LANDMARK_ROLES.has(role)) landmarks += 1;
    if (role === 'main') mains += 1;
    if (!hasLang && nodeDeclaresLangFromProps(props)) hasLang = true;
    if (typeof text === 'string') {
      const level = parseHeadingLevel(text);
      if (level !== null) {
        headingPrev.set(path, lastHeadingLevel);
        lastHeadingLevel = level;
      }
    }
  });

  // Build once-per-tree indices from the preorder snapshot so checks such as
  // interactive-name never re-read raw slots/children after the walk.
  const parents = new Array<number>(nodes.length).fill(-1);
  const depthStack: number[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const depth = nodes[i]!.depth;
    while (depthStack.length > 0 && nodes[depthStack[depthStack.length - 1]!]!.depth >= depth) {
      depthStack.pop();
    }
    if (depthStack.length > 0) parents[i] = depthStack[depthStack.length - 1]!;
    depthStack.push(i);
  }
  const subtreeText = nodes.map((entry) => entry.hasText);
  const subtreeSize = nodes.map(() => 1);
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const parent = parents[i]!;
    if (parent < 0) continue;
    if (subtreeText[i]) subtreeText[parent] = true;
    subtreeSize[parent] = Math.min(NAME_SCAN_BUDGET + 1, subtreeSize[parent]! + subtreeSize[i]!);
  }
  const subtreeHasText = new Map<string, boolean>();
  for (let i = 0; i < nodes.length; i += 1) {
    // Preserve slotSubtreeHasText's fail-open budget semantics: an unscanned
    // oversized subtree counts as named rather than producing a new violation.
    subtreeHasText.set(nodes[i]!.path, subtreeText[i] === true || subtreeSize[i]! > NAME_SCAN_BUDGET);
  }
  const ctx: TreeContext = { landmarks, headingPrev, hasLang, mains };
  Object.defineProperty(ctx, 'subtreeHasText', {
    value: subtreeHasText,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return { ctx, nodes };
}

export function computeTreeContext(root: IRNode): TreeContext {
  return collectPolicyContext(root).ctx;
}

function mergeCandidates(componentBucket: number[] | undefined, globalBucket: number[] | undefined): number[] {
  const candidates: number[] = [];
  let i = 0;
  let j = 0;
  while (i < (componentBucket?.length ?? 0) && j < (globalBucket?.length ?? 0)) {
    const a = componentBucket![i]!;
    const b = globalBucket![j]!;
    if (a < b) {
      candidates.push(a);
      i++;
    } else if (a > b) {
      candidates.push(b);
      j++;
    } else {
      candidates.push(a);
      i++;
      j++;
    }
  }
  while (i < (componentBucket?.length ?? 0)) {
    candidates.push(componentBucket![i]!);
    i++;
  }
  while (j < (globalBucket?.length ?? 0)) {
    candidates.push(globalBucket![j]!);
    j++;
  }
  return candidates;
}

/**
 * 求值编译后的策略（v2 §7.2/§7.3）：
 * - 显式栈遍历（与 gate 全仓树遍历纪律一致），确定性输出顺序；
 * - off 规则跳过；enforce 规则发 trace 条目（transform 规则另发 fix 请求）；
 * - shadow 规则只发 action='pass' + shadowAction=<本应触发的 action> 的记录条目，
 *   不参与聚合、不产生 fix 请求（v2 §7.3）。
 */
export function evaluatePolicy(compiled: CompiledPolicy, root: IRNode): PolicyEvaluation {
  const entries: TraceEntry[] = [];
  const fixRequests: FixRequest[] = [];
  // Context checks need whole-tree counts and heading order. Collect those
  // alongside the validated preorder snapshot so policy evaluation does not
  // walk and descriptor-check the complete IR a second time.
  const { ctx, nodes } = collectPolicyContext(root);
  const candidateCache = new Map<
    string,
    {
      componentBucket: number[] | undefined;
      globalBucket: number[] | undefined;
      candidates: number[];
    }
  >();

  for (const { node, path, type, props } of nodes) {
    const componentBucket = compiled.buckets.get(type);
    const globalBucket = compiled.buckets.get(null);
    let cached = candidateCache.get(type);
    if (cached === undefined || cached.componentBucket !== componentBucket || cached.globalBucket !== globalBucket) {
      cached = {
        componentBucket,
        globalBucket,
        candidates: mergeCandidates(componentBucket, globalBucket),
      };
      candidateCache.set(type, cached);
    }
    const candidates = cached.candidates;
    for (const index of candidates) {
      const rule = compiled.rules[index]!;
      if (rule.mode === 'off') continue;
      if (!builtinCheckApplies(rule.check, path, type)) continue;
      if (!matchesRule(rule, props)) continue;
      if (!rule.checkFn(node, path, ctx)) continue;

      if (rule.mode === 'shadow') {
        entries.push({
          ruleId: rule.id,
          severity: rule.severity,
          action: 'pass',
          shadowAction: rule.action,
          nodePath: path,
          message: `[shadow] ${rule.message}`,
        });
        continue;
      }

      entries.push({
        ruleId: rule.id,
        severity: rule.severity,
        action: rule.action,
        nodePath: path,
        message: rule.message,
      });
      if (rule.action === 'transform' && rule.fixer !== null) {
        fixRequests.push({
          ruleId: rule.id,
          severity: rule.severity,
          nodePath: path,
          fixer: rule.fixer,
          message: rule.message,
        });
      }
    }
  }

  return { entries, fixRequests };
}

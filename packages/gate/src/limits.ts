import type { IRNode, JsonValue } from '@genui/ir';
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

const encoder = new TextEncoder();

function propByteSize(value: JsonValue): number {
  let total = 0;
  let budget = PROP_SCAN_BUDGET;
  const stack: JsonValue[] = [value];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (budget-- <= 0) return Number.POSITIVE_INFINITY;
    if (typeof current === 'string') {
      total += encoder.encode(current).length;
      continue;
    }
    if (current === null || typeof current !== 'object') continue;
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
    let keys: string[];
    try {
      keys = Object.keys(current);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
    for (let i = keys.length - 1; i >= 0; i--) {
      let descriptor: PropertyDescriptor | undefined;
      try {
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

export function checkLimits(root: IRNode, limits: Limits): TraceEntry[] {
  const violations: TraceEntry[] = [];
  let nodeCount = 0;
  let aborted = false;
  // Ancestor path only: a shared node in two sibling slots is a DAG, not a
  // cycle, while any back-edge on the current path must be pruned or a cyclic
  // IR with a large maxNodes would spin forever (gate() rejects cycles first,
  // but checkLimits is exported and must not hang on its own).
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

    if (nodeCount > limits.maxNodes) {
      violations.push({
        ruleId: 'limits.node-count',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `node count ${nodeCount} exceeds limit ${limits.maxNodes}`,
      });
      aborted = true;
      continue;
    }

    onPath.add(node);
    stack.push({ kind: 'exit', node, path, depth });

    if (depth > limits.maxDepth) {
      violations.push({
        ruleId: 'limits.tree-depth',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `depth ${depth} exceeds limit ${limits.maxDepth}`,
      });
    }

    for (const [key, value] of Object.entries(node.props)) {
      const size = propByteSize(value);
      if (size > limits.maxPropBytes) {
        violations.push({
          ruleId: 'limits.prop-size',
          severity: 'critical',
          action: 'block',
          nodePath: `${path}.props.${key}`,
          message: `prop "${key}" is ${size === Number.POSITIVE_INFINITY ? 'over scan budget' : `${size} bytes`}, exceeds limit ${limits.maxPropBytes}`,
        });
      }
    }

    const slotNames = Object.keys(node.slots);
    let childCount = 0;
    for (const slotName of slotNames) {
      childCount += node.slots[slotName]?.length ?? 0;
    }
    if (childCount > limits.maxChildrenPerNode) {
      violations.push({
        ruleId: 'limits.children-count',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `node has ${childCount} children, exceeds limit ${limits.maxChildrenPerNode}`,
      });
    }

    for (let i = slotNames.length - 1; i >= 0; i--) {
      const slotName = slotNames[i]!;
      const children = node.slots[slotName]!;
      for (let j = children.length - 1; j >= 0; j--) {
        stack.push({
          kind: 'enter',
          node: children[j]!,
          path: `${path}/slots.${slotName}[${j}]`,
          depth: depth + 1,
        });
      }
    }
  }

  return violations;
}

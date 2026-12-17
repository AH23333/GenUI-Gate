import type { IRNode, JsonValue } from '@genui/ir';
import type { TraceEntry } from './types';

export interface Budgets {
  maxTextLength: number;
  maxListLength: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  maxTextLength: 10_000,
  maxListLength: 100,
};

const PROP_SCAN_BUDGET = 100_000;

function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

interface PropFinding {
  key: string;
  path: string;
  kind: 'text' | 'list';
  size: number;
}

function scanProps(
  value: JsonValue,
  key: string,
  path: string,
  budget: { left: number; exhausted: boolean },
  findings: PropFinding[],
): void {
  const stack: { value: JsonValue; key: string; path: string }[] = [{ value, key, path }];
  while (stack.length > 0) {
    if (budget.left <= 0) {
      // 预算耗尽时栈里仍有待扫描值：fail-closed，调用方必须记录超预算违规。
      budget.exhausted = true;
      return;
    }
    budget.left -= 1;
    const current = stack.pop()!;
    const item = current.value;
    if (typeof item === 'string') {
      findings.push({ key: current.key, path: current.path, kind: 'text', size: codePointLength(item) });
      continue;
    }
    if (item === null || typeof item !== 'object') continue;
    if (Array.isArray(item)) {
      findings.push({ key: current.key, path: current.path, kind: 'list', size: item.length });
      for (let i = item.length - 1; i >= 0; i--) {
        stack.push({ value: item[i]!, key: current.key, path: `${current.path}[${i}]` });
      }
      continue;
    }
    const keys = Object.keys(item);
    for (let k = keys.length - 1; k >= 0; k--) {
      const subKey = keys[k]!;
      stack.push({ value: item[subKey] as JsonValue, key: current.key, path: `${current.path}.${subKey}` });
    }
  }
}

interface Frame {
  kind: 'enter' | 'exit';
  node: IRNode;
  path: string;
}

export function checkBudget(root: IRNode, budgets: Budgets): TraceEntry[] {
  const violations: TraceEntry[] = [];
  const onPath = new Set<IRNode>();
  const stack: Frame[] = [{ kind: 'enter', node: root, path: '<root>' }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, path } = frame;
    if (frame.kind === 'exit') {
      onPath.delete(node);
      continue;
    }
    if (onPath.has(node)) {
      // 环状 slots 会让遍历永不结束：遇到祖先引用时 fail-closed 标 block 并剪枝。
      violations.push({
        ruleId: 'budget.tree-cycle',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `slot cycle detected at ${path}; recursive IR is not allowed`,
      });
      continue;
    }
    onPath.add(node);
    stack.push({ kind: 'exit', node, path });

    for (const [key, value] of Object.entries(node.props)) {
      const budget = { left: PROP_SCAN_BUDGET, exhausted: false };
      const findings: PropFinding[] = [];
      scanProps(value, key, key, budget, findings);
      if (budget.exhausted) {
        violations.push({
          ruleId: 'budget.scan-budget',
          severity: 'critical',
          action: 'block',
          nodePath: `${path}.props.${key}`,
          message: `prop "${key}" exceeds the ${PROP_SCAN_BUDGET}-value scan budget; remaining values cannot be proven within budget`,
        });
      }
      for (const finding of findings) {
        if (finding.kind === 'text' && finding.size > budgets.maxTextLength) {
          violations.push({
            ruleId: 'budget.text-length',
            severity: 'error',
            action: 'block',
            nodePath: `${path}.props.${finding.path}`,
            message: `text prop "${key}" has ${finding.size} code points, exceeds budget ${budgets.maxTextLength}`,
          });
        } else if (finding.kind === 'list' && finding.size > budgets.maxListLength) {
          violations.push({
            ruleId: 'budget.list-length',
            severity: 'error',
            action: 'block',
            nodePath: `${path}.props.${finding.path}`,
            message: `list prop "${key}" has ${finding.size} items, exceeds budget ${budgets.maxListLength}`,
          });
        }
      }
    }

    for (const slotName of Object.keys(node.slots)) {
      const children = node.slots[slotName]!;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          kind: 'enter',
          node: children[i]!,
          path: `${path}/slots.${slotName}[${i}]`,
        });
      }
    }
  }

  return violations;
}

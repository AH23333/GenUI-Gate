import type { IRNode, JsonValue } from '@genui/ir';
import { slotNodePath } from './slot-path';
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
  // Scalar props are the common case. Handle them without allocating a scan
  // stack and frame object; structured values keep the bounded descriptor scan.
  if (typeof value === 'string') {
    if (budget.left <= 0) {
      budget.exhausted = true;
      return;
    }
    budget.left -= 1;
    findings.push({ key, path, kind: 'text', size: codePointLength(value) });
    return;
  }
  if (value === null || typeof value !== 'object') {
    if (budget.left <= 0) budget.exhausted = true;
    else budget.left -= 1;
    return;
  }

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
    if (item === null || typeof item === 'boolean') continue;
  if (typeof item === 'number') {
    if (!Number.isFinite(item)) {
      budget.exhausted = true;
      return;
    }
    continue;
  }
  if (typeof item !== 'object') {
    budget.exhausted = true;
    return;
  }
    let isArray: boolean;
    try {
      isArray = Array.isArray(item);
    } catch {
      budget.exhausted = true;
      return;
    }
    if (isArray) {
      let lengthDescriptor: PropertyDescriptor | undefined;
      try {
        lengthDescriptor = Object.getOwnPropertyDescriptor(item, 'length');
      } catch {
        budget.exhausted = true;
        return;
      }
      const length =
        lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        budget.exhausted = true;
        return;
      }
      const itemScan = scanArrayIndexes(item as object, length);
      if (itemScan === null || itemScan.hasExtra || !itemScan.isDense) {
        budget.exhausted = true;
        return;
      }
      findings.push({ key: current.key, path: current.path, kind: 'list', size: length });
      // Length alone already exceeds the remaining scan entries (or the fixed
      // budget): fail closed without pushing per-index frames for a sparse array.
      if (length > budget.left) {
        budget.exhausted = true;
        return;
      }
      for (let i = length - 1; i >= 0; i--) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        } catch {
          budget.exhausted = true;
          return;
        }
        if (descriptor === undefined || !('value' in descriptor)) {
          budget.exhausted = true;
          return;
        }
        stack.push({ value: descriptor.value as JsonValue, key: current.key, path: `${current.path}[${i}]` });
      }
      continue;
    }
    // Nested prop containers must remain JSON plain records. Treating Date,
    // Map, or a custom-prototype instance as an empty object would skip its
    // unsupported value and silently bypass the budget scan.
    if (!isPlainRecord(item)) {
      budget.exhausted = true;
      return;
    }
    let keys: string[];
    try {
      const ownKeys = Reflect.ownKeys(item);
      for (const key of ownKeys) {
        if (typeof key !== 'string') {
          budget.exhausted = true;
          return;
        }
      }
      keys = ownKeys as string[];
    } catch {
      budget.exhausted = true;
      return;
    }
    if (keys.length > budget.left) {
      budget.exhausted = true;
      return;
    }
    for (let k = keys.length - 1; k >= 0; k--) {
      const subKey = keys[k]!;
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(item, subKey);
      } catch {
        budget.exhausted = true;
        return;
      }
      if (descriptor === undefined || !('value' in descriptor)) {
        budget.exhausted = true;
        return;
      }
      stack.push({ value: descriptor.value as JsonValue, key: current.key, path: `${current.path}.${subKey}` });
    }
  }
}

interface Frame {
  kind: 'enter' | 'exit';
  node: IRNode;
  path: string;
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

function unreadableNode(path: string, detail: string): TraceEntry {
  return {
    ruleId: 'limits.unreadable-node',
    severity: 'critical',
    action: 'block',
    nodePath: path,
    message: `node at ${path} is unreadable (${detail})`,
  };
}

const BUDGET_KEYS: readonly (keyof Budgets)[] = ['maxTextLength', 'maxListLength'];

function snapshotBudgets(budgets: Budgets): Budgets {
  if (budgets === null || typeof budgets !== 'object') {
    throw new RangeError('budgets must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(budgets);
  } catch {
    throw new RangeError('budgets must be an object');
  }
  if (isArray) throw new RangeError('budgets must be an object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(budgets);
  } catch {
    throw new RangeError('budgets must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('budgets must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(budgets);
  } catch {
    throw new RangeError('budgets must be a readable object');
  }
  for (const key of keys) {
    // A misspelled key (maxTextLenght) must not merge as a silent no-op:
    // the host would believe the budget tightened while the default stayed in force.
    if (typeof key !== 'string' || !(BUDGET_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(`budgets has unknown key "${String(key)}" (known: ${BUDGET_KEYS.join(', ')})`);
    }
  }
  const copy: Partial<Record<keyof Budgets, number>> = {};
  for (const key of BUDGET_KEYS) {
    const read = readOwnField(budgets, key);
    if (!read.ok || !read.present) {
      throw new RangeError(`budgets.${key} must be an own data property`);
    }
    const value = read.value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`budgets.${key} must be a finite non-negative number (safe integer)`);
    }
    copy[key] = value;
  }
  return copy as Budgets;
}

type BudgetPropVisitor = (path: string, key: string | symbol, value: unknown, readable: boolean) => void;

function appendPropBudgetViolations(
  path: string,
  key: string | symbol,
  value: unknown,
  readable: boolean,
  resolved: Budgets,
  violations: TraceEntry[],
): void {
  const label = String(key);
  if (typeof key !== 'string' || !readable) {
    violations.push({
      ruleId: 'budget.scan-budget',
      severity: 'critical',
      action: 'block',
      nodePath: `${path}.props.${label}`,
      message: `prop "${label}" is unreadable and cannot be proven within budget`,
    });
    return;
  }

  if (typeof value === 'string') {
    const size = codePointLength(value);
    if (size > resolved.maxTextLength) {
      violations.push({
        ruleId: 'budget.text-length',
        severity: 'error',
        action: 'block',
        nodePath: `${path}.props.${key}`,
        message: `text prop "${key}" has ${size} code points, exceeds budget ${resolved.maxTextLength}`,
      });
    }
    return;
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      violations.push({
        ruleId: 'budget.scan-budget',
        severity: 'critical',
        action: 'block',
        nodePath: `${path}.props.${key}`,
        message: `prop "${key}" contains a non-JSON number and cannot be proven within budget`,
      });
    }
    return;
  }
  if (typeof value !== 'object') {
    violations.push({
      ruleId: 'budget.scan-budget',
      severity: 'critical',
      action: 'block',
      nodePath: `${path}.props.${key}`,
      message: `prop "${key}" contains a non-JSON value and cannot be proven within budget`,
    });
    return;
  }

  const budget = { left: PROP_SCAN_BUDGET, exhausted: false };
  const findings: PropFinding[] = [];
  scanProps(value as JsonValue, key, key, budget, findings);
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
    if (finding.kind === 'text' && finding.size > resolved.maxTextLength) {
      violations.push({
        ruleId: 'budget.text-length',
        severity: 'error',
        action: 'block',
        nodePath: `${path}.props.${finding.path}`,
        message: `text prop "${key}" has ${finding.size} code points, exceeds budget ${resolved.maxTextLength}`,
      });
    } else if (finding.kind === 'list' && finding.size > resolved.maxListLength) {
      violations.push({
        ruleId: 'budget.list-length',
        severity: 'error',
        action: 'block',
        nodePath: `${path}.props.${finding.path}`,
        message: `list prop "${key}" has ${finding.size} items, exceeds budget ${resolved.maxListLength}`,
      });
    }
  }
}

/** Internal gate hook: validate budgets once, then scan each prop during the
 * gate's existing bounded tree walk instead of traversing every slot twice. */
export function createBudgetPropVisitor(budgets: Budgets, violations: TraceEntry[]): BudgetPropVisitor {
  const resolved = snapshotBudgets(budgets);
  return (path, key, value, readable) =>
    appendPropBudgetViolations(path, key, value, readable, resolved, violations);
}

export function checkBudget(root: IRNode, budgets: Budgets): TraceEntry[] {
  // Snapshot and validate before traversal: NaN/Infinity silently disable every
  // comparison (`size > NaN` is false), and direct property reads could run getters.
  const resolved = snapshotBudgets(budgets);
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
    if (node === null || typeof node !== 'object') {
      violations.push(unreadableNode(path, 'node must be an object'));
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

    const propsRead = readOwnField(node, 'props');
    if (!propsRead.ok || !propsRead.present || !isPlainRecord(propsRead.value)) {
      violations.push(unreadableNode(path, 'unreadable props descriptor'));
      continue;
    }
    const props = propsRead.value;
    let propKeys: (string | symbol)[];
    try {
      propKeys = Reflect.ownKeys(props);
    } catch {
      violations.push(unreadableNode(path, 'unreadable prop keys'));
      continue;
    }
    for (const key of propKeys) {
      if (typeof key !== 'string') {
        appendPropBudgetViolations(path, key, undefined, false, resolved, violations);
        continue;
      }
      const propRead = readOwnField(props, key);
      appendPropBudgetViolations(
        path,
        key,
        propRead.value,
        propRead.ok && propRead.present,
        resolved,
        violations,
      );
    }

    const slotsRead = readOwnField(node, 'slots');
    if (!slotsRead.ok || !slotsRead.present || !isPlainRecord(slotsRead.value)) {
      violations.push(unreadableNode(path, 'unreadable slots descriptor'));
      continue;
    }
    const slots = slotsRead.value;
    let slotNames: (string | symbol)[];
    try {
      slotNames = Reflect.ownKeys(slots);
    } catch {
      violations.push(unreadableNode(path, 'unreadable slot names'));
      continue;
    }
    // Push in reverse key order so the stack visits children in document order,
    // matching checkLimits, schema, and policy traversals.
    for (let slotIndex = slotNames.length - 1; slotIndex >= 0; slotIndex -= 1) {
      const slotName = slotNames[slotIndex]!;
      if (typeof slotName !== 'string') {
        violations.push(
          unreadableNode(
            slotNodePath(path, String(slotName)),
            'slot name must be a string (symbol keys are not allowed)',
          ),
        );
        continue;
      }
      const slotBase = slotNodePath(path, slotName);
      const slotRead = readOwnField(slots, slotName);
      if (!slotRead.ok || !slotRead.present) {
        violations.push(unreadableNode(slotBase, 'unreadable slot descriptor'));
        continue;
      }
      const children = slotRead.value;
      let isArray = false;
      try {
        isArray = Array.isArray(children);
      } catch {
        isArray = false;
      }
      if (!isArray) {
        violations.push(unreadableNode(slotBase, 'slot value must be an array'));
        continue;
      }
      const lengthRead = readOwnField(children as object, 'length');
      if (
        !lengthRead.ok ||
        !lengthRead.present ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        violations.push(unreadableNode(slotBase, 'invalid slot length descriptor'));
        continue;
      }
      const childrenScan = scanArrayIndexes(children as object, lengthRead.value);
      if (childrenScan === null || childrenScan.hasExtra) {
        violations.push(unreadableNode(slotBase, 'slot children carry extra properties'));
        continue;
      }
      if (!childrenScan.isDense) {
        violations.push(unreadableNode(slotBase, 'slot children must not be sparse'));
        continue;
      }
      for (let i = lengthRead.value - 1; i >= 0; i--) {
        const childPath = slotNodePath(path, slotName, i);
        const childRead = readOwnField(children as object, String(i));
        if (!childRead.ok || !childRead.present) {
          violations.push(unreadableNode(childPath, 'unreadable child descriptor'));
          break;
        }
        stack.push({ kind: 'enter', node: childRead.value as IRNode, path: childPath });
      }
    }
  }

  return violations;
}

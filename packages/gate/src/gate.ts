import type { IRNode } from '@genui/ir';
import { DEFAULT_BUDGETS, checkBudget, type Budgets } from './budget';
import { applyFixes, type Fixer, type FixRequest } from './fix';
import { DEFAULT_LIMITS, checkLimits, type Limits } from './limits';
import { checkSchema, validateCatalog, type Catalog } from './schema';
import type { GateResult, Severity, TraceEntry, VerdictAction } from './types';
import { checkWhitelist } from './whitelist';

const ACTION_RANK: Record<VerdictAction, number> = {
  pass: 0,
  transform: 1,
  requireApproval: 2,
  block: 3,
};

export function aggregate(trace: TraceEntry[]): VerdictAction {
  let isArray: boolean;
  try {
    isArray = Array.isArray(trace);
  } catch {
    return 'block';
  }
  if (!isArray) return 'block';
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(trace, 'length');
  } catch {
    return 'block';
  }
  const length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return 'block';

  let verdict: VerdictAction = 'pass';
  for (let i = 0; i < length; i += 1) {
    let entryDescriptor: PropertyDescriptor | undefined;
    let actionDescriptor: PropertyDescriptor | undefined;
    try {
      entryDescriptor = Object.getOwnPropertyDescriptor(trace, String(i));
      if (entryDescriptor === undefined || !('value' in entryDescriptor)) return 'block';
      const entry: unknown = entryDescriptor.value;
      if (typeof entry !== 'object' || entry === null) return 'block';
      // 只读自有数据描述符：访问器/revoked Proxy 不能执行 getter，也不能 fail-open。
      actionDescriptor = Object.getOwnPropertyDescriptor(entry, 'action');
    } catch {
      return 'block';
    }
    if (actionDescriptor === undefined || !('value' in actionDescriptor)) return 'block';
    const action: unknown = actionDescriptor.value;
    // Unknown actions must not disappear via prototype lookup / NaN comparison.
    if (typeof action !== 'string' || !Object.hasOwn(ACTION_RANK, action)) return 'block';
    if (ACTION_RANK[action as VerdictAction] > ACTION_RANK[verdict]) {
      verdict = action as VerdictAction;
    }
  }
  return verdict;
}

const LEGAL_COMBOS: Record<Severity, ReadonlySet<VerdictAction>> = {
  info: new Set<VerdictAction>(['pass']),
  warn: new Set<VerdictAction>(['pass', 'transform', 'requireApproval']),
  error: new Set<VerdictAction>(['transform', 'requireApproval', 'block']),
  critical: new Set<VerdictAction>(['block']),
};

export function isValidVerdictCombo(severity: Severity, action: VerdictAction): boolean {
  if (typeof severity !== 'string' || !Object.hasOwn(LEGAL_COMBOS, severity)) return false;
  return LEGAL_COMBOS[severity].has(action);
}

export function projectVerdict(action: VerdictAction): VerdictAction {
  return action === 'transform' ? 'pass' : action;
}

/**
 * policy 阶段求值结果（v2 §6.1 级 4）：enforce/shadow 条目 + transform 请求。
 * 由 `@genui/policy` 的 `evaluatePolicy(compiled, ir)` 满足（gate 不依赖 policy 包，
 * 以回调注入保持零依赖，KAN-005）。
 */
export interface PolicyEvaluation {
  entries: TraceEntry[];
  fixRequests: FixRequest[];
}

export type PolicyEvaluator = (ir: IRNode) => PolicyEvaluation;

export interface GateOptions {
  limits?: Partial<Limits>;
  catalog?: Catalog;
  budget?: Partial<Budgets>;
  /** policy 阶段求值器（v2 §6.1 级 4），典型形态 `(ir) => evaluatePolicy(compiled, ir)` */
  policy?: PolicyEvaluator;
  /** 具名修复器表（v2 §6.4/§6.7 fix 阶段）；transform 请求引用的名字缺失时 fail-closed 降级 block */
  fixers?: Readonly<Record<string, Fixer>>;
}

/**
 * 合并默认值与宿主覆写：显式 `undefined` 的键视作未指定并回落默认值。
 * 直接对象展开会让 `{ maxDepth: undefined }` 覆盖默认上限，使比较恒为 false（fail-open）。
 */
function mergeDefined<T extends object>(defaults: T, overrides: Partial<T> | undefined): T {
  const merged: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  if (overrides !== undefined) {
    for (const key of Object.keys(overrides)) {
      const value = (overrides as Record<string, unknown>)[key];
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged as T;
}

const LIMIT_KEYS: readonly (keyof Limits)[] = ['maxDepth', 'maxNodes', 'maxChildrenPerNode', 'maxPropBytes'];
const BUDGET_KEYS: readonly (keyof Budgets)[] = ['maxTextLength', 'maxListLength'];

function assertFiniteNonNegative(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`gate: ${name} must be a finite non-negative number`);
  }
}

function assertLimitsAndBudgets(limits: Limits, budgets: Budgets): void {
  // 非有限值（NaN/Infinity）会让 `size > limit` 恒为 false，静默关闭限制检查（fail-open）。
  for (const key of LIMIT_KEYS) assertFiniteNonNegative(`limits.${key}`, limits[key]);
  for (const key of BUDGET_KEYS) assertFiniteNonNegative(`budget.${key}`, budgets[key]);
}

interface CycleFrame {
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

interface SlotCycleResult {
  cyclePath: string | null;
  unreadable: { path: string; message: string } | null;
}

function findSlotCycle(root: IRNode): SlotCycleResult {
  const onPath = new Set<IRNode>();
  const stack: CycleFrame[] = [{ kind: 'enter', node: root, path: '<root>' }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      onPath.delete(frame.node);
      continue;
    }
    const { node, path } = frame;
    if (node === null || typeof node !== 'object') {
      return {
        cyclePath: null,
        unreadable: { path, message: `node at ${path} is unreadable (node must be an object)` },
      };
    }
    if (onPath.has(node)) return { cyclePath: path, unreadable: null };
    const slotsRead = readOwnField(node, 'slots');
    if (
      !slotsRead.ok ||
      !slotsRead.present ||
      typeof slotsRead.value !== 'object' ||
      slotsRead.value === null
    ) {
      return {
        cyclePath: null,
        unreadable: { path, message: `node at ${path} is unreadable (unreadable slots descriptor)` },
      };
    }
    onPath.add(node);
    stack.push({ kind: 'exit', node, path });
    const slots = slotsRead.value;
    let slotNames: string[];
    try {
      slotNames = Object.keys(slots);
    } catch {
      return {
        cyclePath: null,
        unreadable: { path, message: `node at ${path} is unreadable (unreadable slot names)` },
      };
    }
    for (let i = slotNames.length - 1; i >= 0; i--) {
      const slotName = slotNames[i]!;
      const slotRead = readOwnField(slots, slotName);
      if (!slotRead.ok || !slotRead.present) {
        return {
          cyclePath: null,
          unreadable: {
            path: `${path}/slots.${slotName}`,
            message: `node at ${path}/slots.${slotName} is unreadable (unreadable slot descriptor)`,
          },
        };
      }
      const children = slotRead.value;
      let isArray = false;
      try {
        isArray = Array.isArray(children);
      } catch {
        isArray = false;
      }
      if (!isArray) {
        return {
          cyclePath: null,
          unreadable: {
            path: `${path}/slots.${slotName}`,
            message: `node at ${path}/slots.${slotName} is unreadable (slot value must be an array)`,
          },
        };
      }
      const lengthRead = readOwnField(children as object, 'length');
      if (
        !lengthRead.ok ||
        !lengthRead.present ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        return {
          cyclePath: null,
          unreadable: {
            path: `${path}/slots.${slotName}`,
            message: `node at ${path}/slots.${slotName} is unreadable (invalid slot length descriptor)`,
          },
        };
      }
      for (let j = lengthRead.value - 1; j >= 0; j--) {
        const childPath = `${path}/slots.${slotName}[${j}]`;
        const childRead = readOwnField(children as object, String(j));
        if (!childRead.ok || !childRead.present) {
          return {
            cyclePath: null,
            unreadable: {
              path: childPath,
              message: `node at ${childPath} is unreadable (unreadable child descriptor)`,
            },
          };
        }
        stack.push({ kind: 'enter', node: childRead.value as IRNode, path: childPath });
      }
    }
  }
  return { cyclePath: null, unreadable: null };
}

export function gate(ir: IRNode, options: GateOptions = {}): GateResult {
  const limits: Limits = mergeDefined(DEFAULT_LIMITS, options.limits);
  const budgets: Budgets = mergeDefined(DEFAULT_BUDGETS, options.budget);
  assertLimitsAndBudgets(limits, budgets);
  const slotCheck = findSlotCycle(ir);
  if (slotCheck.unreadable !== null) {
    return {
      ir,
      verdict: 'block',
      trace: [
        {
          ruleId: 'limits.unreadable-node',
          severity: 'critical',
          action: 'block',
          nodePath: slotCheck.unreadable.path,
          message: slotCheck.unreadable.message,
        },
      ],
    };
  }
  const cyclePath = slotCheck.cyclePath;
  if (cyclePath !== null) {
    // 环状 IR 不是树：任由后续 schema/whitelist/policy/budget 遍历会无限循环。
    return {
      ir,
      verdict: 'block',
      trace: [
        {
          ruleId: 'limits.tree-cycle',
          severity: 'critical',
          action: 'block',
          nodePath: cyclePath,
          message: `slot cycle detected at ${cyclePath}; recursive IR is not allowed`,
        },
      ],
    };
  }
  const trace: TraceEntry[] = checkLimits(ir, limits);
  if (options.catalog !== undefined) {
    validateCatalog(options.catalog);
    trace.push(...checkSchema(ir, options.catalog));
    trace.push(...checkWhitelist(ir, options.catalog));
  }
  let workingIr = ir;
  if (options.policy !== undefined) {
    const evaluate = options.policy;
    const evaluation = evaluate(ir);
    trace.push(...evaluation.entries);
    trace.push(...checkBudget(ir, budgets));
    if (evaluation.fixRequests.length > 0) {
      const fixers = options.fixers ?? {};
      const fixResult = applyFixes(workingIr, evaluation.fixRequests, fixers);
      // §6.4 完备性契约运行时复检：fix 后该规则不得再触发，仍触发则禁 transform
      // （降级 error+requireApproval，v2 §6.4「只能降级为 requireApproval/block」）。
      // 不完备修复的效果不得进入返回 IR（否则下一遍 gate 的规则判定漂移，违反 §15.0），
      // 故剔除后以剩余请求重跑 applyFixes；保留请求的完备性已由本次复检验证
      // （fixer 为节点级纯函数，剔除其他修复不影响保留节点的规则判定），不再二次复检。
      const recheck = evaluate(fixResult.ir);
      const stillFiring = new Set<string>();
      for (const entry of recheck.entries) {
        if (entry.shadowAction === undefined) {
          stillFiring.add(`${entry.ruleId}\u0000${entry.nodePath}`);
        }
      }
      const degradedKeys = new Set<string>();
      for (const entry of fixResult.trace) {
        if (entry.action === 'transform' && stillFiring.has(`${entry.ruleId}\u0000${entry.nodePath}`)) {
          degradedKeys.add(`${entry.ruleId}\u0000${entry.nodePath}`);
        }
      }
      if (degradedKeys.size === 0) {
        trace.push(...fixResult.trace);
        workingIr = fixResult.ir;
      } else {
        const keptRequests: FixRequest[] = [];
        for (const request of evaluation.fixRequests) {
          if (!degradedKeys.has(`${request.ruleId}\u0000${request.nodePath}`)) {
            keptRequests.push(request);
          }
        }
        const rerun = applyFixes(workingIr, keptRequests, fixers);
        for (const entry of fixResult.trace) {
          if (degradedKeys.has(`${entry.ruleId}\u0000${entry.nodePath}`)) {
            trace.push({
              ruleId: entry.ruleId,
              severity: 'error',
              action: 'requireApproval',
              nodePath: entry.nodePath,
              message: `${entry.message}; fixer did not resolve the rule, transform degraded to requireApproval (v2 6.4)`,
            });
          }
        }
        trace.push(...rerun.trace);
        workingIr = rerun.ir;
      }
    }
  } else {
    trace.push(...checkBudget(ir, budgets));
  }
  return { ir: workingIr, verdict: aggregate(trace), trace };
}

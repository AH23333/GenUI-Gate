import { gate } from '@genui/gate';
import type { IRNode } from '@genui/ir';
import { BASELINE_A11Y, compilePolicy, evaluatePolicy } from '../packages/policy/src/index';
import type { PolicyEvaluation } from '../packages/policy/src/index';

/**
 * A6 budget check (v2 §6.6, all values [assumption, P0 calibration point]):
 * gate() full pipeline p99 @ 500 nodes / depth 12 must be <= 5 ms.
 * Two scenarios since M1 1.5: bare gate, and gate with the baseline a11y
 * preset injected as policy evaluator (compositional checks + shadow records).
 *
 * Deterministic by construction: fixed tree shape, no randomness, no clock in
 * the measured code path. Run: `pnpm bench`. Exit codes: 0 = within budget,
 * 2 = over budget.
 */

const NODE_TARGET = 500;
const DEPTH_TARGET = 12;
const BUDGET_MS = 5;
const WARMUP = 100;
const ITERATIONS = 2000;

/** Strips all C0/C1 control characters and DEL from terminal output (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Optional `--max-p99-ms <n>` override so CI can use a platform-calibrated tolerance. */
function parseBudgetMs(argv: readonly string[]): number {
  let budget = BUDGET_MS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      // pnpm forwards the separator literally on some platforms (e.g. Linux CI).
      continue;
    }
    if (arg === '--max-p99-ms') {
      const raw = argv[i + 1];
      const parsed = raw === undefined ? Number.NaN : Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        process.stderr.write('genui-bench: --max-p99-ms must be a positive number\n');
        process.exit(1);
      }
      budget = parsed;
      i += 1;
    } else {
      process.stderr.write(`genui-bench: unknown argument "${safeText(String(arg))}"\n`);
      process.exit(1);
    }
  }
  return budget;
}

function makeNode(id: number): IRNode {
  return {
    id: `n${id}`,
    type: 'Card',
    props: {
      title: `node ${id} title text for prop scan`,
      index: id,
      pinned: id % 2 === 0,
    },
    slots: {},
  };
}

/**
 * Wide tree: level 0 is the root, the remaining nodes are spread evenly over
 * DEPTH_TARGET - 1 levels; each level-k node attaches to a level-(k-1) node
 * round-robin. Exact node count and exact max depth, fully deterministic.
 */
function buildTree(nodeTarget: number, depthTarget: number): IRNode {
  if (nodeTarget < 1 || depthTarget < 1) {
    throw new Error('nodeTarget and depthTarget must be >= 1');
  }
  const nodes: IRNode[] = [makeNode(0)];
  const parentOf: number[] = [-1];

  const innerLevels = depthTarget - 1;
  const rest = nodeTarget - 1;
  if (innerLevels > 0 && rest > 0) {
    const perLevel = Math.floor(rest / innerLevels);
    const remainder = rest % innerLevels;
    let prevStart = 0;
    let prevCount = 1;
    let levelStart = 1;
    let nextId = 1;
    for (let level = 1; level < depthTarget; level++) {
      const count = perLevel + (level <= remainder ? 1 : 0);
      for (let j = 0; j < count; j++) {
        parentOf.push(prevStart + (j % prevCount));
        nodes.push(makeNode(nextId));
        nextId += 1;
      }
      prevStart = levelStart;
      prevCount = count;
      levelStart = nextId;
    }
  }

  for (let i = 1; i < nodes.length; i++) {
    const parent = nodes[parentOf[i]!]!;
    const slot = parent.slots['children'] ?? (parent.slots['children'] = []);
    slot.push(nodes[i]!);
  }
  return nodes[0]!;
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

function measureDepth(root: IRNode): number {
  let maxDepth = 0;
  const stack: Array<{ node: IRNode; depth: number }> = [{ node: root, depth: 1 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > maxDepth) maxDepth = frame.depth;
    for (const name of Object.keys(frame.node.slots)) {
      for (const child of frame.node.slots[name]!) {
        stack.push({ node: child, depth: frame.depth + 1 });
      }
    }
  }
  return maxDepth;
}

function countNodes(root: IRNode): number {
  let count = 0;
  const stack: IRNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    count += 1;
    for (const name of Object.keys(node.slots)) {
      for (const child of node.slots[name]!) {
        stack.push(child);
      }
    }
  }
  return count;
}

interface Scenario {
  name: string;
  run: (root: IRNode) => unknown;
}

function benchmark(root: IRNode, scenario: Scenario): { p50: number; p95: number; p99: number } {
  for (let i = 0; i < WARMUP; i++) scenario.run(root);

  const durations: number[] = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const start = performance.now();
    scenario.run(root);
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  return {
    p50: percentile(durations, 0.5),
    p95: percentile(durations, 0.95),
    p99: percentile(durations, 0.99),
  };
}

function main(budgetMs: number): number {
  const root = buildTree(NODE_TARGET, DEPTH_TARGET);
  const nodeCount = countNodes(root);
  const depth = measureDepth(root);

  const compiled = compilePolicy(BASELINE_A11Y);
  const policyEvaluator = (ir: IRNode): PolicyEvaluation => evaluatePolicy(compiled, ir);

  const scenarios: Scenario[] = [
    { name: 'bare gate (limits + budget)', run: (ir) => gate(ir) },
    { name: 'gate + baseline a11y policy (shadow)', run: (ir) => gate(ir, { policy: policyEvaluator }) },
  ];

  const lines = [
    'GenUI Gate bench: gate() pipeline (A6 budget check)',
    `Tree: ${nodeCount} nodes, depth ${depth}`,
    `Iterations: ${ITERATIONS} (warmup ${WARMUP})`,
  ];

  let pass = true;
  for (const scenario of scenarios) {
    const { p50, p95, p99 } = benchmark(root, scenario);
    const ok = p99 <= budgetMs;
    pass = pass && ok;
    lines.push(
      `Scenario: ${scenario.name}`,
      `  p50: ${p50.toFixed(3)} ms`,
      `  p95: ${p95.toFixed(3)} ms`,
      `  p99: ${p99.toFixed(3)} ms`,
      `  VERDICT: ${ok ? 'PASS' : 'FAIL'} (budget p99 <= ${budgetMs} ms, v2 section 6.6, [assumption, P0 calibration point])`,
    );
  }

  lines.push(`OVERALL: ${pass ? 'PASS' : 'FAIL'}`);
  console.log(lines.join('\n'));

  return pass ? 0 : 2;
}

process.exit(main(parseBudgetMs(process.argv.slice(2))));

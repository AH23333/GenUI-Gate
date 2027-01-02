import { adaptA2UI } from '@genui/adapter-a2ui';
import type { AdapterIssue, AdapterIssueCode } from '@genui/adapter-a2ui';
import { gate, isValidVerdictCombo } from '@genui/gate';
import type { GateResult, Severity, TraceEntry, VerdictAction } from '@genui/gate';
import { sha256Hex, specHash } from '@genui/ir';
import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import type {
  A11yBaseline,
  AuditOptions,
  AuditReport,
  IssueGroup,
  PolicyMeta,
  RuleHit,
  SurfaceAudit,
} from './types';
import type { PolicyEvaluator } from '@genui/gate';
import { snapshotAuditReport } from './report';

const SAMPLES_MAX = 3;

function emptyA11y(): A11yBaseline {
  return {
    nodes: 0,
    withAccessibility: 0,
    withLabel: 0,
    withDescription: 0,
    withLive: 0,
    withHidden: 0,
  };
}

function isPlainObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: JsonValue | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

type OwnRead = { kind: 'data'; value: unknown } | { kind: 'missing' } | { kind: 'unreadable' };

function readOwnField(record: object, key: string): OwnRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { kind: 'missing' };
    if (!('value' in descriptor)) return { kind: 'unreadable' };
    return { kind: 'data', value: descriptor.value };
  } catch {
    return { kind: 'unreadable' };
  }
}

const AUDIT_OPTION_KEYS: readonly (keyof AuditOptions)[] = ['policy', 'policyMeta'];

function snapshotAuditOptions(options: AuditOptions): {
  policy?: PolicyEvaluator;
  policyMeta?: PolicyMeta;
} {
  if (options === null || typeof options !== 'object') {
    throw new RangeError('audit options must be an object');
  }
  let optionsIsArray = false;
  try {
    optionsIsArray = Array.isArray(options);
  } catch {
    throw new RangeError('audit options must be an object');
  }
  if (optionsIsArray) throw new RangeError('audit options must be an object');
  let optionsProto: object | null;
  try {
    optionsProto = Object.getPrototypeOf(options);
  } catch {
    throw new RangeError('audit options must be an object');
  }
  if (optionsProto !== Object.prototype && optionsProto !== null) {
    throw new RangeError('audit options must be a plain object');
  }
  let optionKeys: (string | symbol)[];
  try {
    optionKeys = Reflect.ownKeys(options);
  } catch {
    throw new RangeError('audit options must be a readable object');
  }
  const listedOptionKeys = new Set<string>();
  for (const key of optionKeys) {
    // A misspelled option name (policyMetadata / policiy) used to be dropped:
    // the host believed policy evaluation ran while the report showed none.
    if (typeof key !== 'string' || !(AUDIT_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `audit options has unknown key "${String(key)}" (known: ${AUDIT_OPTION_KEYS.join(', ')})`,
      );
    }
    listedOptionKeys.add(key);
  }
  const policyRead = readOwnField(options, 'policy');
  if (
    policyRead.kind === 'unreadable' ||
    (policyRead.kind === 'missing' && listedOptionKeys.has('policy'))
  ) {
    throw new RangeError('audit options.policy must be an own data property');
  }
  let policy: PolicyEvaluator | undefined;
  if (policyRead.kind === 'data' && policyRead.value !== undefined) {
    if (typeof policyRead.value !== 'function') {
      throw new RangeError('audit options.policy must be a function');
    }
    policy = policyRead.value as PolicyEvaluator;
  }
  const metaRead = readOwnField(options, 'policyMeta');
  if (
    metaRead.kind === 'unreadable' ||
    (metaRead.kind === 'missing' && listedOptionKeys.has('policyMeta'))
  ) {
    throw new RangeError('audit options.policyMeta must be an own data property');
  }
  let policyMeta: PolicyMeta | undefined;
  if (metaRead.kind === 'data' && metaRead.value !== undefined) {
    const rawMeta = metaRead.value;
    if (rawMeta === null || typeof rawMeta !== 'object') {
      throw new RangeError('audit options.policyMeta must be an object');
    }
    let metaIsArray = false;
    try {
      metaIsArray = Array.isArray(rawMeta);
    } catch {
      throw new RangeError('audit options.policyMeta must be an object');
    }
    if (metaIsArray) throw new RangeError('audit options.policyMeta must be an object');
    let metaProto: object | null;
    try {
      metaProto = Object.getPrototypeOf(rawMeta);
    } catch {
      throw new RangeError('audit options.policyMeta must be an object');
    }
    if (metaProto !== Object.prototype && metaProto !== null) {
      throw new RangeError('audit options.policyMeta must be a plain object');
    }
    let metaKeys: (string | symbol)[];
    try {
      metaKeys = Reflect.ownKeys(rawMeta);
    } catch {
      throw new RangeError('audit options.policyMeta must be a readable object');
    }
    for (const key of metaKeys) {
      // A misspelled metadata key must not be silently dropped from the report.
      if (key !== 'policyHash' && key !== 'ruleCount') {
        throw new RangeError(
          `audit options.policyMeta has unknown key "${String(key)}" (known: policyHash, ruleCount)`,
        );
      }
    }
    const hashRead = readOwnField(rawMeta, 'policyHash');
    if (hashRead.kind !== 'data') {
      throw new RangeError('audit options.policyMeta.policyHash must be an own data property');
    }
    if (typeof hashRead.value !== 'string') {
      throw new RangeError('audit options.policyMeta.policyHash must be a string');
    }
    const countRead = readOwnField(rawMeta, 'ruleCount');
    if (countRead.kind !== 'data') {
      throw new RangeError('audit options.policyMeta.ruleCount must be an own data property');
    }
    if (
      typeof countRead.value !== 'number' ||
      !Number.isSafeInteger(countRead.value) ||
      countRead.value < 0
    ) {
      throw new RangeError('audit options.policyMeta.ruleCount must be a non-negative integer');
    }
    policyMeta = {
      policyHash: hashRead.value,
      ruleCount: countRead.value,
    };
  }
  return {
    ...(policy !== undefined ? { policy } : {}),
    ...(policyMeta !== undefined ? { policyMeta } : {}),
  };
}

interface WalkStats {
  nodeCount: number;
  maxDepth: number;
  a11y: A11yBaseline;
}

function walkTree(root: IRNode): WalkStats {
  const a11y = emptyA11y();
  let nodeCount = 0;
  let maxDepth = 0;
  const stack: Array<{ node: IRNode; depth: number }> = [{ node: root, depth: 1 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, depth } = frame;
    nodeCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    a11y.nodes += 1;
    const meta = node.props['accessibility'];
    if (isPlainObject(meta)) {
      a11y.withAccessibility += 1;
      if (isNonEmptyString(meta['label'])) a11y.withLabel += 1;
      if (isNonEmptyString(meta['description'])) a11y.withDescription += 1;
      if (isNonEmptyString(meta['live'])) a11y.withLive += 1;
      if (meta['hidden'] === true) a11y.withHidden += 1;
    }
    const slotNames = Object.keys(node.slots);
    for (let i = slotNames.length - 1; i >= 0; i--) {
      const children = node.slots[slotNames[i]!]!;
      for (let j = children.length - 1; j >= 0; j--) {
        stack.push({ node: children[j]!, depth: depth + 1 });
      }
    }
  }
  return { nodeCount, maxDepth, a11y };
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warn: 1, error: 2, critical: 3 };
const ACTION_RANK: Record<VerdictAction, number> = {
  pass: 0,
  transform: 1,
  requireApproval: 2,
  block: 3,
};

/**
 * Grouping keeps the WORST severity/action seen for a rule id, not the first:
 * the gate fix re-check can emit the policy entry (transform) plus a degraded
 * entry (requireApproval) for the same rule, and a first-wins group would then
 * contradict the surface verdict in the same report.
 */
function mergeRuleHit(hit: RuleHit, entry: TraceEntry, shadowAction: VerdictAction | undefined): void {
  if (SEVERITY_RANK[entry.severity] > SEVERITY_RANK[hit.severity]) hit.severity = entry.severity;
  if (ACTION_RANK[entry.action] > ACTION_RANK[hit.action]) hit.action = entry.action;
  if (shadowAction !== undefined) {
    const worstShadow =
      hit.shadowAction !== undefined && ACTION_RANK[hit.shadowAction] >= ACTION_RANK[shadowAction]
        ? hit.shadowAction
        : shadowAction;
    hit.shadow = true;
    hit.shadowAction = worstShadow;
  }
  hit.count += 1;
  if (hit.samples.length < SAMPLES_MAX) {
    hit.samples.push({ nodePath: entry.nodePath, message: entry.message });
  }
}

function groupTrace(trace: TraceEntry[]): RuleHit[] {
  // Keep shadow and enforced entries in separate accumulators: once a rule id
  // has any enforced entry, the reported hit must reflect enforced entries only.
  // Mixing shadow entries into the same accumulator leaked a shadow rule's
  // higher severity, count and samples into an enforced pass/approval hit.
  const groups: Array<{ enforced?: RuleHit; shadow?: RuleHit }> = [];
  const byRuleId = new Map<string, { enforced?: RuleHit; shadow?: RuleHit }>();
  for (const entry of trace) {
    let group = byRuleId.get(entry.ruleId);
    if (group === undefined) {
      group = {};
      byRuleId.set(entry.ruleId, group);
      groups.push(group);
    }
    const shadowAction = entry.shadowAction;
    if (shadowAction !== undefined) {
      let hit = group.shadow;
      if (hit === undefined) {
        hit = {
          ruleId: entry.ruleId,
          severity: entry.severity,
          action: entry.action,
          count: 0,
          samples: [],
          shadow: true,
          shadowAction,
        };
        group.shadow = hit;
      }
      mergeRuleHit(hit, entry, shadowAction);
    } else {
      let hit = group.enforced;
      if (hit === undefined) {
        hit = {
          ruleId: entry.ruleId,
          severity: entry.severity,
          action: entry.action,
          count: 0,
          samples: [],
        };
        group.enforced = hit;
      }
      mergeRuleHit(hit, entry, undefined);
    }
  }
  return groups.map((group) => group.enforced ?? group.shadow!);
}

function groupIssues(issues: AdapterIssue[]): {
  groups: IssueGroup[];
  parseError: boolean;
} {
  const groups: IssueGroup[] = [];
  const byCode = new Map<AdapterIssueCode, IssueGroup>();
  let parseError = false;
  for (const issue of issues) {
    if (issue.code === 'parse-error') parseError = true;
    let group = byCode.get(issue.code);
    if (group === undefined) {
      group = { code: issue.code, count: 0, samples: [] };
      byCode.set(issue.code, group);
      groups.push(group);
    }
    group.count += 1;
    if (group.samples.length < SAMPLES_MAX) group.samples.push(issue.message);
  }
  return { groups, parseError };
}

/** One-shot audit run: the published report plus per-surface gate results (signing material). */
export interface AuditRun {
  report: AuditReport;
  /** Parallel to report.surfaces; undefined when the surface produced no renderable tree. */
  gateResults: Array<GateResult | undefined>;
}

/**
 * One-shot audit: A2UI spec text → deterministic quality report
 * (parse + adapt + gate + factual a11y coverage). Pure, no I/O.
 * Optional `options.policy` injects a policy evaluator per surface
 * (shadow hits are recorded into ruleHits with `shadow: true`; verdict
 * semantics unchanged — v2 §7.3).
 */
export function runAudit(rawInput: string, options: AuditOptions = {}): AuditRun {
  if (typeof rawInput !== 'string') {
    throw new RangeError('audit rawInput must be a string');
  }
  const safeOptions = snapshotAuditOptions(options);
  const text = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  const inputSha256 = sha256Hex(text);
  const inputBytes = new TextEncoder().encode(text).length;
  const adapted = adaptA2UI(text);

  const surfaces: SurfaceAudit[] = [];
  const gateResults: Array<GateResult | undefined> = [];
  let liveSurfaceCount = 0;
  let blockedSurfaceCount = 0;
  let totalComponents = 0;
  let totalNodes = 0;

  for (const surface of adapted.surfaces) {
    totalComponents += surface.componentCount;
    let irHash: string | undefined;
    let nodeCount = 0;
    let maxDepth = 0;
    let a11y = emptyA11y();
    let verdict: VerdictAction = 'pass';
    let ruleHits: RuleHit[] = [];
    let surfaceGateResult: GateResult | undefined;
    let canonicalizationFailed = false;
    if (surface.ir !== null) {
      const stats = walkTree(surface.ir);
      nodeCount = stats.nodeCount;
      maxDepth = stats.maxDepth;
      a11y = stats.a11y;
      try {
        irHash = specHash(surface.ir);
      } catch {
        // A component value can be valid JSON by itself while the complete IR
        // exceeds the canonical depth limit after its props/IR wrappers. Keep
        // the public audit boundary total and fail closed for that surface.
        canonicalizationFailed = true;
        verdict = 'block';
        adapted.issues.push({
          code: 'invalid-components',
          message: 'surface tree exceeds the canonical IR depth limit',
          surfaceId: surface.surfaceId,
        });
      }
      if (!canonicalizationFailed) {
        const gateResult = gate(
          surface.ir,
          safeOptions.policy !== undefined ? { policy: safeOptions.policy } : {},
        );
        surfaceGateResult = gateResult;
        verdict = gateResult.verdict;
        ruleHits = groupTrace(gateResult.trace);
      }
    }
    const live = !surface.deleted;
    const blocked = live && (surface.ir === null || canonicalizationFailed || verdict === 'block');
    if (live) liveSurfaceCount += 1;
    if (blocked) blockedSurfaceCount += 1;
    gateResults.push(surfaceGateResult);
    surfaces.push({
      surfaceId: surface.surfaceId,
      ...(surface.catalogId !== undefined ? { catalogId: surface.catalogId } : {}),
      deleted: surface.deleted,
      componentCount: surface.componentCount,
      ...(irHash !== undefined ? { irHash } : {}),
      nodeCount,
      maxDepth,
      verdict,
      blocked,
      ruleHits,
      a11y,
    });
    totalNodes += nodeCount;
  }

  const { groups: adapterIssues, parseError } = groupIssues(adapted.issues);
  const report: AuditReport = {
    inputSha256,
    inputBytes,
    ...(safeOptions.policyMeta !== undefined ? { policy: safeOptions.policyMeta } : {}),
    surfaceCount: surfaces.length,
    liveSurfaceCount,
    blockedSurfaceCount,
    totalComponents,
    totalNodes,
    parseError,
    adapterIssueCount: adapted.issues.length,
    adapterIssues,
    surfaces,
  };
  return { report, gateResults };
}

/** Convenience wrapper: the published report only (v0 API, byte-identical behavior). */
export function audit(rawInput: string, options: AuditOptions = {}): AuditReport {
  return runAudit(rawInput, options).report;
}

/**
 * Audit-layer exit code (fail-closed):
 * - 2 on any parse error, zero surfaces at all, or any blocked live surface;
 * - 0 otherwise (a stream whose surfaces all ended deleted is a valid
 *   protocol outcome, not a failure).
 * Audit-layer policy only; the gate itself stays limits-only (KAN-010).
 */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const KNOWN_ADAPTER_ISSUE_CODES: ReadonlySet<string> = new Set<AdapterIssueCode>([
  'parse-error',
  'unknown-message-kind',
  'duplicate-message-key',
  'unexpected-envelope-key',
  'invalid-message-payload',
  'invalid-surface-id',
  'invalid-components',
  'invalid-data-model',
  'surface-already-exists',
  'unknown-surface',
  'duplicate-component-id',
  'missing-component-id',
  'missing-component-type',
  'missing-root',
  'dangling-child-ref',
  'child-cycle',
  'invalid-child-ref',
  'expansion-budget-exceeded',
]);

/**
 * Renderers deliberately sanitize forged enum/hash strings for display; the
 * exit code path must still fail closed on them. An unknown verdict makes
 * snapshotAuditReport's stronger-rule guard skip (rank lookup is undefined),
 * and malformed hashes must not masquerade as present content bindings
 * (e.g. an empty irHash counts as present, so a live surface is not blocked).
 */
function assertKnownReportOutcomes(report: AuditReport): void {
  if (!SHA256_HEX_PATTERN.test(report.inputSha256)) {
    throw new RangeError('audit report.inputSha256 must be a 64-hex sha256 string');
  }
  for (let surfaceIndex = 0; surfaceIndex < report.surfaces.length; surfaceIndex += 1) {
    const surface = report.surfaces[surfaceIndex]!;
    if (surface.irHash !== undefined && !SHA256_HEX_PATTERN.test(surface.irHash)) {
      throw new RangeError(`audit report.surfaces[${surfaceIndex}].irHash must be a 64-hex sha256 string`);
    }
    if (!Object.hasOwn(ACTION_RANK, surface.verdict)) {
      throw new RangeError(
        `audit report.surfaces[${surfaceIndex}].verdict must be pass, transform, requireApproval, or block`,
      );
    }
    for (let hitIndex = 0; hitIndex < surface.ruleHits.length; hitIndex += 1) {
      const hit = surface.ruleHits[hitIndex]!;
      if (!Object.hasOwn(SEVERITY_RANK, hit.severity)) {
        throw new RangeError(
          `audit report.surfaces[${surfaceIndex}].ruleHits[${hitIndex}].severity must be info, warn, error, or critical`,
        );
      }
      if (!Object.hasOwn(ACTION_RANK, hit.action)) {
        throw new RangeError(
          `audit report.surfaces[${surfaceIndex}].ruleHits[${hitIndex}].action must be pass, transform, requireApproval, or block`,
        );
      }
      if (hit.shadowAction !== undefined) {
        if (!Object.hasOwn(ACTION_RANK, hit.shadowAction)) {
          throw new RangeError(
            `audit report.surfaces[${surfaceIndex}].ruleHits[${hitIndex}].shadowAction must be pass, transform, requireApproval, or block`,
          );
        }
        if (hit.action !== 'pass') {
          throw new RangeError(
            `audit report.surfaces[${surfaceIndex}].ruleHits[${hitIndex}].shadowAction is only valid on pass entries`,
          );
        }
        if (
          !isValidVerdictCombo(hit.severity as Severity, hit.shadowAction as VerdictAction)
        ) {
          throw new RangeError(
            `audit report.surfaces[${surfaceIndex}].ruleHits[${hitIndex}].severity/shadowAction combination is not legal`,
          );
        }
      } else if (!isValidVerdictCombo(hit.severity as Severity, hit.action as VerdictAction)) {
        throw new RangeError(
          `audit report.surfaces[${surfaceIndex}].ruleHits[${hitIndex}].severity/action combination is not legal`,
        );
      }
    }
  }
  for (let groupIndex = 0; groupIndex < report.adapterIssues.length; groupIndex += 1) {
    const group = report.adapterIssues[groupIndex]!;
    if (!KNOWN_ADAPTER_ISSUE_CODES.has(group.code)) {
      throw new RangeError(
        `audit report.adapterIssues[${groupIndex}].code must be a known adapter issue code`,
      );
    }
  }
}

export function auditExitCode(report: AuditReport): 0 | 2 {
  // Validate the whole report, not just three fields: a tampered/desynced
  // report (e.g. blockedSurfaceCount 0 beside a blocked surface, or a
  // parse-error issue group with parseError false) must not yield PASS.
  const snapshot = snapshotAuditReport(report);
  assertKnownReportOutcomes(snapshot);
  if (snapshot.parseError) return 2;
  if (snapshot.surfaceCount === 0) return 2;
  if (snapshot.blockedSurfaceCount > 0) return 2;
  return 0;
}

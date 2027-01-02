import type {
  A11yBaseline,
  AuditReport,
  IssueGroup,
  PolicyMeta,
  RuleHit,
  RuleHitSample,
  SurfaceAudit,
} from './types';

function asObject(value: unknown, label: string): object {
  if (value === null || typeof value !== 'object') {
    throw new RangeError(`${label} must be an object`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be an object`);
  }
  if (isArray) throw new RangeError(`${label} must be an object`);
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError(`${label} must be an object`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError(`${label} must be a plain object`);
  }
  return value;
}

function assertKnownKeys(value: unknown, allowed: readonly string[], label: string): Set<string> {
  const target = asObject(value, label);
  let isArray = false;
  try {
    isArray = Array.isArray(target);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (isArray) throw new RangeError(`${label} must be an object`);
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(target);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  const listed = new Set<string>();
  for (const key of keys) {
    // A misspelled key must not silently disappear when renderers snapshot the report.
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`);
    }
    listed.add(key);
  }
  return listed;
}

const REPORT_KEYS = [
  'inputSha256',
  'inputBytes',
  'policy',
  'surfaceCount',
  'liveSurfaceCount',
  'blockedSurfaceCount',
  'totalComponents',
  'totalNodes',
  'parseError',
  'adapterIssueCount',
  'adapterIssues',
  'surfaces',
] as const;
const POLICY_KEYS = ['policyHash', 'ruleCount'] as const;
const A11Y_KEYS = [
  'nodes',
  'withAccessibility',
  'withLabel',
  'withDescription',
  'withLive',
  'withHidden',
] as const;
const SAMPLE_KEYS = ['nodePath', 'message'] as const;
const RULE_HIT_KEYS = ['ruleId', 'severity', 'action', 'count', 'samples', 'shadow', 'shadowAction'] as const;
const SURFACE_KEYS = [
  'surfaceId',
  'catalogId',
  'deleted',
  'componentCount',
  'irHash',
  'nodeCount',
  'maxDepth',
  'verdict',
  'blocked',
  'ruleHits',
  'a11y',
] as const;
const ISSUE_GROUP_KEYS = ['code', 'count', 'samples'] as const;

// Ordered verdict actions used to reject a surface whose ruleHits claim a
// stronger outcome than the surface verdict. Unknown forged strings (covered
// by renderer sanitizer tests) are left to the renderers' escaping logic.
const ACTION_RANK = new Map<string, number>([
  ['pass', 0],
  ['transform', 1],
  ['requireApproval', 2],
  ['block', 3],
]);

function ownData(value: unknown, key: string, label: string): unknown {
  const target = asObject(value, label);
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError(`${label}.${key} is not readable`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function ownOptional(
  value: unknown,
  key: string,
  label: string,
  listedKeys: ReadonlySet<string>,
): unknown {
  const target = asObject(value, label);
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw new RangeError(`${label}.${key} is not readable`);
  }
  if (descriptor === undefined) {
    if (listedKeys.has(key)) {
      throw new RangeError(`${label}.${key} must be an own data property`);
    }
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new RangeError(`${label} must be a string`);
  return value;
}

function asNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function asBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new RangeError(`${label} must be a boolean`);
  return value;
}

function asArray(value: unknown, label: string): unknown[] {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  if (!isArray) throw new RangeError(`${label} must be an array`);
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(value as object, 'length');
  } catch {
    throw new RangeError(`${label}.length is not readable`);
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new RangeError(`${label}.length must be an own data property`);
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    throw new RangeError(`${label} keys are not readable`);
  }
  let indexCount = 0;
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (
        Number.isSafeInteger(index) &&
        index >= 0 &&
        index < lengthDescriptor.value &&
        String(index) === key
      ) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError(`${label} must not carry extra properties`);
  }
  // Sparse arrays/proxies must be rejected before scanning length descriptors.
  if (indexCount !== lengthDescriptor.value) {
    throw new RangeError(`${label} must not be sparse`);
  }
  const items: unknown[] = [];
  for (let i = 0; i < lengthDescriptor.value; i += 1) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value as object, String(i));
    } catch {
      throw new RangeError(`${label}[${i}] is not readable`);
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError(`${label}[${i}] must be an own data property`);
    }
    items.push(descriptor.value);
  }
  return items;
}

function stringField(value: unknown, key: string, label: string): string {
  return asString(ownData(value, key, label), `${label}.${key}`);
}

function numberField(value: unknown, key: string, label: string): number {
  return asNumber(ownData(value, key, label), `${label}.${key}`);
}

function booleanField(value: unknown, key: string, label: string): boolean {
  return asBoolean(ownData(value, key, label), `${label}.${key}`);
}

function optionalStringField(
  value: unknown,
  key: string,
  label: string,
  listedKeys: ReadonlySet<string>,
): string | undefined {
  const raw = ownOptional(value, key, label, listedKeys);
  if (raw === undefined) return undefined;
  return asString(raw, `${label}.${key}`);
}

function optionalBooleanField(
  value: unknown,
  key: string,
  label: string,
  listedKeys: ReadonlySet<string>,
): boolean | undefined {
  const raw = ownOptional(value, key, label, listedKeys);
  if (raw === undefined) return undefined;
  return asBoolean(raw, `${label}.${key}`);
}

function arrayField(value: unknown, key: string, label: string): unknown[] {
  return asArray(ownData(value, key, label), `${label}.${key}`);
}

function snapshotA11y(value: unknown, label: string): A11yBaseline {
  assertKnownKeys(value, A11Y_KEYS, label);
  return {
    nodes: numberField(value, 'nodes', label),
    withAccessibility: numberField(value, 'withAccessibility', label),
    withLabel: numberField(value, 'withLabel', label),
    withDescription: numberField(value, 'withDescription', label),
    withLive: numberField(value, 'withLive', label),
    withHidden: numberField(value, 'withHidden', label),
  };
}

function snapshotPolicy(value: unknown, label: string): PolicyMeta {
  assertKnownKeys(value, POLICY_KEYS, label);
  return {
    policyHash: stringField(value, 'policyHash', label),
    ruleCount: numberField(value, 'ruleCount', label),
  };
}

function snapshotSample(value: unknown, label: string): RuleHitSample {
  assertKnownKeys(value, SAMPLE_KEYS, label);
  return {
    nodePath: stringField(value, 'nodePath', label),
    message: stringField(value, 'message', label),
  };
}

function snapshotRuleHit(value: unknown, label: string): RuleHit {
  const listedKeys = assertKnownKeys(value, RULE_HIT_KEYS, label);
  const shadow = optionalBooleanField(value, 'shadow', label, listedKeys);
  const shadowAction = optionalStringField(value, 'shadowAction', label, listedKeys);
  if (shadow !== undefined && shadow !== true) {
    throw new RangeError(`${label}.shadow must be true when present`);
  }
  if ((shadow === true) !== (shadowAction !== undefined)) {
    throw new RangeError(`${label}.shadow and ${label}.shadowAction must be present together`);
  }
  const count = numberField(value, 'count', label);
  if (count < 1) {
    throw new RangeError(`${label}.count (${count}) must be at least 1`);
  }
  const samples = arrayField(value, 'samples', label).map((sample, index) =>
    snapshotSample(sample, `${label}.samples[${index}]`),
  );
  if (samples.length > count) {
    throw new RangeError(
      `${label}.samples length (${samples.length}) cannot exceed count (${count})`,
    );
  }
  return {
    ruleId: stringField(value, 'ruleId', label),
    severity: stringField(value, 'severity', label) as RuleHit['severity'],
    action: stringField(value, 'action', label) as RuleHit['action'],
    count,
    samples,
    ...(shadow !== undefined ? { shadow } : {}),
    ...(shadowAction !== undefined ? { shadowAction: shadowAction as RuleHit['action'] } : {}),
  };
}

function snapshotSurface(value: unknown, label: string): SurfaceAudit {
  const listedKeys = assertKnownKeys(value, SURFACE_KEYS, label);
  const catalogId = optionalStringField(value, 'catalogId', label, listedKeys);
  const irHash = optionalStringField(value, 'irHash', label, listedKeys);
  const nodeCount = numberField(value, 'nodeCount', label);
  const a11y = snapshotA11y(ownData(value, 'a11y', label), `${label}.a11y`);
  if (a11y.nodes !== nodeCount) {
    throw new RangeError(
      `${label}.a11y.nodes (${a11y.nodes}) must equal nodeCount (${nodeCount})`,
    );
  }
  if (a11y.withAccessibility > a11y.nodes) {
    throw new RangeError(
      `${label}.a11y.withAccessibility (${a11y.withAccessibility}) cannot exceed a11y.nodes (${a11y.nodes})`,
    );
  }
  for (const key of ['withLabel', 'withDescription', 'withLive', 'withHidden'] as const) {
    if (a11y[key] > a11y.withAccessibility) {
      throw new RangeError(
        `${label}.a11y.${key} (${a11y[key]}) cannot exceed a11y.withAccessibility (${a11y.withAccessibility})`,
      );
    }
  }
  const surfaceId = stringField(value, 'surfaceId', label);
  if (surfaceId.length === 0 || (surfaceId.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(surfaceId))) {
    throw new RangeError(`${label}.surfaceId must be a non-empty string`);
  }
  const deleted = booleanField(value, 'deleted', label);
  const componentCount = numberField(value, 'componentCount', label);
  const maxDepth = numberField(value, 'maxDepth', label);
  if (nodeCount === 0) {
    if (maxDepth !== 0) {
      throw new RangeError(`${label}.maxDepth (${maxDepth}) must be 0 when nodeCount is 0`);
    }
  } else if (maxDepth < 1 || maxDepth > nodeCount) {
    throw new RangeError(
      `${label}.maxDepth (${maxDepth}) must be between 1 and nodeCount (${nodeCount})`,
    );
  }
  if (irHash !== undefined && nodeCount === 0) {
    throw new RangeError(`${label}.irHash requires nodeCount to be at least 1`);
  }
  if (nodeCount > 0 && componentCount === 0) {
    throw new RangeError(`${label}.componentCount must be at least 1 when nodeCount is positive`);
  }
  const verdict = stringField(value, 'verdict', label) as SurfaceAudit['verdict'];
  const blocked = booleanField(value, 'blocked', label);
  const expectedBlocked = !deleted && (irHash === undefined || verdict === 'block');
  if (blocked !== expectedBlocked) {
    throw new RangeError(
      `${label}.blocked (${blocked}) must match live/IR/verdict state (deleted=${deleted}, irHash=${irHash === undefined ? 'absent' : 'present'}, verdict=${verdict})`,
    );
  }
  const ruleHits = arrayField(value, 'ruleHits', label).map((hit, index) =>
    snapshotRuleHit(hit, `${label}.ruleHits[${index}]`),
  );
  const seenRuleIds = new Set<string>();
  for (const hit of ruleHits) {
    if (seenRuleIds.has(hit.ruleId)) {
      throw new RangeError(`${label}.ruleHits contains duplicate ruleId "${hit.ruleId}"`);
    }
    seenRuleIds.add(hit.ruleId);
  }
  const verdictRank = ACTION_RANK.get(verdict);
  if (verdictRank !== undefined) {
    const stronger = ruleHits.find((hit) => {
      const hitRank = ACTION_RANK.get(hit.action);
      return hitRank !== undefined && hitRank > verdictRank;
    });
    if (stronger !== undefined) {
      throw new RangeError(
        `${label}.ruleHits contains action "${stronger.action}" stronger than surface verdict "${verdict}"`,
      );
    }
  }
  return {
    surfaceId,
    ...(catalogId !== undefined ? { catalogId } : {}),
    deleted,
    componentCount,
    ...(irHash !== undefined ? { irHash } : {}),
    nodeCount,
    maxDepth,
    verdict,
    blocked,
    ruleHits,
    a11y,
  };
}

function snapshotIssueGroup(value: unknown, label: string): IssueGroup {
  assertKnownKeys(value, ISSUE_GROUP_KEYS, label);
  const count = numberField(value, 'count', label);
  if (count < 1) {
    throw new RangeError(`${label}.count (${count}) must be at least 1`);
  }
  const samples = arrayField(value, 'samples', label).map((sample, index) =>
    asString(sample, `${label}.samples[${index}]`),
  );
  if (samples.length > count) {
    throw new RangeError(
      `${label}.samples length (${samples.length}) cannot exceed count (${count})`,
    );
  }
  return {
    code: stringField(value, 'code', label) as IssueGroup['code'],
    count,
    samples,
  };
}

/**
 * Descriptor-safe snapshot of a report: renderers consume only own data
 * properties cloned into plain records, so hostile accessors/revoked proxies
 * fail closed with RangeError and never run getters.
 */
export function snapshotAuditReport(report: AuditReport): AuditReport {
  const label = 'audit report';
  const listedKeys = assertKnownKeys(report, REPORT_KEYS, label);
  const policyRaw = ownOptional(report, 'policy', label, listedKeys);
  const policy = policyRaw === undefined ? undefined : snapshotPolicy(policyRaw, 'audit report.policy');
  const surfaceCount = numberField(report, 'surfaceCount', label);
  const liveSurfaceCount = numberField(report, 'liveSurfaceCount', label);
  const blockedSurfaceCount = numberField(report, 'blockedSurfaceCount', label);
  const totalComponents = numberField(report, 'totalComponents', label);
  const totalNodes = numberField(report, 'totalNodes', label);
  const surfaces = arrayField(report, 'surfaces', label).map((surface, index) =>
    snapshotSurface(surface, `audit report.surfaces[${index}]`),
  );
  // analyze() derives surfaceCount from surfaces.length; a report whose totals
  // disagree with its own surface list renders "Surfaces: 0" beside a list of
  // surfaces (and can mislead exit codes), so it fails closed here.
  if (surfaceCount !== surfaces.length) {
    throw new RangeError(
      `audit report.surfaceCount (${surfaceCount}) must equal report.surfaces.length (${surfaces.length})`,
    );
  }
  if (liveSurfaceCount > surfaceCount) {
    throw new RangeError('audit report.liveSurfaceCount cannot exceed surfaceCount');
  }
  if (blockedSurfaceCount > liveSurfaceCount) {
    throw new RangeError('audit report.blockedSurfaceCount cannot exceed liveSurfaceCount');
  }
  // Every derived aggregate must match the per-surface rows: a hand-built
  // report with blockedSurfaceCount=0 beside a blocked surface (or wrong
  // live/component/node totals) otherwise renders PASS and passes exit-code
  // checks that trust the aggregate fields.
  let liveSurfaces = 0;
  let blockedSurfaces = 0;
  let summedComponents = 0;
  let summedNodes = 0;
  const seenSurfaceIds = new Set<string>();
  for (const surface of surfaces) {
    // One row per surface identity: analyze() derives rows from a Map keyed by
    // surfaceId, so a hand-built report listing the same id twice would let the
    // duplicate bypass per-surface lookup/render assumptions and inflate totals.
    if (seenSurfaceIds.has(surface.surfaceId)) {
      throw new RangeError(
        `audit report contains duplicate surfaceId "${surface.surfaceId}"`,
      );
    }
    seenSurfaceIds.add(surface.surfaceId);
    if (surface.deleted && surface.blocked) {
      throw new RangeError(
        `audit report surface "${surface.surfaceId}" cannot be both deleted and blocked`,
      );
    }
    if (!surface.deleted) liveSurfaces += 1;
    if (surface.blocked) blockedSurfaces += 1;
    summedComponents += surface.componentCount;
    summedNodes += surface.nodeCount;
  }
  if (liveSurfaceCount !== liveSurfaces) {
    throw new RangeError(
      `audit report.liveSurfaceCount (${liveSurfaceCount}) must equal the non-deleted surface count (${liveSurfaces})`,
    );
  }
  if (blockedSurfaceCount !== blockedSurfaces) {
    throw new RangeError(
      `audit report.blockedSurfaceCount (${blockedSurfaceCount}) must equal the blocked surface count (${blockedSurfaces})`,
    );
  }
  if (totalComponents !== summedComponents) {
    throw new RangeError(
      `audit report.totalComponents (${totalComponents}) must equal the sum of surface componentCount (${summedComponents})`,
    );
  }
  if (totalNodes !== summedNodes) {
    throw new RangeError(
      `audit report.totalNodes (${totalNodes}) must equal the sum of surface nodeCount (${summedNodes})`,
    );
  }
  const parseError = booleanField(report, 'parseError', label);
  const adapterIssues = arrayField(report, 'adapterIssues', label).map((group, index) =>
    snapshotIssueGroup(group, `audit report.adapterIssues[${index}]`),
  );
  const seenIssueCodes = new Set<string>();
  for (const group of adapterIssues) {
    if (seenIssueCodes.has(group.code)) {
      throw new RangeError(`audit report.adapterIssues contains duplicate code "${group.code}"`);
    }
    seenIssueCodes.add(group.code);
  }
  const adapterIssueCount = numberField(report, 'adapterIssueCount', label);
  // A report that would otherwise render PASS (surfaces present, none blocked,
  // parseError false) cannot carry a parse-error issue group: that is the
  // fail-open combination (exit code 0 beside logged parse errors). Reports
  // already blocked by a surface may still list the historical issue group.
  if (
    adapterIssues.some((group) => group.code === 'parse-error') &&
    !parseError &&
    surfaceCount > 0 &&
    blockedSurfaces === 0
  ) {
    throw new RangeError(
      'audit report.parseError must be true when a passing report contains a parse-error group',
    );
  }
  const summedIssueCount = adapterIssues.reduce((sum, group) => sum + group.count, 0);
  if (adapterIssueCount !== summedIssueCount) {
    throw new RangeError(
      `audit report.adapterIssueCount (${adapterIssueCount}) must equal the sum of adapterIssues counts (${summedIssueCount})`,
    );
  }
  return {
    inputSha256: stringField(report, 'inputSha256', label),
    inputBytes: numberField(report, 'inputBytes', label),
    ...(policy !== undefined ? { policy } : {}),
    surfaceCount,
    liveSurfaceCount,
    blockedSurfaceCount,
    totalComponents,
    totalNodes,
    parseError,
    adapterIssueCount,
    adapterIssues,
    surfaces,
  };
}

/** Machine-readable report (JSON-safe, deterministic field order; JSON.stringify escapes control chars). */
export function renderJson(report: AuditReport): string {
  const snapshot = snapshotAuditReport(report);
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

/**
 * Strips all C0/C1 control characters (including DEL) from input-derived strings before
 * they reach the terminal: no terminal escape injection (including 8-bit CSI/OSC),
 * no forged report lines via embedded \n/\r (defense recorded as PIT-008). renderText
 * itself only ever uses \n from `lines.join('\n')`, never from input.
 */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Human-readable terminal report. No ANSI codes, no control characters, no timestamps. */
export function renderText(report: AuditReport): string {
  const snapshot = snapshotAuditReport(report);
  const lines: string[] = [];
  lines.push('GenUI Gate audit report');
  lines.push('=======================');
  lines.push('');
  lines.push(`Input: ${snapshot.inputBytes} bytes (sha256 ${safeText(snapshot.inputSha256)})`);
  if (snapshot.policy !== undefined) {
    lines.push(
      `Policy: ${snapshot.policy.ruleCount} rules (policyHash ${safeText(snapshot.policy.policyHash)})`,
    );
  }
  lines.push('');
  lines.push(
    `Surfaces: ${snapshot.surfaceCount} (${snapshot.liveSurfaceCount} live), ` +
      `components: ${snapshot.totalComponents}, nodes: ${snapshot.totalNodes}`,
  );
  lines.push(`Adapter issues: ${snapshot.adapterIssueCount}${snapshot.parseError ? ' (parse errors present)' : ''}`);
  lines.push('');
  for (const surface of snapshot.surfaces) {
    pushSurface(lines, surface);
  }
  pushIssues(lines, snapshot);
  pushOverall(lines, snapshot);
  return `${lines.join('\n')}\n`;
}

function pushSurface(lines: string[], surface: SurfaceAudit): void {
  const tags: string[] = [];
  if (surface.deleted) tags.push('deleted');
  if (surface.blocked) tags.push('blocked');
  const tagSuffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
  const catalogSuffix = surface.catalogId !== undefined ? ` (${safeText(surface.catalogId)})` : '';
  lines.push(`Surface "${safeText(surface.surfaceId)}"${catalogSuffix}${tagSuffix}`);
  lines.push(
    `  Components: ${surface.componentCount}, nodes: ${surface.nodeCount}, max depth: ${surface.maxDepth}`,
  );
  if (surface.irHash !== undefined) {
    lines.push(`  IR hash: ${safeText(surface.irHash)}`);
  }
  lines.push(`  Verdict: ${safeText(surface.verdict)}`);
  lines.push(`  A11y baseline: ${formatA11y(surface.a11y)}`);
  if (surface.ruleHits.length === 0) {
    lines.push('  Rule violations: none');
  } else {
    for (const hit of surface.ruleHits) {
      pushRuleHit(lines, hit);
    }
  }
  lines.push('');
}

function pushRuleHit(lines: string[], hit: RuleHit): void {
  const shadowSuffix =
    hit.shadow === true && hit.shadowAction !== undefined ? ` [shadow -> ${safeText(hit.shadowAction)}]` : '';
  lines.push(
    `  Rule: ${safeText(hit.ruleId)} (${safeText(hit.severity)}/${safeText(hit.action)}${shadowSuffix}) x${hit.count}`,
  );
  for (const sample of hit.samples) {
    lines.push(`    ${safeText(sample.nodePath)}: ${safeText(sample.message)}`);
  }
}

function formatA11y(a11y: A11yBaseline): string {
  return (
    `${a11y.nodes} nodes, ` +
    `${a11y.withAccessibility} with accessibility metadata, ` +
    `${a11y.withLabel} with label, ` +
    `${a11y.withDescription} with description, ` +
    `${a11y.withLive} live region, ` +
    `${a11y.withHidden} hidden`
  );
}

function pushIssues(lines: string[], report: AuditReport): void {
  if (report.adapterIssues.length === 0) return;
  lines.push('Adapter issues:');
  for (const group of report.adapterIssues) {
    lines.push(`  ${safeText(group.code)} x${group.count}`);
    for (const sample of group.samples) {
      lines.push(`    ${safeText(sample)}`);
    }
  }
  lines.push('');
}

function pushOverall(lines: string[], report: AuditReport): void {
  const reasons: string[] = [];
  if (report.parseError) reasons.push('parse errors present');
  if (report.surfaceCount === 0) reasons.push('no surfaces');
  if (report.blockedSurfaceCount > 0) {
    reasons.push(`${report.blockedSurfaceCount} surface(s) blocked`);
  }
  if (reasons.length === 0) {
    lines.push('Overall: PASS');
  } else {
    lines.push(`Overall: BLOCK (${reasons.join('; ')})`);
  }
}

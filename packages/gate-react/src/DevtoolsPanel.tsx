import type { ReactElement, ReactNode } from 'react';
import type {
  EventLogEntry,
  HealthRates,
  InteractionCounts,
  MetricsSnapshot,
  SessionEvent,
  ZoneReport,
} from '@genui/session';
import type { DeniedReason, SurfaceState } from './controller';

/**
 * devtools 面板（v3 §6-M1：本地指标呈现，零网络出口）。
 *
 * - 纯展示组件：所有数据经 props 注入（宿主渲染体由 `SessionMetrics.snapshot()` 派生，
 *   同 DemoApp metrics 行口径——所有影响 counts 的事件必伴 SurfaceState 变化）；
 * - 零网络出口（v3 §11 OSS 口径）：无 fetch/XHR/sendBeacon，无任何 I/O；
 * - 比率 UI 不假设 ≤1（KAN-029/030：interactionRate、gateBlockRate 无上界）；
 * - 确定性：无时钟无随机，同一 snapshot 恒得同一渲染。
 */

const COUNT_ROWS: ReadonlyArray<readonly [keyof InteractionCounts, string]> = [
  ['proposals', 'proposals'],
  ['committed', 'committed'],
  ['transformedCommitted', 'transformedCommitted'],
  ['acceptAsIs', 'accept-as-is'],
  ['acceptAfterEdit', 'accept-after-edit'],
  ['autoApplied', 'auto-applied'],
  ['rollback', 'rollback'],
  ['ignore', 'ignore'],
  ['abandonedAfterEdit', 'abandoned-after-edit'],
  ['activeLock', 'active-lock'],
  ['dormantLock', 'dormant-lock'],
  ['deniedBlocked', 'denied-blocked'],
  ['deniedUserLock', 'denied-user-lock'],
  ['edits', 'edits'],
];

const RATE_ROWS: ReadonlyArray<readonly [keyof HealthRates, string]> = [
  ['interactionRate', 'interactionRate'],
  ['directAcceptRate', 'directAcceptRate'],
  ['rollbackRate', 'rollbackRate'],
  ['dormantShare', 'dormantShare'],
  ['gateBlockRate', 'gateBlockRate'],
  ['autoFixRate', 'autoFixRate'],
];

export interface DevtoolsPanelProps {
  /** 指标快照（宿主渲染体由 SessionMetrics.snapshot() 派生后注入） */
  readonly snapshot: MetricsSnapshot;
  /** 当前渲染面状态（可选：zone/locked/queueFrames/resyncRequired 呈现） */
  readonly surface?: SurfaceState | null;
  /** 渲染最近 N 条事件（默认全部；eventLog 本身有界，见 SessionMetrics maxEventLog） */
  readonly eventLimit?: number;
}

function formatRate(rate: number | null): string {
  return rate === null ? '—' : rate.toFixed(2);
}

/** 事件行详情（kind 特异字段；空串 = 无详情） */
function eventDetail(event: SessionEvent): string {
  switch (event.kind) {
    case 'staged':
      return `${event.proposalId} · ${event.verdict}`;
    case 'stage-denied':
      return event.reason;
    case 'staged-aborted':
      return `${event.proposalId} · ${event.reason}`;
    case 'committed':
      return `${event.proposalId}${event.userConfirmed ? ' · user-confirmed' : ''}`;
    case 'reverted':
      return `${event.restoredProposalId} · steps ${event.steps}`;
    case 'revert-failed':
      return `${event.reason} · steps ${event.steps}`;
    case 'snapshot-evicted':
      return event.proposalId;
    case 'zone-locked':
      return event.abortedStagedId === null ? '' : `aborted ${event.abortedStagedId}`;
    case 'zone-unlocked':
      return '';
  }
}

function eventLine(entry: EventLogEntry): string {
  const detail = eventDetail(entry.event);
  const suffix = detail === '' ? '' : ` ${detail}`;
  return `#${entry.seq} ${entry.event.kind} [${entry.event.zone}]${suffix}`;
}

const DENIED_REASONS: readonly DeniedReason[] = ['blocked', 'user-lock', 'gate-error'];
const ENGAGEMENT_GATES: readonly string[] = ['pass', 'fail', 'insufficient-data'];
const EVENT_KINDS: readonly string[] = [
  'staged',
  'stage-denied',
  'staged-aborted',
  'committed',
  'reverted',
  'revert-failed',
  'snapshot-evicted',
  'zone-locked',
  'zone-unlocked',
];
const EVENT_KIND_KEYS: Readonly<Record<string, readonly string[]>> = {
  staged: ['kind', 'zone', 'proposalId', 'seq', 'verdict'],
  'stage-denied': ['kind', 'zone', 'seq', 'reason'],
  'staged-aborted': ['kind', 'zone', 'proposalId', 'seq', 'reason'],
  committed: ['kind', 'zone', 'proposalId', 'committedSeq', 'supersededId', 'userConfirmed'],
  reverted: ['kind', 'zone', 'restoredProposalId', 'revertedProposalId', 'cancelledInflight', 'steps'],
  'revert-failed': ['kind', 'zone', 'reason', 'steps'],
  'snapshot-evicted': ['kind', 'zone', 'proposalId'],
  'zone-locked': ['kind', 'zone', 'abortedStagedId'],
  'zone-unlocked': ['kind', 'zone'],
};
const VERDICTS: readonly string[] = ['pass', 'transform', 'requireApproval', 'block'];
const STAGE_DENIED_REASONS: readonly string[] = ['blocked', 'user-lock'];
const STAGED_ABORTED_REASONS: readonly string[] = ['superseded-by-newer', 'zone-locked', 'user-abort', 'reverted'];
const REVERT_FAILED_REASONS: readonly string[] = ['no-snapshot', 'snapshot-corrupted'];
const COUNT_FIELDS = COUNT_ROWS.map(([field]) => field);
const RATE_FIELDS = RATE_ROWS.map(([field]) => field);

interface SnapshotSurface {
  readonly zone: string;
  readonly locked: boolean;
  readonly queueFrames: number;
  readonly resyncRequired: boolean;
  readonly denied: { readonly reason: DeniedReason } | null;
}

function SurfaceLine({ surface }: { readonly surface: SnapshotSurface }): ReactElement {
  return (
    <p data-testid="devtools-surface">
      zone {surface.zone} · locked {String(surface.locked)} · queueFrames {surface.queueFrames} · resyncRequired{' '}
      {String(surface.resyncRequired)}
      {surface.denied !== null ? ` · denied ${surface.denied.reason}` : ''}
    </p>
  );
}

function ReportBlock({ report, testPrefix }: { readonly report: ZoneReport; readonly testPrefix: string }): ReactElement {
  const isGlobal = report.zone === '*';
  const nodes: ReactNode = (
    <>
      <dl data-testid={`${testPrefix}-counts`}>
        {COUNT_ROWS.map(([field, label]) => (
          <div key={field} data-testid={`${testPrefix}-count-${field}`}>
            <dt>{label}</dt>
            {' '}
            <dd>{report.counts[field]}</dd>
          </div>
        ))}
      </dl>
      <dl data-testid={`${testPrefix}-rates`}>
        {RATE_ROWS.map(([field, label]) => (
          <div key={field} data-testid={`${testPrefix}-rate-${field}`}>
            <dt>{label}</dt>
            {' '}
            <dd>{formatRate(report.rates[field])}</dd>
          </div>
        ))}
      </dl>
      <p data-testid={`${testPrefix}-health`}>
        engagement {report.health.engagementGate}
        {report.health.falseGreenRisk ? ' · false-green risk' : ''}
      </p>
    </>
  );
  return isGlobal ? <section data-testid="devtools-global">{nodes}</section> : (
    <section data-testid={`devtools-zone-${report.zone}`}>{nodes}</section>
  );
}

function eventWindow(log: readonly EventLogEntry[], eventLimit: number | undefined): readonly EventLogEntry[] {
  if (eventLimit === undefined) return log;
  const limit = Number.isFinite(eventLimit) ? Math.max(0, Math.floor(eventLimit)) : 0;
  return log.slice(Math.max(0, log.length - limit));
}

function readOwnDataField(target: unknown, key: string, label: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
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
  return value as Record<string, unknown>;
}

function assertKnownKeys(record: object, allowed: readonly string[], label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`${label} keys are not readable`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`);
    }
  }
}

const ZONE_REPORT_KEYS = ['zone', 'counts', 'rates', 'health', 'everInteracted', 'pendingProposalId'] as const;
const HEALTH_KEYS = ['engagementGate', 'falseGreenRisk'] as const;
const EVENT_LOG_ENTRY_KEYS = ['seq', 'event'] as const;
const PERF_STAT_KEYS = ['label', 'samples', 'minMs', 'maxMs', 'meanMs'] as const;

function assertZoneReportShape(value: unknown, label: string): void {
  const record = asRecord(value, label);
  assertKnownKeys(record, ZONE_REPORT_KEYS, label);
  if (typeof readOwnDataField(record, 'zone', label) !== 'string') {
    throw new RangeError(`${label}.zone must be a string`);
  }
  const counts = asRecord(readOwnDataField(record, 'counts', label), `${label}.counts`);
  assertKnownKeys(counts, COUNT_FIELDS, `${label}.counts`);
  const countValues: Record<string, number> = {};
  for (const field of COUNT_FIELDS) {
    const count = readOwnDataField(counts, field, `${label}.counts`);
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new RangeError(`${label}.counts.${field} must be a non-negative safe integer`);
    }
    countValues[field] = count;
  }
  const rates = asRecord(readOwnDataField(record, 'rates', label), `${label}.rates`);
  assertKnownKeys(rates, RATE_FIELDS, `${label}.rates`);
  const rateValues: Record<string, number | null> = {};
  for (const field of RATE_FIELDS) {
    const rate = readOwnDataField(rates, field, `${label}.rates`);
    if (rate !== null && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)) {
      throw new RangeError(`${label}.rates.${field} must be null or a non-negative finite number`);
    }
    rateValues[field] = rate as number | null;
  }
  const proposals = countValues['proposals']!;
  const committed = countValues['committed']!;
  const interacting =
    countValues['acceptAsIs']! + countValues['acceptAfterEdit']! + countValues['rollback']!;
  const lockTotal = countValues['activeLock']! + countValues['dormantLock']!;
  const expectedRates: Record<string, number | null> = {
    interactionRate: proposals === 0 ? null : interacting / proposals,
    directAcceptRate: interacting === 0 ? null : countValues['acceptAsIs']! / interacting,
    rollbackRate: committed === 0 ? null : countValues['rollback']! / committed,
    dormantShare: lockTotal === 0 ? null : countValues['dormantLock']! / lockTotal,
    gateBlockRate: committed === 0 ? null : countValues['deniedBlocked']! / committed,
    autoFixRate: committed === 0 ? null : countValues['transformedCommitted']! / committed,
  };
  for (const field of RATE_FIELDS) {
    if (!Object.is(rateValues[field]!, expectedRates[field]!)) {
      throw new RangeError(`${label}.rates.${field} must match counts`);
    }
  }
  const health = asRecord(readOwnDataField(record, 'health', label), `${label}.health`);
  assertKnownKeys(health, HEALTH_KEYS, `${label}.health`);
  const gate = readOwnDataField(health, 'engagementGate', `${label}.health`);
  if (typeof gate !== 'string' || !ENGAGEMENT_GATES.includes(gate)) {
    throw new RangeError(`${label}.health.engagementGate must be a valid EngagementGate`);
  }
  const falseGreenRisk = readOwnDataField(health, 'falseGreenRisk', `${label}.health`);
  if (typeof falseGreenRisk !== 'boolean') {
    throw new RangeError(`${label}.health.falseGreenRisk must be a boolean`);
  }
  if (proposals === 0) {
    if (gate !== 'insufficient-data' || falseGreenRisk) {
      throw new RangeError(`${label}.health must be insufficient-data without falseGreenRisk when proposals is 0`);
    }
  } else if (gate === 'insufficient-data' || (gate === 'pass' && falseGreenRisk)) {
    throw new RangeError(`${label}.health is inconsistent with counts`);
  }
  if (typeof readOwnDataField(record, 'everInteracted', label) !== 'boolean') {
    throw new RangeError(`${label}.everInteracted must be a boolean`);
  }
  const pending = readOwnDataField(record, 'pendingProposalId', label);
  if (pending !== null && (typeof pending !== 'string' || pending.trim() === '')) {
    throw new RangeError(`${label}.pendingProposalId must be a non-empty string or null`);
  }
}

function assertEventLogEntryShape(value: unknown, label: string): void {
  const entry = asRecord(value, label);
  assertKnownKeys(entry, EVENT_LOG_ENTRY_KEYS, label);
  const seq = readOwnDataField(entry, 'seq', label);
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    throw new RangeError(`${label}.seq must be a positive safe integer`);
  }
  const eventLabel = `${label}.event`;
  const event = asRecord(readOwnDataField(entry, 'event', label), eventLabel);
  const kind = readOwnDataField(event, 'kind', eventLabel);
  if (typeof kind !== 'string' || !EVENT_KINDS.includes(kind)) {
    throw new RangeError(`${eventLabel}.kind must be a valid SessionEvent kind`);
  }
  const allowedEventKeys = EVENT_KIND_KEYS[kind]!;
  for (const key of Reflect.ownKeys(event)) {
    if (typeof key !== 'string' || !allowedEventKeys.includes(key)) {
      throw new RangeError(`${eventLabel} has unknown key "${String(key)}" (known: ${allowedEventKeys.join(', ')})`);
    }
  }
  const zoneValue = readOwnDataField(event, 'zone', eventLabel);
  if (typeof zoneValue !== 'string' || zoneValue.trim() === '' || zoneValue.trim() === '*') {
    throw new RangeError(`${eventLabel}.zone must be a non-empty string and not "*"`);
  }
  const requireString = (key: string): string => {
    const field = readOwnDataField(event, key, eventLabel);
    if (typeof field !== 'string') throw new RangeError(`${eventLabel}.${key} must be a string`);
    return field;
  };
  const requireProposalId = (key: string): string => {
    const field = requireString(key);
    if (field.trim() === '') {
      throw new RangeError(`${eventLabel}.${key} must be a non-empty string`);
    }
    return field;
  };
  const requireNullableProposalId = (key: string): void => {
    const field = readOwnDataField(event, key, eventLabel);
    if (field !== null && (typeof field !== 'string' || field.trim() === '')) {
      throw new RangeError(`${eventLabel}.${key} must be a non-empty string or null`);
    }
  };
  const requireEnum = (key: string, allowed: readonly string[]): string => {
    const field = requireString(key);
    if (!allowed.includes(field)) throw new RangeError(`${eventLabel}.${key} must be a valid enum value`);
    return field;
  };
  const requirePositiveInteger = (key: string): void => {
    const value = readOwnDataField(event, key, eventLabel);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`${eventLabel}.${key} must be a positive safe integer`);
    }
  };
  const requireNonNegativeInteger = (key: string): void => {
    const value = readOwnDataField(event, key, eventLabel);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${eventLabel}.${key} must be a non-negative safe integer`);
    }
  };
  const requireSteps = (): void => {
    requirePositiveInteger('steps');
  };
  switch (kind) {
    case 'staged':
      requireProposalId('proposalId');
      requirePositiveInteger('seq');
      requireEnum('verdict', VERDICTS);
      break;
    case 'stage-denied':
      requirePositiveInteger('seq');
      requireEnum('reason', STAGE_DENIED_REASONS);
      break;
    case 'staged-aborted':
      requireProposalId('proposalId');
      requirePositiveInteger('seq');
      requireEnum('reason', STAGED_ABORTED_REASONS);
      break;
    case 'committed': {
      requireProposalId('proposalId');
      requirePositiveInteger('committedSeq');
      requireNullableProposalId('supersededId');
      if (typeof readOwnDataField(event, 'userConfirmed', eventLabel) !== 'boolean') {
        throw new RangeError(`${eventLabel}.userConfirmed must be a boolean`);
      }
      break;
    }
    case 'reverted':
      requireProposalId('restoredProposalId');
      requireNullableProposalId('revertedProposalId');
      requireNonNegativeInteger('cancelledInflight');
      requireSteps();
      break;
    case 'revert-failed':
      requireEnum('reason', REVERT_FAILED_REASONS);
      requireSteps();
      break;
    case 'snapshot-evicted':
      requireProposalId('proposalId');
      break;
    case 'zone-locked': {
      requireNullableProposalId('abortedStagedId');
      break;
    }
    case 'zone-unlocked':
      break;
  }
}

const PANEL_PROP_KEYS = ['snapshot', 'surface', 'eventLimit'] as const;
const SNAPSHOT_KEYS = ['eventLog', 'global', 'zones', 'perf'] as const;
const SURFACE_KEYS = ['zone', 'applied', 'staged', 'denied', 'locked', 'queueFrames', 'resyncRequired'] as const;
const DENIED_KEYS = ['reason', 'message'] as const;
const STAGED_PROPOSAL_KEYS = [
  'id',
  'zone',
  'seq',
  'irPrime',
  'irPrimeHash',
  'verdict',
  'trace',
  'arbitration',
  'confirmation',
  'diff',
] as const;
const COMMITTED_PROPOSAL_KEYS = [
  ...STAGED_PROPOSAL_KEYS,
  'committedSeq',
  'focusHint',
  'inflightCount',
] as const;

function assertPlainRecord(value: unknown, label: string): void {
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value as object);
  } catch {
    throw new RangeError(`${label} must be a plain record`);
  }
  if (proto !== Object.prototype && proto !== null) throw new RangeError(`${label} must be a plain record`);
}

function assertKnownOwnKeys(record: object, allowed: readonly string[], label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`${label} keys must be readable`);
  }
  for (const key of keys) {
    if (typeof key !== 'string') throw new RangeError(`${label} must not contain symbol keys`);
    if (!allowed.includes(key)) throw new RangeError(`${label} has unknown key "${key}"`);
  }
}

function snapshotPanelPropKeys(props: unknown): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    if (props === null || typeof props !== 'object' || Array.isArray(props)) {
      throw new RangeError('devtools props must be an object with own data properties');
    }
    const proto = Object.getPrototypeOf(props);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('devtools props must be an object with own data properties');
    }
    keys = Reflect.ownKeys(props);
  } catch {
    throw new RangeError('devtools props must be an object with own data properties');
  }
  const listedKeys = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string') throw new RangeError('devtools props must not contain symbol keys');
    if (!(PANEL_PROP_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(`devtools props has unknown key "${key}"`);
    }
    listedKeys.add(key);
  }
  return listedKeys;
}

function readOwnField(
  target: unknown,
  key: string,
  label: string,
  listedKeys: ReadonlySet<string>,
): { present: true; value: unknown } | { present: false } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined) {
    // A stateful Proxy that lists an optional prop in ownKeys and then hides
    // its descriptor must fail loud rather than dropping the surface line or
    // silently rendering every event past eventLimit.
    if (listedKeys.has(key)) {
      throw new RangeError(`${label}.${key} must be an own data property`);
    }
    return { present: false };
  }
  if (!('value' in descriptor)) throw new RangeError(`${label}.${key} must be an own data property`);
  return { present: true, value: descriptor.value };
}

function snapshotData(value: unknown, label: string, seen: Set<object>): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label} must be plain data`);
    return value;
  }
  if (typeof value !== 'object') throw new RangeError(`${label} must be plain data`);
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be plain data`);
  }
  if (!isArray) {
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value as object);
    } catch {
      throw new RangeError(`${label} must be plain data`);
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError(`${label} must be plain data`);
    }
  }
  if (seen.has(value)) throw new RangeError(`${label} must not contain cycles`);
  seen.add(value);
  try {
    if (isArray) {
      const length = readOwnDataField(value, 'length', label);
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        throw new RangeError(`${label} must have a readable length`);
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value as object);
      } catch {
        throw new RangeError(`${label} must be plain data`);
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
        throw new RangeError(`${label} must not carry extra properties`);
      }
      if (indexCount !== length) {
        throw new RangeError(`${label} must not be sparse`);
      }
      const copy: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        copy.push(snapshotData(readOwnDataField(value, String(index), label), `${label}[${index}]`, seen));
      }
      return copy;
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value as object);
    } catch {
      throw new RangeError(`${label} must be plain data`);
    }
    const copy: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key !== 'string') throw new RangeError(`${label} must not contain symbol keys`);
      copy[key] = snapshotData(readOwnDataField(value, key, label), `${label}.${key}`, seen);
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

function assertNotArrayRecord(value: object, message: string): void {
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(message);
  }
  if (isArray) throw new RangeError(message);
}

function snapshotSurface(surface: unknown): SnapshotSurface {
  if (surface === null || typeof surface !== 'object') {
    throw new RangeError('devtools surface must be an object');
  }
  assertNotArrayRecord(surface, 'devtools surface must be an object');
  assertPlainRecord(surface, 'devtools surface');
  assertKnownOwnKeys(surface, SURFACE_KEYS, 'devtools surface');
  const zone = readOwnDataField(surface, 'zone', 'devtools surface');
  if (typeof zone !== 'string' || zone.trim() === '' || zone.trim() === '*') {
    throw new RangeError('devtools surface.zone must be a non-empty string and not "*"');
  }
  // applied/staged are part of SurfaceState even though the panel does not
  // render them: require own data properties (accessors/missing fields are
  // malformed) and only accept null or a plain proposal record.
  for (const proposalKey of ['applied', 'staged'] as const) {
    const proposal = readOwnDataField(surface, proposalKey, 'devtools surface');
    if (proposal === null) continue;
    if (typeof proposal !== 'object') {
      throw new RangeError(`devtools surface.${proposalKey} must be a plain object or null`);
    }
    assertNotArrayRecord(proposal, `devtools surface.${proposalKey} must be a plain object or null`);
    assertPlainRecord(proposal, `devtools surface.${proposalKey}`);
    if (proposalKey === 'staged') {
      const verdict = readOwnDataField(proposal, 'verdict', 'devtools surface.staged');
      if (typeof verdict !== 'string' || !VERDICTS.includes(verdict)) {
        throw new RangeError(
          'devtools surface.staged.verdict must be pass, transform, requireApproval, or block',
        );
      }
    }
    readOwnDataField(proposal, 'irPrime', `devtools surface.${proposalKey}`);
    assertKnownOwnKeys(
      proposal,
      proposalKey === 'staged' ? STAGED_PROPOSAL_KEYS : COMMITTED_PROPOSAL_KEYS,
      `devtools surface.${proposalKey}`,
    );
  }
  const locked = readOwnDataField(surface, 'locked', 'devtools surface');
  if (typeof locked !== 'boolean') throw new RangeError('devtools surface.locked must be a boolean');
  const queueFrames = readOwnDataField(surface, 'queueFrames', 'devtools surface');
  if (typeof queueFrames !== 'number' || !Number.isSafeInteger(queueFrames) || queueFrames < 0) {
    throw new RangeError('devtools surface.queueFrames must be a non-negative safe integer');
  }
  const resyncRequired = readOwnDataField(surface, 'resyncRequired', 'devtools surface');
  if (typeof resyncRequired !== 'boolean') {
    throw new RangeError('devtools surface.resyncRequired must be a boolean');
  }
  const deniedRaw = readOwnDataField(surface, 'denied', 'devtools surface');
  let denied: { readonly reason: DeniedReason } | null = null;
  if (deniedRaw !== null) {
    if (typeof deniedRaw !== 'object') throw new RangeError('devtools surface.denied must be an object or null');
    assertNotArrayRecord(deniedRaw, 'devtools surface.denied must be an object or null');
    assertPlainRecord(deniedRaw, 'devtools surface.denied');
    assertKnownOwnKeys(deniedRaw, DENIED_KEYS, 'devtools surface.denied');
    const reason = readOwnDataField(deniedRaw, 'reason', 'devtools surface.denied');
    if (typeof reason !== 'string') throw new RangeError('devtools surface.denied.reason must be a string');
    if (!(DENIED_REASONS as readonly string[]).includes(reason)) {
      throw new RangeError('devtools surface.denied.reason must be blocked, user-lock, or gate-error');
    }
    const message = readOwnDataField(deniedRaw, 'message', 'devtools surface.denied');
    if (typeof message !== 'string') throw new RangeError('devtools surface.denied.message must be a string');
    denied = { reason: reason as DeniedReason };
  }
  return { zone, locked, queueFrames, resyncRequired, denied };
}

interface SnapshotPanelProps {
  readonly snapshot: {
    readonly eventLog: readonly EventLogEntry[];
    readonly global: ZoneReport;
    readonly zones: readonly ZoneReport[];
  };
  readonly surface: SnapshotSurface | null;
  readonly eventLimit: number | undefined;
}

function snapshotPanelProps(props: DevtoolsPanelProps): SnapshotPanelProps {
  const listedKeys = snapshotPanelPropKeys(props);
  const rawSnapshot = readOwnDataField(props, 'snapshot', 'devtools props');
  if (rawSnapshot === null || typeof rawSnapshot !== 'object') {
    throw new RangeError('devtools props.snapshot must be an object');
  }
  assertNotArrayRecord(rawSnapshot, 'devtools props.snapshot must be an object');
  assertPlainRecord(rawSnapshot, 'devtools props.snapshot');
  assertKnownOwnKeys(rawSnapshot, SNAPSHOT_KEYS, 'devtools props.snapshot');
  const rawLog = readOwnDataField(rawSnapshot, 'eventLog', 'devtools snapshot');
  const rawGlobal = readOwnDataField(rawSnapshot, 'global', 'devtools snapshot');
  const rawZones = readOwnDataField(rawSnapshot, 'zones', 'devtools snapshot');
  const rawPerf = readOwnDataField(rawSnapshot, 'perf', 'devtools snapshot');
  const eventLogValue = snapshotData(rawLog, 'devtools snapshot.eventLog', new Set());
  const globalValue = snapshotData(rawGlobal, 'devtools snapshot.global', new Set());
  const zonesValue = snapshotData(rawZones, 'devtools snapshot.zones', new Set());
  const perfValue = snapshotData(rawPerf, 'devtools snapshot.perf', new Set());
  if (!Array.isArray(perfValue)) throw new RangeError('devtools snapshot.perf must be an array');
  const seenPerfLabels = new Set<string>();
  for (let index = 0; index < perfValue.length; index += 1) {
    const label = `devtools snapshot.perf[${index}]`;
    const perfEntry = asRecord(perfValue[index], label);
    assertKnownKeys(perfEntry, PERF_STAT_KEYS, label);
    const perfLabel = readOwnDataField(perfEntry, 'label', label);
    if (typeof perfLabel !== 'string' || perfLabel.trim() === '') {
      throw new RangeError(`${label}.label must be a non-empty string`);
    }
    if (seenPerfLabels.has(perfLabel)) {
      throw new RangeError(`devtools snapshot.perf contains duplicate label "${perfLabel}"`);
    }
    seenPerfLabels.add(perfLabel);
    const samples = readOwnDataField(perfEntry, 'samples', label);
    if (typeof samples !== 'number' || !Number.isSafeInteger(samples) || samples < 1) {
      throw new RangeError(`${label}.samples must be a positive safe integer`);
    }
    const numericFields = ['minMs', 'maxMs', 'meanMs'] as const;
    const numbers: Record<(typeof numericFields)[number], number> = {
      minMs: 0,
      maxMs: 0,
      meanMs: 0,
    };
    for (const field of numericFields) {
      const value = readOwnDataField(perfEntry, field, label);
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new RangeError(`${label}.${field} must be a non-negative finite number`);
      }
      numbers[field] = value;
    }
    if (numbers.minMs > numbers.maxMs) {
      throw new RangeError(`${label}.minMs cannot exceed maxMs`);
    }
    if (numbers.meanMs < numbers.minMs || numbers.meanMs > numbers.maxMs) {
      throw new RangeError(`${label}.meanMs must be between minMs and maxMs`);
    }
  }
  if (!Array.isArray(eventLogValue)) throw new RangeError('devtools snapshot.eventLog must be an array');
  const seenEventSeqs = new Set<number>();
  let lastEventSeq = 0;
  for (let index = 0; index < eventLogValue.length; index += 1) {
    const label = `devtools snapshot.eventLog[${index}]`;
    assertEventLogEntryShape(eventLogValue[index], label);
    const seq = readOwnDataField(eventLogValue[index] as object, 'seq', label) as number;
    if (seenEventSeqs.has(seq)) {
      throw new RangeError(`devtools snapshot.eventLog contains duplicate seq ${String(seq)}`);
    }
    if (seq <= lastEventSeq) {
      throw new RangeError(`devtools snapshot.eventLog seq ${seq} must be strictly increasing`);
    }
    seenEventSeqs.add(seq);
    lastEventSeq = seq;
  }
  if (globalValue === null || typeof globalValue !== 'object' || Array.isArray(globalValue)) {
    throw new RangeError('devtools snapshot.global must be an object');
  }
  if (!Array.isArray(zonesValue)) throw new RangeError('devtools snapshot.zones must be an array');
  assertZoneReportShape(globalValue, 'devtools snapshot.global');
  if (readOwnDataField(globalValue, 'zone', 'devtools snapshot.global') !== '*') {
    throw new RangeError('devtools snapshot.global.zone must be "*"');
  }
  const seenZoneNames = new Set<string>();
  const summedCounts: Record<string, number> = {};
  for (const field of COUNT_FIELDS) summedCounts[field] = 0;
  let zonesEverInteracted = false;
  for (let index = 0; index < zonesValue.length; index += 1) {
    const label = `devtools snapshot.zones[${index}]`;
    assertZoneReportShape(zonesValue[index], label);
    const zoneName = readOwnDataField(zonesValue[index], 'zone', label);
    if (typeof zoneName !== 'string' || zoneName.trim() === '' || zoneName.trim() === '*') {
      throw new RangeError(`${label}.zone must be a non-empty string and not "*"`);
    }
    if (seenZoneNames.has(zoneName)) {
      throw new RangeError(`devtools snapshot.zones contains duplicate zone "${zoneName}"`);
    }
    seenZoneNames.add(zoneName);
    const zoneCounts = readOwnDataField(zonesValue[index] as object, 'counts', label) as Record<
      string,
      unknown
    >;
    for (const field of COUNT_FIELDS) {
      summedCounts[field] = summedCounts[field]! + (readOwnDataField(zoneCounts, field, label) as number);
    }
    if (readOwnDataField(zonesValue[index] as object, 'everInteracted', label) === true) {
      zonesEverInteracted = true;
    }
  }
  const globalCounts = readOwnDataField(globalValue, 'counts', 'devtools snapshot.global') as Record<
    string,
    unknown
  >;
  for (const field of COUNT_FIELDS) {
    if (readOwnDataField(globalCounts, field, 'devtools snapshot.global') !== summedCounts[field]) {
      throw new RangeError(
        `devtools snapshot.global.counts.${field} must equal the sum of zone counts`,
      );
    }
  }
  if (readOwnDataField(globalValue, 'everInteracted', 'devtools snapshot.global') !== zonesEverInteracted) {
    throw new RangeError('devtools snapshot.global.everInteracted must equal whether any zone interacted');
  }
  const eventLog = eventLogValue as readonly EventLogEntry[];
  const global = globalValue as ZoneReport;
  const zones = zonesValue as readonly ZoneReport[];
  const rawSurface = readOwnField(props, 'surface', 'devtools props', listedKeys);
  let surface: SnapshotSurface | null = null;
  if (rawSurface.present && rawSurface.value !== undefined && rawSurface.value !== null) {
    surface = snapshotSurface(rawSurface.value);
  }
  const rawLimit = readOwnField(props, 'eventLimit', 'devtools props', listedKeys);
  let eventLimit: number | undefined;
  if (rawLimit.present && rawLimit.value !== undefined) {
    if (typeof rawLimit.value !== 'number') throw new RangeError('devtools props.eventLimit must be a number');
    eventLimit = rawLimit.value;
  }
  return { snapshot: { eventLog, global, zones }, surface, eventLimit };
}

export function DevtoolsPanel(props: DevtoolsPanelProps): ReactElement {
  const safe = snapshotPanelProps(props);
  const bounded = eventWindow(safe.snapshot.eventLog, safe.eventLimit);
  // 最新在前（devtools 惯例；eventLog 存储序为最旧在前）
  const recent = [...bounded].reverse();
  return (
    <section data-genui-devtools="">
      <h2>Devtools — session metrics</h2>
      {safe.surface !== null ? <SurfaceLine surface={safe.surface} /> : null}
      <ReportBlock report={safe.snapshot.global} testPrefix="devtools" />
      {safe.snapshot.zones.map((zone) => (
        <ReportBlock key={zone.zone} report={zone} testPrefix={`devtools-zone-${zone.zone}`} />
      ))}
      <ol data-testid="devtools-events">
        {recent.map((entry) => (
          <li key={entry.seq} data-testid={`devtools-event-${entry.seq}`}>
            {eventLine(entry)}
          </li>
        ))}
      </ol>
    </section>
  );
}

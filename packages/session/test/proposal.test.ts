import type { GateResult, TraceEntry } from '@genui/gate';
import type { VerdictAction } from '@genui/gate';
import { specHash } from '@genui/ir';
import type { IRNode, JsonObject } from '@genui/ir';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ArbitrationRequest, ConfirmationPolicy } from '../src/arbitration';
import { ProposalSession } from '../src/proposal';
import type {
  AbortResult,
  AbortToken,
  CommitResult,
  CommittedProposal,
  RevertResult,
  SessionEvent,
  StageResult,
  StagedProposal,
} from '../src/types';

const POLICIES: ConfirmationPolicy[] = ['user-confirm', 'auto', 'never'];

function node(
  id: string,
  type: string,
  props: JsonObject = {},
  slots: Record<string, IRNode[]> = {},
): IRNode {
  return { id, type, props, slots };
}

function mkGate(ir: IRNode, verdict: VerdictAction, trace: GateResult['trace'] = []): GateResult {
  return { ir, verdict, trace };
}

const T1 = node('t1', 'Column', { v: 1 }, { default: [node('t1a', 'Text', { c: 'x' })] });
const T2 = node('t2', 'Column', { v: 2 }, { default: [node('t2a', 'Text', { c: 'y' })] });
const T3 = node('t3', 'Stack', { v: 3 }, { footer: [node('t3a', 'Text')] });

class SpyToken implements AbortToken {
  abortedCount = 0;
  abort(): void {
    this.abortedCount += 1;
  }
}

/** 收集事件并保留插入序（onEvent 在状态落定后回调） */
function newSession(ringSize?: number): { session: ProposalSession; events: SessionEvent[] } {
  const events: SessionEvent[] = [];
  const session = new ProposalSession({
    ...(ringSize === undefined ? {} : { ringSize }),
    onEvent: (event) => events.push(event),
  });
  return { session, events };
}

describe('constructor', () => {
  it('accepts positive integer ringSize and defaults to 20', () => {
    expect(() => new ProposalSession()).not.toThrow();
    expect(() => new ProposalSession({ ringSize: 1 })).not.toThrow();
  });

  it('rejects non-positive, fractional, NaN ringSize', () => {
    expect(() => new ProposalSession({ ringSize: 0 })).toThrow(RangeError);
    expect(() => new ProposalSession({ ringSize: -1 })).toThrow(RangeError);
    expect(() => new ProposalSession({ ringSize: 1.5 })).toThrow(RangeError);
    expect(() => new ProposalSession({ ringSize: Number.NaN })).toThrow(RangeError);
  });

  it('never coerces invalid ringSize values or accepts unsafe integers', () => {
    let reads = 0;
    const hostile: Record<PropertyKey, unknown> = {};
    Object.defineProperty(hostile, 'toString', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('coerced');
      },
    });
    Object.defineProperty(hostile, Symbol.toPrimitive, {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('coerced');
      },
    });
    expect(() => new ProposalSession({ ringSize: hostile as never })).toThrow(RangeError);
    expect(() => new ProposalSession({ ringSize: null as never })).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(() => new ProposalSession({ ringSize: Number.MAX_SAFE_INTEGER + 1 })).toThrow(RangeError);
  });

  it('never coerces invalid verdict or revert steps in errors', () => {
    let reads = 0;
    const hostile: Record<PropertyKey, unknown> = {};
    Object.defineProperty(hostile, 'toString', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('coerced');
      },
    });
    Object.defineProperty(hostile, Symbol.toPrimitive, {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('coerced');
      },
    });
    const session = new ProposalSession();
    expect(() =>
      session.stage('z', { verdict: hostile, ir: T1, trace: [] } as never),
    ).toThrow(RangeError);
    expect(() => session.revert('z', hostile as never)).toThrow(RangeError);
    expect(reads).toBe(0);
  });
});

describe('stage (v2 §9.1/§9.2)', () => {
  it('first stage: deterministic id p1, diff vs null, default arbitration user-confirm', () => {
    const { session, events } = newSession();
    const result = session.stage('sidebar', mkGate(T1, 'pass'), {});
    expect(result.status).toBe('staged');
    expect(result.abortedPreviousId).toBeNull();
    expect(result.proposal).not.toBeNull();
    expect(result.proposal!.id).toBe('p1');
    expect(result.proposal!.seq).toBe(1);
    expect(result.proposal!.zone).toBe('sidebar');
    expect(result.proposal!.verdict).toBe('pass');
    expect(result.proposal!.confirmation).toBe('user-confirm');
    expect(result.proposal!.arbitration.decidedBy).toBe('default');
    expect(result.proposal!.irPrime).toBe(T1);
    expect(result.proposal!.irPrimeHash).toBe(specHash(T1));
    expect(result.proposal!.diff.added).toContain('<root>');
    expect(result.proposal!.diff.removed).toEqual([]);
    expect(session.getStaged('sidebar')?.id).toBe('p1');
    expect(events.map((e) => e.kind)).toEqual(['staged']);
  });

  it('stages a gate tree whose node id is control-only (KAN-673)', () => {
    const controlIdTree = node('\r', 'Column', {}, { default: [node('\t', 'Text')] });
    const { session, events } = newSession();
    const result = session.stage('z', mkGate(controlIdTree, 'pass'));
    expect(result.status).toBe('staged');
    expect(result.proposal!.irPrime).toBe(controlIdTree);
    expect(result.proposal!.diff.added).toEqual(['<root>', '<root>/slots.default[0]']);
    expect(events.map((e) => e.kind)).toEqual(['staged']);
  });

  it('trace = gate trace (原序) + arbitration trace entries（固定求值序进 trace）', () => {
    const { session } = newSession();
    const gateEntry: GateResult['trace'][number] = {
      ruleId: 'whitelist.text',
      severity: 'info',
      action: 'pass',
      nodePath: '<root>',
      message: 'surface "Text" whitelisted',
    };
    const result = session.stage('z', mkGate(T1, 'transform', [gateEntry]), { agentRequest: 'never' });
    const trace = result.proposal!.trace;
    expect(trace[0]).toEqual(gateEntry);
    expect(trace[1]).toMatchObject({ ruleId: 'arbitration.user-lock' });
    expect(trace[2]).toMatchObject({ ruleId: 'arbitration.user-preference' });
    expect(trace[3]).toMatchObject({ ruleId: 'arbitration.platform-policy' });
    expect(trace[4]).toMatchObject({ ruleId: 'arbitration.agent-proposal', action: 'pass' });
    expect(trace[4]!.message).toContain('"z"');
    expect(trace).toHaveLength(5);
  });

  it('rejects shadow trace entries with illegal severity/shadowAction pairs (KAN-469)', () => {
    const badEntries: unknown[] = [
      { ruleId: 'r', severity: 'info', action: 'pass', shadowAction: 'block', nodePath: '<root>', message: 'm' },
      { ruleId: 'r', severity: 'info', action: 'pass', shadowAction: 'transform', nodePath: '<root>', message: 'm' },
      { ruleId: 'r', severity: 'warn', action: 'pass', shadowAction: 'block', nodePath: '<root>', message: 'm' },
      { ruleId: 'r', severity: 'critical', action: 'pass', shadowAction: 'pass', nodePath: '<root>', message: 'm' },
    ];
    for (const entry of badEntries) {
      const { session, events } = newSession();
      expect(() => session.stage('z', mkGate(T1, 'pass', [entry as never]))).toThrow(
        /severity\/shadowAction combination is not legal/,
      );
      expect(session.getZones()).toEqual([]);
      expect(session.getStaged('z')).toBeNull();
      expect(events).toEqual([]);
    }
    const legal = {
      ruleId: 'r',
      severity: 'error',
      action: 'pass',
      shadowAction: 'block',
      nodePath: '<root>',
      message: 'm',
    } as unknown as TraceEntry;
    const result = new ProposalSession().stage('z', mkGate(T1, 'pass', [legal]));
    expect(result.status).toBe('staged');
    expect(result.proposal!.trace[0]).toMatchObject({
      ruleId: 'r',
      severity: 'error',
      action: 'pass',
      shadowAction: 'block',
    });
  });

  it('gate block verdict → denied-blocked, nothing staged, seq not consumed', () => {
    const { session, events } = newSession();
    const denied = session.stage('z', mkGate(T1, 'block'), {});
    expect(denied.status).toBe('denied-blocked');
    expect(denied.proposal).toBeNull();
    expect(session.getStaged('z')).toBeNull();
    expect(events.map((e) => e.kind)).toEqual(['stage-denied']);
    const next = session.stage('z', mkGate(T1, 'pass'), {});
    expect(next.proposal!.id).toBe('p1');
  });

  it('zone locked → denied-user-lock（优先于 gate block）', () => {
    const { session, events } = newSession();
    session.lockZone('z');
    const denied = session.stage('z', mkGate(T1, 'block'), {});
    expect(denied.status).toBe('denied-user-lock');
    expect(denied.arbitration.allowed).toBe(false);
    expect(session.getStaged('z')).toBeNull();
    expect(events.map((e) => e.kind)).toEqual(['zone-locked', 'stage-denied']);
  });

  it('hostile request.userLock is ignored: session lock state is authoritative', () => {
    const { session } = newSession();
    session.lockZone('z');
    const hostile: ArbitrationRequest = { agentRequest: 'never' };
    Object.assign(hostile, { userLock: false });
    expect(session.stage('z', mkGate(T1, 'pass'), hostile).status).toBe('denied-user-lock');
  });

  it('stage snapshots arbitration requests via own data descriptors without running getters', () => {
    const { session, events } = newSession();
    let reads = 0;
    const accessorRequest: Record<string, unknown> = { agentRequest: 'auto' };
    Object.defineProperty(accessorRequest, 'userPreference', {
      enumerable: true,
      get() {
        reads += 1;
        return 'never';
      },
    });
    expect(() =>
      session.stage('z', mkGate(T1, 'pass'), accessorRequest as unknown as ArbitrationRequest),
    ).toThrow(RangeError);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);

    const ignoredLockAccessor: Record<string, unknown> = { agentRequest: 'auto' };
    Object.defineProperty(ignoredLockAccessor, 'userLock', {
      enumerable: true,
      get() {
        reads += 1;
        return true;
      },
    });
    const staged = session.stage('z', mkGate(T1, 'pass'), ignoredLockAccessor as unknown as ArbitrationRequest);
    expect(staged.status).toBe('staged');
    expect(reads).toBe(0);
  });

  it('rejects listed arbitration request keys whose descriptor vanishes instead of falling back to auto-commit', () => {
    const { session, events } = newSession();
    const listedButVanishing = new Proxy(
      { userPreference: 'user-confirm', platformPolicy: 'auto' },
      {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === 'userPreference' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      },
    );
    expect(() =>
      session.stage('z', mkGate(T1, 'pass'), listedButVanishing as unknown as ArbitrationRequest),
    ).toThrow(/arbitration request\.userPreference must be an own data property/);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
  });

  it('rejects listed trace fields whose descriptors vanish in optional or before snapshots', () => {
    const { session, events } = newSession();
    const shadowEntry = new Proxy(
      {
        ruleId: 'p',
        severity: 'info',
        action: 'pass',
        nodePath: '<root>',
        message: 'm',
        shadowAction: 'block',
      },
      {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === 'shadowAction' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      },
    );
    expect(() =>
      session.stage('z', mkGate(T1, 'pass', [shadowEntry] as unknown as GateResult['trace']), {
        platformPolicy: 'auto',
      }),
    ).toThrow(/gateResult\.trace\[0\]\.shadowAction must be an own data property/);

    const before = new Proxy(
      { text: 'before' },
      {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === 'text' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      },
    );
    expect(() =>
      session.stage(
        'z',
        mkGate(T1, 'pass', [
          {
            ruleId: 'p',
            severity: 'info',
            action: 'pass',
            nodePath: '<root>',
            message: 'm',
            before: before as unknown as JsonObject,
          },
        ]),
        { platformPolicy: 'auto' },
      ),
    ).toThrow(/gateResult\.trace\[0\]\.before\.text must be an own data property/);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
  });

  it('rejects unknown arbitration request keys instead of silently dropping host intent', () => {
    const { session, events } = newSession();
    const hostile = { agentRequest: 'auto', userPrefernce: 'never' } as unknown as ArbitrationRequest;
    expect(() => session.stage('z', mkGate(T1, 'pass'), hostile)).toThrow(/unknown key "userPrefernce"/);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
    // userLock stays tolerated-but-ignored: session lock state is authoritative.
    expect(session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' }).status).toBe('staged');
  });

  it('rejects null, primitive, and array arbitration requests instead of defaulting', () => {
    const { session, events } = newSession();
    for (const request of [null, 0, 42, 'auto', true, [], Symbol('request')]) {
      expect(
        () => session.stage('z', mkGate(T1, 'pass'), request as unknown as ArbitrationRequest),
        String(request),
      ).toThrow(RangeError);
      expect(session.getStaged('z')).toBeNull();
    }
    expect(events).toEqual([]);
    expect(session.stage('z', mkGate(T1, 'pass')).status).toBe('staged');
  });

  it('rejects non-plain arbitration requests instead of silently dropping inherited preferences', () => {
    const { session, events } = newSession();
    const inherited = Object.create({ userPreference: 'auto' }) as ArbitrationRequest;
    expect(() => session.stage('z', mkGate(T1, 'pass'), inherited)).toThrow(
      /arbitration request must be a plain object/,
    );
    const date = Object.assign(new Date(), { userPreference: 'auto' });
    expect(() => session.stage('z', mkGate(T1, 'pass'), date as never)).toThrow(
      /arbitration request must be a plain object/,
    );
    const hostileProto = new Proxy(
      {},
      {
        getPrototypeOf(): never {
          throw new Error('proto trap');
        },
      },
    );
    expect(() => session.stage('z', mkGate(T1, 'pass'), hostileProto as never)).toThrow(
      /arbitration request must be an object/,
    );
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
    const nullProto = Object.assign(Object.create(null), { userPreference: 'auto' });
    const staged = session.stage('z', mkGate(T1, 'pass'), nullProto as never);
    expect(staged.status).toBe('staged');
    expect(staged.status === 'staged' ? staged.arbitration.confirmation : null).toBe('auto');
  });

  it('同一 zone 至多一个 staged：新 stage 使旧 staged aborted（superseded-by-newer）', () => {
    const { session, events } = newSession();
    const first = session.stage('z', mkGate(T1, 'pass'), {});
    const second = session.stage('z', mkGate(T2, 'pass'), {});
    expect(second.abortedPreviousId).toBe(first.proposal!.id);
    expect(session.getStaged('z')?.id).toBe(second.proposal!.id);
    expect(events.map((e) => e.kind)).toEqual(['staged', 'staged-aborted', 'staged']);
    expect(events[1]).toMatchObject({ reason: 'superseded-by-newer', proposalId: first.proposal!.id });
  });

  it('observers throwing on staged-aborted leave no stale staged and do not consume a proposal id', () => {
    const events: SessionEvent[] = [];
    let throwOnAbort = true;
    const session = new ProposalSession({
      onEvent: (event) => {
        events.push(event);
        if (event.kind === 'staged-aborted' && throwOnAbort) {
          throwOnAbort = false;
          throw new Error('observer blew up');
        }
      },
    });
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    expect(() => session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' })).toThrow('observer blew up');
    expect(events.map((e) => e.kind)).toEqual(['staged', 'staged-aborted']);
    expect(session.getStaged('z')).toBeNull();
    const retried = session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    expect(retried.status).toBe('staged');
    expect(retried.proposal?.id).toBe('p2');
    expect(retried.abortedPreviousId).toBeNull();
    expect(events.map((e) => e.kind)).toEqual(['staged', 'staged-aborted', 'staged']);
  });

  it('跨 zone 独立，seq 全局单调', () => {
    const { session } = newSession();
    const a = session.stage('a', mkGate(T1, 'pass'), {});
    const b = session.stage('b', mkGate(T2, 'pass'), {});
    expect(a.proposal!.id).toBe('p1');
    expect(b.proposal!.id).toBe('p2');
    expect(session.getStaged('a')?.id).toBe('p1');
    expect(session.getStaged('b')?.id).toBe('p2');
  });

  it('diff 基线 = stage 时的 applied 状态；仲裁请求透传（userPreference 优先于 agentRequest）', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    session.commit('z', { confirmed: true });
    const second = session.stage('z', mkGate(T2, 'pass'), { userPreference: 'auto', agentRequest: 'never' });
    expect(second.proposal!.confirmation).toBe('auto');
    expect(second.proposal!.arbitration.decidedBy).toBe('user-preference');
    expect(second.proposal!.diff.changed).toContain('<root>');
    expect(second.proposal!.diff.added).toEqual([]);
  });

  it('invalid gate verdict fails closed before any state/event mutation', () => {
    const { session, events } = newSession();
    const bad = { ...mkGate(T1, 'pass'), verdict: 'REQUIRE_APPROVAL' } as unknown as GateResult;
    expect(() => session.stage('z', bad, { agentRequest: 'auto' })).toThrow(RangeError);
    expect(() => session.stage('z', null as unknown as GateResult, { agentRequest: 'auto' })).toThrow(RangeError);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
    expect(session.getHistory('z')).toEqual([]);
    expect(session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' }).status).toBe('staged');
  });

  it('rejects invalid verdict before lock short-circuit and does not register zones on rejected stages (KAN-466)', () => {
    const { session, events } = newSession();
    const badVerdict = { ...mkGate(T1, 'pass'), verdict: 'typo' } as unknown as GateResult;
    const badIr = { verdict: 'pass', ir: null, trace: [] } as unknown as GateResult;
    const badTrace = {
      verdict: 'pass',
      ir: T1,
      trace: [{ ruleId: 'r', severity: 'info', action: 'pass', nodePath: '<root>', message: 'x', bogus: 1 }],
    } as unknown as GateResult;
    expect(() => session.stage('ghost', badVerdict)).toThrow(/verdict/);
    expect(() => session.stage('ghost', badIr)).toThrow(RangeError);
    expect(() => session.stage('ghost', badTrace)).toThrow(/unknown key "bogus"/);
    expect(session.getZones()).toEqual([]);
    expect(events).toEqual([]);

    const locked = newSession();
    locked.session.lockZone('z');
    expect(() => locked.session.stage('z', badVerdict, { agentRequest: 'auto' })).toThrow(/verdict/);
    expect(locked.events.map((e) => e.kind)).toEqual(['zone-locked']);
    // Valid block while locked must still keep user-lock priority.
    expect(locked.session.stage('z', mkGate(T1, 'block'), {}).status).toBe('denied-user-lock');
    expect(locked.events.map((e) => e.kind)).toEqual(['zone-locked', 'stage-denied']);
  });

  it('rejects trace entries with a blank ruleId before mutating session state', () => {
    for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      const { session, events } = newSession();
      const gateResult = {
        ir: T1,
        verdict: 'pass',
        trace: [{ ruleId: blank, severity: 'info', action: 'pass', nodePath: '<root>', message: 'x' }],
      } as GateResult;
      expect(() => session.stage('z', gateResult, { agentRequest: 'auto' }), JSON.stringify(blank)).toThrow(
        'gateResult.trace[0].ruleId must be a non-empty string',
      );
      expect(session.getStaged('z')).toBeNull();
      expect(session.getZones()).toEqual([]);
      expect(events).toEqual([]);
    }
    // Empty nodePath/message remain legal trace values for host evaluator diagnostics.
    const { session } = newSession();
    const staged = session.stage(
      'z',
      { ir: T1, verdict: 'pass', trace: [{ ruleId: 'r', severity: 'info', action: 'pass', nodePath: '', message: '' }] },
      { agentRequest: 'auto' },
    );
    expect(staged.status).toBe('staged');
  });

  it('rejects array-backed and unknown-key gate results before any state/event mutation', () => {
    const { session, events } = newSession();
    const arrayGate = Object.assign([], mkGate(T1, 'pass')) as unknown as GateResult;
    const extraGate = { ...mkGate(T1, 'pass'), confidence: 0.9 } as unknown as GateResult;
    for (const bad of [arrayGate, extraGate]) {
      expect(() => session.stage('z', bad, { agentRequest: 'auto' })).toThrow(RangeError);
      expect(session.getStaged('z')).toBeNull();
      expect(events).toEqual([]);
    }
    expect(session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' }).status).toBe('staged');
  });

  it('reads gate result fields via own data descriptors without running getters', () => {
    const { session, events } = newSession();
    let reads = 0;

    const accessorVerdict: Record<string, unknown> = { ir: T1, trace: [] };
    Object.defineProperty(accessorVerdict, 'verdict', {
      enumerable: true,
      get() {
        reads += 1;
        return 'pass';
      },
    });
    expect(() => session.stage('z', accessorVerdict as unknown as GateResult, { agentRequest: 'auto' })).toThrow(
      RangeError,
    );

    const accessorTrace: Record<string, unknown> = { ir: T1, verdict: 'pass' };
    Object.defineProperty(accessorTrace, 'trace', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    expect(() => session.stage('z', accessorTrace as unknown as GateResult, { agentRequest: 'auto' })).toThrow(
      RangeError,
    );

    const traceEntries: unknown[] = [];
    Object.defineProperty(traceEntries, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return { ruleId: 'r', severity: 'info', action: 'pass', nodePath: '<root>', message: 'x' };
      },
    });
    const entryAccessorGate = { ir: T1, verdict: 'pass', trace: traceEntries };
    expect(() => session.stage('z', entryAccessorGate as unknown as GateResult, { agentRequest: 'auto' })).toThrow(
      RangeError,
    );

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => session.stage('z', revoked as unknown as GateResult, { agentRequest: 'auto' })).toThrow(
      RangeError,
    );
    expect(reads).toBe(0);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
  });

  it('validates trace entry fields via own data descriptors without invoking getters', () => {
    const { session, events } = newSession();
    let reads = 0;
    const entry: Record<string, unknown> = {
      ruleId: 'r',
      severity: 'info',
      action: 'pass',
      nodePath: '<root>',
      message: 'x',
    };
    Object.defineProperty(entry, 'ruleId', {
      enumerable: true,
      get() {
        reads += 1;
        return 'r';
      },
    });
    const hostileGate = { ir: T1, verdict: 'pass', trace: [entry] } as unknown as GateResult;
    expect(() => session.stage('z', hostileGate, { agentRequest: 'auto' })).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);

    const validGate = mkGate(T1, 'pass');
    validGate.trace = [
      { ruleId: 'r', severity: 'info', action: 'pass', nodePath: '<root>', message: 'x' },
    ];
    const staged = session.stage('z', validGate, { agentRequest: 'auto' });
    expect(staged.status).toBe('staged');
    expect(staged.proposal!.trace[0]).toEqual({
      ruleId: 'r',
      severity: 'info',
      action: 'pass',
      nodePath: '<root>',
      message: 'x',
    });
  });

  it('snapshots trace entry objects and nested before/after values at stage', () => {
    const { session } = newSession();
    const before = { nested: { label: 'original' } };
    const after = { list: [1, 2] };
    const entry: TraceEntry = {
      ruleId: 'r1',
      severity: 'warn',
      action: 'pass',
      nodePath: '<root>',
      message: 'ok',
      before,
      after,
    };
    const gateResult: GateResult = { ir: T1, verdict: 'pass', trace: [entry] };
    const staged = session.stage('z', gateResult, { agentRequest: 'auto' });
    expect(staged.status).toBe('staged');
    entry.ruleId = 'forged';
    entry.action = 'block';
    before.nested.label = 'mutated';
    after.list.push(3);
    const current = session.getStaged('z')!;
    expect(current.trace[0]).not.toBe(entry);
    expect(current.trace[0]).toEqual({
      ruleId: 'r1',
      severity: 'warn',
      action: 'pass',
      nodePath: '<root>',
      message: 'ok',
      before: { nested: { label: 'original' } },
      after: { list: [1, 2] },
    });
  });

  it('freezes staged and committed trace evidence against post-stage mutation', () => {
    const { session } = newSession();
    const gateResult: GateResult = {
      ir: T1,
      verdict: 'pass',
      trace: [
        {
          ruleId: 'r1',
          severity: 'warn',
          action: 'pass',
          nodePath: '<root>',
          message: 'ok',
          before: { nested: { label: 'original' } },
        },
      ],
    };
    expect(session.stage('z', gateResult, { agentRequest: 'auto' }).status).toBe('staged');
    const current = session.getStaged('z')!;
    expect(Object.isFrozen(current.trace)).toBe(true);
    expect(Object.isFrozen(current.trace[0])).toBe(true);
    expect(Object.isFrozen(current.trace[0]!.before)).toBe(true);
    expect(() => {
      (current.trace[0] as unknown as { ruleId: string }).ruleId = 'forged';
    }).toThrow(TypeError);
    expect(() => {
      ((current.trace[0] as unknown as { before: { nested: { label: string } } }).before.nested).label =
        'mutated';
    }).toThrow(TypeError);
    expect(() => {
      (current.trace as unknown as TraceEntry[]).push({
        ruleId: 'forged.block',
        severity: 'critical',
        action: 'block',
        nodePath: '<root>',
        message: 'injected evidence',
      });
    }).toThrow(TypeError);
    const committed = session.commit('z', { confirmed: true });
    expect(committed.status).toBe('committed');
    const applied = session.getApplied('z')!;
    expect(Object.isFrozen(applied.trace)).toBe(true);
    expect(applied.trace[0]).toMatchObject({
      ruleId: 'r1',
      action: 'pass',
      before: { nested: { label: 'original' } },
    });
    expect(applied.trace.some((entry) => entry.ruleId === 'forged.block')).toBe(false);
    expect(Object.isFrozen(session.getHistory('z')[0]!.trace[0])).toBe(true);
  });

  it('freezes arbitration result and rationale trace evidence on staged proposals', () => {
    const { session } = newSession();
    const staged = session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    expect(staged.status).toBe('staged');
    const arbitration = session.getStaged('z')!.arbitration;
    expect(Object.isFrozen(arbitration)).toBe(true);
    expect(Object.isFrozen(arbitration.trace)).toBe(true);
    expect(Object.isFrozen(arbitration.trace[0])).toBe(true);
    expect(() => {
      (arbitration as unknown as { confirmation: ConfirmationPolicy }).confirmation = 'never';
    }).toThrow(TypeError);
    expect(() => {
      (arbitration as unknown as { decidedBy: string }).decidedBy = 'user-lock';
    }).toThrow(TypeError);
    expect(() => {
      ((arbitration.trace[0] as unknown as { detail: string }).detail) = 'forged rationale';
    }).toThrow(TypeError);
    expect(() => {
      (arbitration.trace as unknown as { level: string; outcome: string; detail: string }[]).push({
        level: 'default',
        outcome: 'deny',
        detail: 'injected',
      });
    }).toThrow(TypeError);
    const committed = session.commit('z', { confirmed: true });
    expect(committed.status).toBe('committed');
    const appliedArbitration = session.getApplied('z')!.arbitration;
    expect(appliedArbitration.confirmation).toBe('auto');
    expect(appliedArbitration.decidedBy).toBe('agent-proposal');
    expect(appliedArbitration.trace).toHaveLength(4);
    expect(appliedArbitration.trace.some((entry) => entry.detail === 'injected')).toBe(false);
  });

  it('rejects gateResult.trace arrays carrying extra own named or symbol properties', () => {
    const entry = {
      ruleId: 'r',
      severity: 'info' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'x',
    };
    const decorate = (array: unknown[], kind: 'named' | 'symbol', enumerable = true): void => {
      if (kind === 'named') {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      } else {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      }
    };
    for (const kind of ['named', 'symbol'] as const) {
      for (const enumerable of kind === 'named' ? [true, false] : [true]) {
        const { session, events } = newSession();
        const trace = [entry];
        decorate(trace, kind, enumerable);
        const gateResult = { ir: T1, verdict: 'pass', trace } as unknown as GateResult;
        expect(() => session.stage('z', gateResult, { agentRequest: 'auto' })).toThrow(RangeError);
        expect(session.getStaged('z')).toBeNull();
        expect(events).toEqual([]);
      }
    }
    const { session } = newSession();
    expect(session.stage('z', mkGate(T1, 'pass', [entry]), { agentRequest: 'auto' }).status).toBe('staged');
  });

  it('rejects sparse trace and nested snapshot arrays without scanning indices', () => {
    const entry = {
      ruleId: 'r',
      severity: 'info' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'x',
    };
    const makeFakeArray = (length: number): { fake: unknown[]; descriptorCalls: () => number } => {
      let calls = 0;
      const target = new Array(length);
      const fake = new Proxy(target, {
        ownKeys() {
          return ['length'];
        },
        getOwnPropertyDescriptor(t, prop) {
          if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
          if (typeof prop === 'string' && /^\d+$/.test(prop)) {
            calls += 1;
            return {
              value: entry,
              writable: true,
              enumerable: true,
              configurable: true,
            };
          }
          return undefined;
        },
      });
      return { fake, descriptorCalls: () => calls };
    };
    const traceProbe = makeFakeArray(20_000);
    const { session, events } = newSession();
    const gateResult = { ir: T1, verdict: 'pass', trace: traceProbe.fake } as unknown as GateResult;
    expect(() => session.stage('z', gateResult, { agentRequest: 'auto' })).toThrow(/must not be sparse/);
    expect(traceProbe.descriptorCalls()).toBe(0);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);

    const nestedProbe = makeFakeArray(20_000);
    const nestedEntry = { ...entry, before: nestedProbe.fake };
    const { session: nestedSession } = newSession();
    expect(() =>
      nestedSession.stage('z', mkGate(T1, 'pass', [nestedEntry as never]), { agentRequest: 'auto' }),
    ).toThrow(/must be a JSON value|must not be sparse/);
    expect(nestedProbe.descriptorCalls()).toBe(0);
    const { session: plainSession } = newSession();
    expect(() =>
      plainSession.stage('z', mkGate(T1, 'pass', new Array(2) as never), { agentRequest: 'auto' }),
    ).toThrow(/must not be sparse/);
    expect(plainSession.getStaged('z')).toBeNull();
  });

  it('snapshots stateful trace before/after once and rejects non-JSON values', () => {
    const first = { ok: 1 };
    const second = { bad: () => 1 };
    let ownKeysCalls = 0;
    const stateful = new Proxy(first, {
      ownKeys() {
        ownKeysCalls += 1;
        return Reflect.ownKeys(ownKeysCalls <= 1 ? first : second);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 1 ? target : second, key);
      },
    });
    const entry = {
      ruleId: 'r',
      severity: 'info' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'x',
      before: stateful,
    };
    const { session } = newSession();
    const result = session.stage('z', mkGate(T1, 'pass', [entry as never]), { agentRequest: 'auto' });
    expect(result.status).toBe('staged');
    const before = session.getStaged('z')!.trace[0]!.before;
    expect(before).toEqual({ ok: 1 });
    expect(Object.keys(before as object)).toEqual(['ok']);
    expect(ownKeysCalls).toBe(1);

    const { session: direct } = newSession();
    expect(() =>
      direct.stage(
        'z',
        mkGate(T1, 'pass', [{ ...entry, before: { bad: () => 1 } } as never]),
        { agentRequest: 'auto' },
      ),
    ).toThrow(/must be a JSON value/);
  });

  it('preserves hidden non-enumerable trace JSON data fields and rejects hidden accessors unrun', () => {
    const entry = {
      ruleId: 'r',
      severity: 'info' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'x',
    };
    const hiddenData: Record<string, unknown> = { visible: 1 };
    Object.defineProperty(hiddenData, 'secret', {
      value: 'hidden',
      enumerable: false,
      configurable: true,
    });
    const { session } = newSession();
    const staged = session.stage(
      'z',
      mkGate(T1, 'pass', [{ ...entry, before: hiddenData } as never]),
      { agentRequest: 'auto' },
    );
    expect(staged.status).toBe('staged');
    const before = session.getStaged('z')!.trace[0]!.before as Record<string, unknown>;
    expect(before).toEqual({ visible: 1, secret: 'hidden' });
    expect(Object.keys(before)).toEqual(['visible', 'secret']);

    let getterCalls = 0;
    const hiddenAccessor: Record<string, unknown> = { visible: 2 };
    Object.defineProperty(hiddenAccessor, 'toJSON', {
      enumerable: false,
      configurable: true,
      get() {
        getterCalls += 1;
        return () => 'forged';
      },
    });
    const { session: accessorSession, events } = newSession();
    expect(() =>
      accessorSession.stage(
        'z',
        mkGate(T1, 'pass', [{ ...entry, after: hiddenAccessor } as never]),
        { agentRequest: 'auto' },
      ),
    ).toThrow(/gateResult\.trace\[0\]\.after\.toJSON must be an own data property/);
    expect(getterCalls).toBe(0);
    expect(accessorSession.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
  });

  it('rejects hidden non-enumerable IR fields that specHash would omit from irPrimeHash', () => {
    const props: Record<string, unknown> = { v: 1 };
    Object.defineProperty(props, 'secret', { value: 'hidden', enumerable: false, configurable: true });
    const hiddenPropNode = { ...T1, props } as unknown as IRNode;
    const { session, events } = newSession();
    expect(() => session.stage('z', mkGate(hiddenPropNode, 'pass'), { agentRequest: 'auto' })).toThrow(
      /gateResult\.ir\.props\.secret must not be non-enumerable/,
    );
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);

    const slots: Record<string, unknown> = { default: [node('hidden-child', 'Text', { c: 'h' })] };
    Object.defineProperty(slots, 'hiddenSlot', { value: [], enumerable: false, configurable: true });
    const hiddenSlotNode = { ...T1, slots } as unknown as IRNode;
    const { session: slotSession } = newSession();
    expect(() => slotSession.stage('z', mkGate(hiddenSlotNode, 'pass'), { agentRequest: 'auto' })).toThrow(
      /gateResult\.ir\.slots\.hiddenSlot must not be non-enumerable/,
    );
    expect(session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' }).status).toBe('staged');
  });

  it('rejects non-plain gate results, trace entries, and trace JSON objects instead of coercing to empty', () => {
    const baseEntry = {
      ruleId: 'r',
      severity: 'info' as const,
      action: 'pass' as const,
      nodePath: '<root>',
      message: 'm',
    };
    const { session } = newSession();
    expect(() =>
      session.stage('z', mkGate(T1, 'pass', [{ ...baseEntry, before: new Date() } as never]), {}),
    ).toThrow(/gateResult\.trace\[0\]\.before must be a JSON value/);
    expect(() =>
      session.stage('z', mkGate(T1, 'pass', [{ ...baseEntry, after: { nested: new Date() } } as never]), {}),
    ).toThrow(/gateResult\.trace\[0\]\.after\.nested must be a JSON value/);
    expect(() => session.stage('z', new Date() as never, {})).toThrow(/gateResult must be a plain object/);
    const hostileGateProto = new Proxy(
      { ...mkGate(T1, 'pass') },
      {
        getPrototypeOf(): never {
          throw new Error('gate proto trap');
        },
      },
    );
    expect(() => session.stage('z', hostileGateProto as never, {})).toThrow(/gateResult is not readable/);

    const customEntry = Object.assign(Object.create({ inherited: 'x' }), baseEntry);
    expect(() => session.stage('z', mkGate(T1, 'pass', [customEntry as never]), {})).toThrow(
      /gateResult\.trace\[0\] must be a plain object/,
    );
    const hostileEntryProto = new Proxy(
      { ...baseEntry },
      {
        getPrototypeOf(): never {
          throw new Error('entry proto trap');
        },
      },
    );
    expect(() => session.stage('z', mkGate(T1, 'pass', [hostileEntryProto as never]), {})).toThrow(
      /gateResult\.trace\[0\] is not readable/,
    );
    const inheritedGate = Object.assign(Object.create({ extra: true }), mkGate(T1, 'pass'));
    expect(() => session.stage('z', inheritedGate as never, {})).toThrow(/gateResult must be a plain object/);
    expect(session.getStaged('z')).toBeNull();

    const nullProtoEntry = Object.assign(Object.create(null), { ...baseEntry, before: { ok: 1 } });
    const nullProtoGate = Object.assign(Object.create(null), {
      ir: T1,
      verdict: 'pass',
      trace: [nullProtoEntry],
    });
    const staged = session.stage('z', nullProtoGate as never, {});
    expect(staged.status).toBe('staged');
    expect(session.getStaged('z')?.trace[0]?.before).toEqual({ ok: 1 });
  });

  it('invalid confirmation policy fails closed before any state/event mutation', () => {
    const { session, events } = newSession();
    expect(() => session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'AUTO' as never })).toThrow(RangeError);
    expect(session.getStaged('z')).toBeNull();
    expect(events).toEqual([]);
    expect(session.getHistory('z')).toEqual([]);
    expect(() => session.stage('z', mkGate(T1, 'pass'), { userPreference: 'auto' })).not.toThrow();
  });
});

describe('commit (v2 §9.1 两阶段提交)', () => {
  it('no staged → no-staged', () => {
    const { session } = newSession();
    expect(session.commit('z')).toEqual({ status: 'no-staged', proposal: null, supersededId: null });
  });

  it('fail-closed：默认 user-confirm 且未 confirmed → confirmation-required，staged 保留', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    const refused = session.commit('z', {});
    expect(refused.status).toBe('confirmation-required');
    expect(session.getStaged('z')).not.toBeNull();
    const committed = session.commit('z', { confirmed: true });
    expect(committed.status).toBe('committed');
  });

  it('confirmation never/auto + verdict pass → 直接放行，无需 confirmed', () => {
    const { session: s1 } = newSession();
    s1.stage('z', mkGate(T1, 'pass'), { agentRequest: 'never' });
    expect(s1.commit('z', {}).status).toBe('committed');
    const { session: s2 } = newSession();
    s2.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    expect(s2.commit('z', {}).status).toBe('committed');
  });

  it('gate verdict requireApproval 时无论仲裁策略如何都必须 confirmed（gate 把门优先）', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'requireApproval'), { agentRequest: 'never' });
    expect(session.commit('z', {}).status).toBe('confirmation-required');
    expect(session.commit('z', { confirmed: true }).status).toBe('committed');
  });

  it('committed 与 staged 消费同一个 IR′ 对象（v2 §9.1 判定标准）', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    const staged = session.getStaged('z');
    const committed = session.commit('z', { focusHint: 'input-42' });
    expect(committed.proposal!.irPrime).toBe(staged!.irPrime);
    expect(committed.proposal!.irPrimeHash).toBe(specHash(committed.proposal!.irPrime));
    expect(committed.proposal!.focusHint).toBe('input-42');
    expect(session.getStaged('z')).toBeNull();
    expect(session.commit('z', {}).status).toBe('no-staged');
  });

  it('staged/committed 顶层冻结：篡改 verdict/confirmation 不能绕过确认把门', () => {
    const { session } = newSession();
    const staged = session.stage('z', mkGate(T1, 'requireApproval'), { agentRequest: 'never' });
    const proposal = staged.proposal!;
    expect(Object.isFrozen(proposal)).toBe(true);
    expect(() => {
      (proposal as unknown as { verdict: VerdictAction }).verdict = 'pass';
    }).toThrow(TypeError);
    expect(() => {
      (proposal as unknown as { confirmation: ConfirmationPolicy }).confirmation = 'never';
    }).toThrow(TypeError);
    expect(session.getStaged('z')!.verdict).toBe('requireApproval');
    expect(session.commit('z', {}).status).toBe('confirmation-required');
    const committed = session.commit('z', { confirmed: true });
    expect(committed.status).toBe('committed');
    expect(Object.isFrozen(committed.proposal)).toBe(true);
    expect(() => {
      (committed.proposal as unknown as { committedSeq: number }).committedSeq = 999;
    }).toThrow(TypeError);
    expect(session.getApplied('z')!.committedSeq).toBe(committed.proposal!.committedSeq);
  });

  it('supersededId 链：首个 commit 为 null，后续指向前一 applied', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    const c1 = session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    const c2 = session.commit('z', {});
    expect(c1.supersededId).toBeNull();
    expect(c2.supersededId).toBe(c1.proposal!.id);
    expect(c2.proposal!.committedSeq).toBeGreaterThan(c2.proposal!.seq);
    expect(session.getApplied('z')?.id).toBe(c2.proposal!.id);
    expect(events.at(-1)).toMatchObject({ kind: 'committed', proposalId: c2.proposal!.id });
  });
});

describe('abort', () => {
  it('no staged → no-staged', () => {
    const { session } = newSession();
    expect(session.abort('z')).toEqual({ status: 'no-staged', abortedId: null });
  });

  it('abort staged → aborted，事件 reason user-abort', () => {
    const { session, events } = newSession();
    const staged = session.stage('z', mkGate(T1, 'pass'), {});
    const aborted = session.abort('z');
    expect(aborted).toEqual({ status: 'aborted', abortedId: staged.proposal!.id });
    expect(session.getStaged('z')).toBeNull();
    expect(events.at(-1)).toMatchObject({ kind: 'staged-aborted', reason: 'user-abort' });
  });
});

describe('revert (v2 §10 回滚)', () => {
  it('无快照 → no-snapshot + revert-failed 事件', () => {
    const { session, events } = newSession();
    const result = session.revert('z');
    expect(result.status).toBe('no-snapshot');
    expect(result.snapshot).toBeNull();
    expect(result.cancelledInflight).toBe(0);
    expect(events.map((e) => e.kind)).toEqual(['revert-failed']);
  });

  it('steps 非法 → RangeError；越界 → no-snapshot', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    expect(() => session.revert('z', 0)).toThrow(RangeError);
    expect(() => session.revert('z', -1)).toThrow(RangeError);
    expect(() => session.revert('z', 1.5)).toThrow(RangeError);
    expect(session.revert('z', 5).status).toBe('no-snapshot');
    // 单次提交后无可回滚快照（首个 commit 之前无状态）
    expect(session.revert('z', 1).status).toBe('no-snapshot');
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    expect(session.revert('z', 1).status).toBe('reverted');
  });

  it('rejects unsafe-integer revert steps at entry without emitting events or touching zones', () => {
    const events: SessionEvent[] = [];
    const session = new ProposalSession({ ringSize: 4, onEvent: (event) => events.push(event) });
    expect(() => session.revert('z', Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(events).toEqual([]);
    expect(session.getZones()).toEqual([]);
  });
  it('恢复到快照：snapshot 与原 committed 同一对象，applied/cursor 正确迁移', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    const c1 = session.commit('z', { focusHint: 'input-1' });
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    const c2 = session.commit('z', { focusHint: 'input-2' });
    expect(session.getRevertDepth('z')).toBe(1);
    const result = session.revert('z');
    expect(result.status).toBe('reverted');
    expect(result.snapshot).toBe(c1.proposal);
    expect(result.snapshot!.focusHint).toBe('input-1');
    expect(result.revertedProposalId).toBe(c2.proposal!.id);
    expect(session.getApplied('z')?.id).toBe(c1.proposal!.id);
    expect(session.getRevertDepth('z')).toBe(0);
    expect(events.at(-1)).toMatchObject({
      kind: 'reverted',
      restoredProposalId: c1.proposal!.id,
      revertedProposalId: c2.proposal!.id,
      cancelledInflight: 0,
    });
    expect(session.revert('z').status).toBe('no-snapshot');
  });

  it('revert 会清除基于旧 cursor 的 staged 预览，避免状态与重放分叉', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T3, 'pass'), { agentRequest: 'auto' });
    const staged = session.getStaged('z');
    const diffBefore = staged!.diff;
    session.revert('z');
    expect(session.getStaged('z')).toBeNull();
  });

  it('commit-after-revert 截断重做尾巴：回滚后新 commit 使分叉历史不可达', () => {
    const { session } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    const c1 = session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.revert('z');
    session.stage('z', mkGate(T3, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    expect(session.getRevertDepth('z')).toBe(1);
    const retry = session.revert('z');
    expect(retry.status).toBe('reverted');
    expect(retry.snapshot).toBe(c1.proposal);
    // 被截断的 p2 不可达
    expect(session.revert('z').status).toBe('no-snapshot');
  });

  it('取消已注册 inflight（回滚执行序第 1 步），commit 不取消', () => {
    const { session } = newSession();
    const t1 = new SpyToken();
    const t2 = new SpyToken();
    session.registerInflight('z', t1);
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    session.registerInflight('z', t2);
    const committed = session.commit('z', {});
    expect(committed.proposal!.inflightCount).toBe(2);
    expect(t1.abortedCount).toBe(0);
    expect(t2.abortedCount).toBe(0);
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    const result = session.revert('z');
    expect(result.cancelledInflight).toBe(2);
    expect(t1.abortedCount).toBe(1);
    expect(t2.abortedCount).toBe(1);
    expect(session.revert('z').cancelledInflight).toBe(0);
  });

  it('throwing abort() on one inflight token does not block revert or skip remaining tokens', () => {
    const { session } = newSession();
    const calls: string[] = [];
    const throwing: AbortToken = {
      abort() {
        calls.push('throwing');
        throw new Error('abort failed');
      },
    };
    const healthy: AbortToken = {
      abort() {
        calls.push('healthy');
      },
    };
    session.registerInflight('z', throwing);
    session.registerInflight('z', healthy);
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    const result = session.revert('z');
    expect(result.status).toBe('reverted');
    expect(result.cancelledInflight).toBe(2);
    expect(calls).toEqual(['throwing', 'healthy']);
    expect(session.revert('z').cancelledInflight).toBe(0);
  });

  it('registerInflight 校验 token.abort 必须是函数', () => {
    const { session } = newSession();
    const bad: AbortToken = { abort: () => {} };
    Object.assign(bad, { abort: 'not-a-function' });
    expect(() => session.registerInflight('z', bad)).toThrow(RangeError);
    expect(() => session.registerInflight('z', null as unknown as AbortToken)).toThrow(RangeError);
    expect(() => session.registerInflight('z', undefined as unknown as AbortToken)).toThrow(RangeError);
    expect(() => session.registerInflight('z', 42 as unknown as AbortToken)).toThrow(RangeError);
  });

  it('reads inflight token.abort via descriptor-safe lookup without running getters', () => {
    let reads = 0;
    const { session } = newSession();
    const accessorToken: Record<string, unknown> = {};
    Object.defineProperty(accessorToken, 'abort', {
      enumerable: true,
      get() {
        reads += 1;
        return () => {};
      },
    });
    expect(() => session.registerInflight('z', accessorToken as unknown as AbortToken)).toThrow(RangeError);

    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, 'abort', {
      enumerable: true,
      get() {
        reads += 1;
        return () => {};
      },
    });
    const inheritedAccessor = Object.create(proto) as unknown as AbortToken;
    expect(() => session.registerInflight('z', inheritedAccessor)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => session.registerInflight('z', revoked as unknown as AbortToken)).toThrow(RangeError);
    expect(reads).toBe(0);

    const calls: string[] = [];
    class ProtoToken {
      aborted = 0;
      abort(): void {
        this.aborted += 1;
        calls.push('proto');
      }
    }
    const protoToken = new ProtoToken();
    const controller = new AbortController();
    session.registerInflight('z', protoToken);
    session.registerInflight('z', controller as unknown as AbortToken);
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    const result = session.revert('z');
    expect(result.status).toBe('reverted');
    expect(result.cancelledInflight).toBe(2);
    expect(protoToken.aborted).toBe(1);
    expect(calls).toEqual(['proto']);
    expect(controller.signal.aborted).toBe(true);
  });

  it('observers throwing on snapshot-evicted cannot leave a half-committed staged proposal', () => {
    const events: SessionEvent[] = [];
    let throwOnce = true;
    const session = new ProposalSession({
      ringSize: 1,
      onEvent: (event) => {
        events.push(event);
        if (event.kind === 'snapshot-evicted' && throwOnce) {
          throwOnce = false;
          throw new Error('observer blew up');
        }
      },
    });
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    session.commit('z', { confirmed: true });
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    expect(() => session.commit('z', { confirmed: true })).toThrow('observer blew up');
    expect(events.map((e) => e.kind)).toEqual(['staged', 'committed', 'staged', 'snapshot-evicted']);
    expect(session.getStaged('z')).toBeNull();
    expect(session.getApplied('z')?.id).toBe('p3');
    expect(session.getHistory('z').map((s) => s.id)).toEqual(['p3']);
    expect(session.commit('z', { confirmed: true })).toEqual({
      status: 'no-staged',
      proposal: null,
      supersededId: null,
    });
  });

  it('环形逐出：ringSize=2 时第 3 次 commit 逐出最旧快照（snapshot-evicted）', () => {
    const { session, events } = newSession(2);
    for (const tree of [T1, T2, T3]) {
      session.stage('z', mkGate(tree, 'pass'), { agentRequest: 'auto' });
      session.commit('z', {});
    }
    expect(events.filter((e) => e.kind === 'snapshot-evicted')).toHaveLength(1);
    expect(events.find((e) => e.kind === 'snapshot-evicted')).toMatchObject({ proposalId: 'p1' });
    expect(session.getRevertDepth('z')).toBe(1);
    expect(session.revert('z').status).toBe('reverted');
    expect(session.revert('z').status).toBe('no-snapshot');
  });

  it('stage 对不可哈希/非法 IR 抛错时不污染状态（无 staged-aborted 事件、旧 staged 保留、id 不消耗）', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    const before = events.length;
    const badGate: GateResult = {
      ...mkGate(T1, 'pass'),
      ir: { id: 'bad', type: 'Column', props: { v: Number.NaN }, slots: {} } as IRNode,
    };
    expect(() => session.stage('z', badGate, { agentRequest: 'auto' })).toThrow();
    expect(events).toHaveLength(before);
    expect(session.getStaged('z')?.id).toBe('p1');
    const next = session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    expect(next.status).toBe('staged');
    expect(next.proposal?.id).toBe('p2');
    expect(next.abortedPreviousId).toBe('p1');
    expect(events.map((e) => e.kind)).toEqual(['staged', 'staged-aborted', 'staged']);
  });

  it('防投毒：目标快照 irPrimeHash 不匹配 → snapshot-corrupted，该条移出环形', () => {
    const poisonTree = node('poison', 'Column', { v: 1 });
    const { session, events } = newSession();
    session.stage('z', mkGate(poisonTree, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    const c2 = session.commit('z', {});
    // 篡改回滚目标（ring[0]）的 IR′ 内容
    poisonTree.props.v = 999;
    const result = session.revert('z');
    expect(result.status).toBe('snapshot-corrupted');
    expect(result.snapshot).toBeNull();
    expect(result.cancelledInflight).toBe(0);
    // 污染条目已移出环形：applied 保持不变，深度随之回退
    expect(session.getApplied('z')).toBe(c2.proposal);
    expect(session.getRevertDepth('z')).toBe(0);
    expect(events.at(-1)).toMatchObject({ kind: 'revert-failed', reason: 'snapshot-corrupted' });
    // 逐出后状态机继续可用
    session.stage('z', mkGate(T3, 'pass'), { agentRequest: 'auto' });
    expect(session.commit('z', {}).status).toBe('committed');
  });

  it('防投毒：非 JSON 污染的 irPrime 也让 revert 以 snapshot-corrupted 收口而不是抛错', () => {
    const poisonTree = node('poison', 'Column', { v: 1 });
    const { session, events } = newSession();
    session.stage('z', mkGate(poisonTree, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    const c2 = session.commit('z', {});
    // NaN 不是 JSON 值：specHash 会抛 CanonicalizationError
    poisonTree.props.v = Number.NaN;
    const result = session.revert('z');
    expect(result.status).toBe('snapshot-corrupted');
    expect(result.snapshot).toBeNull();
    expect(session.getApplied('z')).toBe(c2.proposal);
    expect(session.getRevertDepth('z')).toBe(0);
    expect(events.at(-1)).toMatchObject({ kind: 'revert-failed', reason: 'snapshot-corrupted' });
    session.stage('z', mkGate(T3, 'pass'), { agentRequest: 'auto' });
    expect(session.commit('z', {}).status).toBe('committed');
  });

  it('防投毒（深层）：目标快照被污染时丢弃该条，applied 保持不变', () => {
    const poisonTree = node('p0', 'Stack', { v: 0 });
    const { session } = newSession(3);
    session.stage('z', mkGate(poisonTree, 'pass'), { agentRequest: 'auto' });
    session.commit('z', {});
    session.stage('z', mkGate(T2, 'pass'), { agentRequest: 'auto' });
    const c2 = session.commit('z', {});
    session.stage('z', mkGate(T3, 'pass'), { agentRequest: 'auto' });
    const c3 = session.commit('z', {});
    poisonTree.props.v = 424242;
    const result = session.revert('z', 2);
    expect(result.status).toBe('snapshot-corrupted');
    expect(session.getApplied('z')?.id).toBe(c3.proposal!.id);
    expect(session.getRevertDepth('z')).toBe(1);
    const retry = session.revert('z', 1);
    expect(retry.status).toBe('reverted');
    expect(retry.snapshot).toBe(c2.proposal);
  });
});

describe('lockZone / unlockZone', () => {
  it('lock 使 staged aborted（reason zone-locked），幂等且不影响其他 zone', () => {
    const { session, events } = newSession();
    session.stage('a', mkGate(T1, 'pass'), {});
    session.stage('b', mkGate(T2, 'pass'), {});
    session.lockZone('a');
    expect(session.getStaged('a')).toBeNull();
    expect(session.getStaged('b')).not.toBeNull();
    expect(events.map((e) => e.kind)).toEqual(['staged', 'staged', 'staged-aborted', 'zone-locked']);
    expect(events.at(-1)).toMatchObject({ kind: 'zone-locked', zone: 'a', abortedStagedId: 'p1' });
    session.lockZone('a');
    expect(events.filter((e) => e.kind === 'zone-locked')).toHaveLength(1);
  });

  it('lockZone clears staged before emitting so a throwing observer cannot leave a committable preview', () => {
    const events: SessionEvent[] = [];
    let throwOnAbort = true;
    const session = new ProposalSession({
      onEvent: (event) => {
        events.push(event);
        if (event.kind === 'staged-aborted' && throwOnAbort) {
          throwOnAbort = false;
          throw new Error('observer blew up');
        }
      },
    });
    session.stage('z', mkGate(T1, 'pass'), { agentRequest: 'auto' });
    expect(() => session.lockZone('z')).toThrow('observer blew up');
    expect(session.isZoneLocked('z')).toBe(true);
    expect(session.getStaged('z')).toBeNull();
    expect(session.commit('z', { confirmed: true }).status).toBe('no-staged');
    expect(events.map((e) => e.kind)).toEqual(['staged', 'staged-aborted']);
  });

  it('lock 后 stage 拒绝，unlock 后恢复，unlock 幂等', () => {
    const { session, events } = newSession();
    session.lockZone('z');
    expect(session.isZoneLocked('z')).toBe(true);
    expect(session.stage('z', mkGate(T1, 'pass'), {}).status).toBe('denied-user-lock');
    session.unlockZone('z');
    session.unlockZone('z');
    expect(session.isZoneLocked('z')).toBe(false);
    expect(session.stage('z', mkGate(T1, 'pass'), {}).status).toBe('staged');
    expect(events.filter((e) => e.kind === 'zone-unlocked')).toHaveLength(1);
  });
});

describe('zone 参数校验与 getZones', () => {
  it('空 zone 名 → RangeError（全部公共方法）', () => {
    const { session } = newSession();
    expect(() => session.stage('', mkGate(T1, 'pass'), {})).toThrow(RangeError);
    expect(() => session.commit('')).toThrow(RangeError);
    expect(() => session.abort('')).toThrow(RangeError);
    expect(() => session.revert('')).toThrow(RangeError);
    expect(() => session.getStaged('')).toThrow(RangeError);
    expect(() => session.getApplied('')).toThrow(RangeError);
    expect(() => session.getRevertDepth('')).toThrow(RangeError);
    expect(() => session.isZoneLocked('')).toThrow(RangeError);
    expect(() => session.lockZone('')).toThrow(RangeError);
    expect(() => session.unlockZone('')).toThrow(RangeError);
    expect(() => session.registerInflight('', new SpyToken())).toThrow(RangeError);
  });

  it('空白 zone 名与空白包裹的保留名 → RangeError 且不产生状态/事件', () => {
    const { session, events } = newSession();
    for (const zone of ['   ', '\t\n', ' * ']) {
      expect(() => session.stage(zone, mkGate(T1, 'pass'), {})).toThrow(RangeError);
      expect(() => session.commit(zone)).toThrow(RangeError);
      expect(() => session.lockZone(zone)).toThrow(RangeError);
      expect(() => session.getApplied(zone)).toThrow(RangeError);
    }
    expect(session.getZones()).toEqual([]);
    expect(events).toEqual([]);
  });

  it("保留 zone '*' → RangeError 且不产生状态/事件（与 SessionMetrics 全局标签契约一致）", () => {
    const { session, events } = newSession();
    expect(() => session.stage('*', mkGate(T1, 'pass'), {})).toThrow(RangeError);
    expect(() => session.commit('*', { confirmed: true })).toThrow(RangeError);
    expect(() => session.lockZone('*')).toThrow(RangeError);
    expect(() => session.unlockZone('*')).toThrow(RangeError);
    expect(() => session.getApplied('*')).toThrow(RangeError);
    expect(session.getZones()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('read-only getters on an unknown zone keep getZones unchanged', () => {
    const { session, events } = newSession();
    expect(session.getStaged('ghost')).toBeNull();
    expect(session.getApplied('ghost')).toBeNull();
    expect(session.getRevertDepth('ghost')).toBe(0);
    expect(session.isZoneLocked('ghost')).toBe(false);
    expect(session.getHistory('ghost')).toEqual([]);
    expect(session.getZones()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('getZones 按字典序', () => {
    const { session } = newSession();
    session.stage('b', mkGate(T1, 'pass'), {});
    session.stage('a', mkGate(T2, 'pass'), {});
    session.stage('c', mkGate(T3, 'pass'), {});
    expect(session.getZones()).toEqual(['a', 'b', 'c']);
  });
});

describe('ProposalSession constructor hostile descriptors', () => {
  it('reads options via own data descriptors without running getters', () => {
    let reads = 0;
    const ringGetter: Record<string, unknown> = {};
    Object.defineProperty(ringGetter, 'ringSize', {
      enumerable: true,
      get() {
        reads += 1;
        return 5;
      },
    });
    expect(() => new ProposalSession(ringGetter as never)).toThrow(RangeError);

    const eventGetter: Record<string, unknown> = { ringSize: 5 };
    Object.defineProperty(eventGetter, 'onEvent', {
      enumerable: true,
      get() {
        reads += 1;
        return undefined;
      },
    });
    expect(() => new ProposalSession(eventGetter as never)).toThrow(RangeError);

    const forensicGetter: Record<string, unknown> = { ringSize: 5 };
    Object.defineProperty(forensicGetter, 'forensic', {
      enumerable: true,
      get() {
        reads += 1;
        return false;
      },
    });
    expect(() => new ProposalSession(forensicGetter as never)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => new ProposalSession(revoked as never)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(new ProposalSession({ ringSize: 2, forensic: true })).toBeInstanceOf(ProposalSession);
  });

  it('rejects option keys listed in ownKeys whose descriptors vanish instead of disabling forensic or defaults', () => {
    const vanishing = (keys: string[]): Record<string, unknown> =>
      new Proxy(
        {},
        {
          ownKeys: () => keys,
          getOwnPropertyDescriptor: () => undefined,
        },
      );
    expect(() => new ProposalSession(vanishing(['ringSize']) as never)).toThrow(
      /options\.ringSize must be an own data property/,
    );
    expect(() => new ProposalSession(vanishing(['onEvent']) as never)).toThrow(
      /options\.onEvent must be an own data property/,
    );
    expect(() => new ProposalSession(vanishing(['forensic']) as never)).toThrow(
      /options\.forensic must be an own data property/,
    );
    expect(new ProposalSession({ forensic: true }).forensicLedger()).toEqual([]);
  });

  it('rejects non-function onEvent data values at construction', () => {
    for (const bad of [null, 123, 'nope', {}, [], true]) {
      expect(() => new ProposalSession({ onEvent: bad as never }), String(bad)).toThrow(RangeError);
    }
    let events = 0;
    const session = new ProposalSession({ onEvent: () => { events += 1; } });
    session.stage('z', mkGate(T1, 'pass'), {});
    expect(events).toBeGreaterThan(0);
    expect(new ProposalSession({ onEvent: undefined })).toBeInstanceOf(ProposalSession);
  });

  it('rejects non-boolean forensic options instead of silently disabling the ledger', () => {
    // 修复前：'true' / 1 / null 等非 true 值被静默当成 false——宿主以为开启了
    // 取证账本（tamper-evident），实际每个迁移都不落链（审计面 fail-open）。
    for (const bad of ['true', 1, 0, null, {}, []]) {
      expect(() => new ProposalSession({ forensic: bad as never }), String(bad)).toThrow(RangeError);
    }
    expect(new ProposalSession({ forensic: false }).forensicLedger()).toBeNull();
    expect(new ProposalSession({ forensic: undefined }).forensicLedger()).toBeNull();
    expect(new ProposalSession({ forensic: true }).forensicLedger()).toEqual([]);
  });

  it('rejects unknown constructor options and array options', () => {
    // "forensik" / "ringSiz" typos used to be ignored: the ledger stayed off
    // (audit fail-open) or the ring silently kept its default size.
    expect(() => new ProposalSession({ forensik: true } as never)).toThrow(RangeError);
    expect(() => new ProposalSession({ ringSiz: 5 } as never)).toThrow(RangeError);
    expect(() => new ProposalSession([] as never)).toThrow(RangeError);
  });

  it('rejects non-plain constructor options instead of silently disabling forensic and ring options', () => {
    expect(() => new ProposalSession(new Date() as never)).toThrow(/must be a plain object/);
    const hostileProto = new Proxy({}, {
      getPrototypeOf(): never {
        throw new Error('proto trap');
      },
    });
    expect(() => new ProposalSession(hostileProto as never)).toThrow(/ProposalSession options must be an object/);
    const inherited = Object.create({ ringSize: 1, forensic: true }) as Record<string, unknown>;
    expect(() => new ProposalSession(inherited as never)).toThrow(/must be a plain object/);
    const ownOnCustomProto = Object.create(
      { forensic: true },
      { ringSize: { value: 2, enumerable: true, configurable: true, writable: true } },
    ) as Record<string, unknown>;
    expect(() => new ProposalSession(ownOnCustomProto as never)).toThrow(/must be a plain object/);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['forensic'] = true;
    const session = new ProposalSession(nullProto as never);
    expect(session.forensicLedger()).toEqual([]);
  });
});

describe('commit options hostile descriptors', () => {
  it('reads confirmed/focusHint via own data descriptors without running getters', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    let reads = 0;
    const confirmedGetter: Record<string, unknown> = {};
    Object.defineProperty(confirmedGetter, 'confirmed', {
      enumerable: true,
      get() {
        reads += 1;
        return true;
      },
    });
    expect(() => session.commit('z', confirmedGetter as never)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(session.getStaged('z')).not.toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);

    const focusGetter: Record<string, unknown> = { confirmed: true };
    Object.defineProperty(focusGetter, 'focusHint', {
      enumerable: true,
      get() {
        reads += 1;
        return 'hint';
      },
    });
    expect(() => session.commit('z', focusGetter as never)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(session.getStaged('z')).not.toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);

    const committed = session.commit('z', { confirmed: true, focusHint: 'ok' });
    expect(committed.status).toBe('committed');
    expect(committed.proposal?.focusHint).toBe('ok');
  });

  it('rejects non-plain commit options instead of silently dropping inherited confirmed and focusHint', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'requireApproval'), {});
    const inherited = Object.create({ confirmed: true, focusHint: 'next-button' });
    expect(() => session.commit('z', inherited as never)).toThrow(/commit options must be a plain object/);
    const date = Object.assign(new Date(), { confirmed: true });
    expect(() => session.commit('z', date as never)).toThrow(/commit options must be a plain object/);
    const hostileProto = new Proxy(
      { confirmed: true },
      {
        getPrototypeOf(): never {
          throw new Error('commit options proto trap');
        },
      },
    );
    expect(() => session.commit('z', hostileProto as never)).toThrow(/commit options must be an object/);
    expect(session.getStaged('z')).not.toBeNull();
    expect(session.getApplied('z')).toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);
    const nullProto = Object.assign(Object.create(null), { confirmed: true, focusHint: 'next-button' });
    const committed = session.commit('z', nullProto as never);
    expect(committed.status).toBe('committed');
    expect(committed.proposal?.focusHint).toBe('next-button');
  });

  it('rejects commit option keys listed in ownKeys whose descriptors vanish', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    const vanishing = (keys: string[]): Record<string, unknown> =>
      new Proxy(
        {},
        {
          ownKeys: () => keys,
          getOwnPropertyDescriptor: () => undefined,
        },
      );
    expect(() => session.commit('z', vanishing(['confirmed']) as never)).toThrow(
      /commit options\.confirmed must be an own data property/,
    );
    expect(() => session.commit('z', vanishing(['focusHint']) as never)).toThrow(
      /commit options\.focusHint must be an own data property/,
    );
    expect(session.getStaged('z')).not.toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);
  });

  it('rejects non-boolean confirmed values instead of coercing them to false', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    for (const bad of ['true', 1, {}, [], Symbol('yes'), new Boolean(true)]) {
      expect(() => session.commit('z', { confirmed: bad as never })).toThrow(RangeError);
    }
    expect(session.getStaged('z')).not.toBeNull();
    expect(session.getApplied('z')).toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);
    const empty = newSession();
    expect(() => empty.session.commit('z', { confirmed: 'true' as never })).toThrow(RangeError);
    expect(empty.events).toEqual([]);
  });

  it('rejects non-string focusHint values before mutating session state', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    for (const bad of [123, true, {}, [], Symbol('hint'), new String('hint')]) {
      expect(() => session.commit('z', { confirmed: true, focusHint: bad as never })).toThrow(RangeError);
    }
    expect(session.getStaged('z')).not.toBeNull();
    expect(session.getApplied('z')).toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);
    const committed = session.commit('z', { confirmed: true, focusHint: null as never });
    expect(committed.status).toBe('committed');
    expect(committed.proposal?.focusHint).toBeNull();
    expect(committed.proposal?.committedSeq).toBe(2);
  });

  it('rejects blank focusHint values before mutating session state', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    for (const blank of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      expect(
        () => session.commit('z', { confirmed: true, focusHint: blank }),
        JSON.stringify(blank),
      ).toThrow('commit options.focusHint must be a non-empty string when provided');
    }
    expect(session.getStaged('z')).not.toBeNull();
    expect(session.getApplied('z')).toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);
    const committed = session.commit('z', { confirmed: true, focusHint: 'input-1' });
    expect(committed.status).toBe('committed');
    expect(committed.proposal?.focusHint).toBe('input-1');
  });

  it('rejects unknown commit option keys and array options', () => {
    const { session, events } = newSession();
    session.stage('z', mkGate(T1, 'pass'), {});
    // "confirm" / "focusHints" typos used to be ignored, and an array slipped
    // through the typeof check as "no options" instead of failing loud.
    expect(() => session.commit('z', { confirm: true } as never)).toThrow(RangeError);
    expect(() => session.commit('z', { confirmed: true, focusHints: 'x' } as never)).toThrow(RangeError);
    expect(() => session.commit('z', [] as never)).toThrow(RangeError);
    expect(session.getStaged('z')).not.toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['staged']);
  });

  it('rejects non-enumerable unknown option, request, gateResult, and commit keys', () => {
    const hiddenOptions: Record<string, unknown> = { forensic: false };
    Object.defineProperty(hiddenOptions, 'forensik', { value: true, enumerable: false });
    expect(() => new ProposalSession(hiddenOptions as never)).toThrow(/unknown key "forensik"/);

    const { session, events } = newSession();
    const hiddenRequest: Record<string, unknown> = { agentRequest: 'auto' };
    Object.defineProperty(hiddenRequest, 'userPrefernce', { value: 'never', enumerable: false });
    expect(() => session.stage('z', mkGate(T1, 'pass'), hiddenRequest as never)).toThrow(
      /unknown key "userPrefernce"/,
    );

    const hiddenGate = { ...mkGate(T1, 'pass') } as Record<string, unknown>;
    Object.defineProperty(hiddenGate, 'extra', { value: 1, enumerable: false });
    expect(() => session.stage('z', hiddenGate as never)).toThrow(/unknown key "extra"/);
    expect(events).toEqual([]);

    session.stage('z', mkGate(T1, 'pass'), {});
    const hiddenCommit: Record<string, unknown> = { confirmed: true };
    Object.defineProperty(hiddenCommit, 'confirm', { value: true, enumerable: false });
    expect(() => session.commit('z', hiddenCommit as never)).toThrow(/unknown key "confirm"/);
    expect(session.getStaged('z')).not.toBeNull();
  });

  it('rejects symbol own keys on options, requests, gate results, trace entries, and commit options', () => {
    const sym = Symbol('extra');
    const options: Record<PropertyKey, unknown> = { forensic: false };
    options[sym] = true;
    expect(() => new ProposalSession(options as never)).toThrow(/unknown key "Symbol\(extra\)"/);

    const { session, events } = newSession();
    const request: Record<PropertyKey, unknown> = { agentRequest: 'auto' };
    request[sym] = 'never';
    expect(() => session.stage('z', mkGate(T1, 'pass'), request as never)).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );

    const gate: Record<PropertyKey, unknown> = { ...mkGate(T1, 'pass') };
    gate[sym] = 1;
    expect(() => session.stage('z', gate as never)).toThrow(/unknown key "Symbol\(extra\)"/);

    const traceEntry: Record<PropertyKey, unknown> = {
      ruleId: 'r',
      severity: 'info',
      action: 'pass',
      nodePath: '<root>',
      message: 'm',
    };
    traceEntry[sym] = 1;
    const gateWithTrace = { ir: T1, verdict: 'pass', trace: [traceEntry] } as unknown as GateResult;
    expect(() => session.stage('z', gateWithTrace)).toThrow(/unknown key "Symbol\(extra\)"/);
    expect(events).toEqual([]);

    session.stage('z', mkGate(T1, 'pass'), {});
    const commit: Record<PropertyKey, unknown> = { confirmed: true };
    commit[sym] = true;
    expect(() => session.commit('z', commit as never)).toThrow(/unknown key "Symbol\(extra\)"/);
    expect(session.getStaged('z')).not.toBeNull();
  });

  it('validates commit options even when no proposal is staged', () => {
    const { session, events } = newSession();
    expect(() => session.commit('z', null as never)).toThrow(RangeError);
    expect(() => session.commit('z', { confirm: true } as never)).toThrow(RangeError);
    expect(() => session.commit('z', { confirmed: true, focusHints: 'x' } as never)).toThrow(RangeError);
    expect(() => session.commit('z', [] as never)).toThrow(RangeError);
    expect(() => session.commit('z', { confirmed: true, focusHint: 42 as never })).toThrow(RangeError);
    expect(session.commit('z', { confirmed: true })).toEqual({
      status: 'no-staged',
      proposal: null,
      supersededId: null,
    });
    expect(events).toEqual([]);
  });
});

describe('事件生命周期（全序）', () => {
  it('stage → supersede → commit ×2 → revert → abort → lock → unlock', () => {
    const { session, events } = newSession();
    session.stage('a', mkGate(T1, 'pass'), {});
    session.stage('a', mkGate(T2, 'pass'), {});
    session.commit('a', { confirmed: true });
    session.stage('a', mkGate(T3, 'pass'), {});
    session.commit('a', { confirmed: true });
    session.revert('a');
    session.stage('a', mkGate(T1, 'pass'), {});
    session.abort('a');
    session.lockZone('a');
    session.unlockZone('a');
    expect(events.map((e) => e.kind)).toEqual([
      'staged',
      'staged-aborted',
      'staged',
      'committed',
      'staged',
      'committed',
      'reverted',
      'staged',
      'staged-aborted',
      'zone-locked',
      'zone-unlocked',
    ]);
  });
});

/* ---------------- 性质测试：模型对拍（v2 §9.1/§10 验收） ---------------- */

interface ModelZone {
  locked: boolean;
  stagedId: string | null;
  stagedVerdict: VerdictAction;
  stagedConfirmation: ConfirmationPolicy;
  ring: string[];
  cursor: number;
  inflight: number;
}

/** 规格级影子模型：以 id/计数独立实现 §9.1 状态机 + §10 环形快照语义 */
class ModelSession {
  readonly zones = new Map<string, ModelZone>();
  nextSeq = 1;
  readonly events: string[] = [];

  constructor(readonly ringSize: number) {}

  zone(zone: string): ModelZone {
    let z = this.zones.get(zone);
    if (z === undefined) {
      z = {
        locked: false,
        stagedId: null,
        stagedVerdict: 'pass',
        stagedConfirmation: 'user-confirm',
        ring: [],
        cursor: -1,
        inflight: 0,
      };
      this.zones.set(zone, z);
    }
    return z;
  }

  stage(
    zone: string,
    verdict: VerdictAction,
    request: ArbitrationRequest,
  ): { status: StageResult['status']; id: string | null; abortedPreviousId: string | null; confirmation: ConfirmationPolicy } {
    const z = this.zone(zone);
    if (z.locked) {
      this.events.push(`stage-denied:${zone}`);
      return { status: 'denied-user-lock', id: null, abortedPreviousId: null, confirmation: 'user-confirm' };
    }
    const confirmation: ConfirmationPolicy =
      request.userPreference ?? request.platformPolicy ?? request.agentRequest ?? 'user-confirm';
    if (verdict === 'block') {
      this.events.push(`stage-denied:${zone}`);
      return { status: 'denied-blocked', id: null, abortedPreviousId: null, confirmation };
    }
    const abortedPreviousId = z.stagedId;
    if (z.stagedId !== null) this.events.push(`staged-aborted:${zone}`);
    const id = `p${this.nextSeq}`;
    this.nextSeq += 1;
    z.stagedId = id;
    z.stagedVerdict = verdict;
    z.stagedConfirmation = confirmation;
    this.events.push(`staged:${zone}`);
    return { status: 'staged', id, abortedPreviousId, confirmation };
  }

  commit(
    zone: string,
    confirmed: boolean | undefined,
    focus: string | undefined,
  ): { status: CommitResult['status']; id: string | null; committedSeq: number | null; supersededId: string | null; focus: string | null; inflightCount: number } {
    const z = this.zone(zone);
    if (z.stagedId === null) {
      return { status: 'no-staged', id: null, committedSeq: null, supersededId: null, focus: null, inflightCount: 0 };
    }
    const needsConfirmation = z.stagedVerdict === 'requireApproval' || z.stagedConfirmation === 'user-confirm';
    if (needsConfirmation && confirmed !== true) {
      return { status: 'confirmation-required', id: null, committedSeq: null, supersededId: null, focus: null, inflightCount: 0 };
    }
    const id = z.stagedId!;
    const previousApplied = z.cursor < 0 ? null : z.ring[z.cursor]!;
    const committedSeq = this.nextSeq;
    this.nextSeq += 1;
    z.ring.length = z.cursor + 1;
    z.ring.push(id);
    if (z.ring.length > this.ringSize) {
      z.ring.shift();
      this.events.push(`snapshot-evicted:${zone}`);
    }
    z.cursor = z.ring.length - 1;
    z.stagedId = null;
    this.events.push(`committed:${zone}`);
    return {
      status: 'committed',
      id,
      committedSeq,
      supersededId: previousApplied,
      focus: focus ?? null,
      inflightCount: z.inflight,
    };
  }

  abort(zone: string): { status: AbortResult['status']; id: string | null } {
    const z = this.zone(zone);
    if (z.stagedId === null) return { status: 'no-staged', id: null };
    const id = z.stagedId;
    z.stagedId = null;
    this.events.push(`staged-aborted:${zone}`);
    return { status: 'aborted', id };
  }

  revert(
    zone: string,
    steps: number,
  ): { status: RevertResult['status']; snapshotId: string | null; revertedId: string | null; cancelledInflight: number } {
    const z = this.zone(zone);
    const target = z.cursor - steps;
    if (target < 0) {
      this.events.push(`revert-failed:${zone}`);
      return { status: 'no-snapshot', snapshotId: null, revertedId: null, cancelledInflight: 0 };
    }
    if (z.stagedId !== null) {
      this.events.push('staged-aborted:' + zone);
      z.stagedId = null;
    }
    const cancelled = z.inflight;
    z.inflight = 0;
    const revertedId = z.ring[z.cursor]!;
    z.cursor = target;
    this.events.push(`reverted:${zone}`);
    return { status: 'reverted', snapshotId: z.ring[target]!, revertedId, cancelledInflight: cancelled };
  }

  lock(zone: string): void {
    const z = this.zone(zone);
    if (z.locked) return;
    z.locked = true;
    if (z.stagedId !== null) {
      this.events.push(`staged-aborted:${zone}`);
      z.stagedId = null;
    }
    this.events.push(`zone-locked:${zone}`);
  }

  unlock(zone: string): void {
    const z = this.zone(zone);
    if (!z.locked) return;
    z.locked = false;
    this.events.push(`zone-unlocked:${zone}`);
  }

  registerInflight(zone: string): void {
    this.zone(zone).inflight += 1;
  }

  stateOf(zone: string): { locked: boolean; stagedId: string | null; appliedId: string | null; depth: number } {
    // Read-only inspection must not register an untouched zone in the shadow model either.
    const z = this.zones.get(zone);
    if (z === undefined) {
      return { locked: false, stagedId: null, appliedId: null, depth: 0 };
    }
    return {
      locked: z.locked,
      stagedId: z.stagedId,
      appliedId: z.cursor < 0 ? null : z.ring[z.cursor]!,
      depth: z.cursor < 0 ? 0 : z.cursor,
    };
  }

  zoneNames(): string[] {
    return [...this.zones.keys()].sort();
  }
}

interface Op {
  kind: 'stage' | 'commit' | 'abort' | 'revert' | 'lock' | 'unlock' | 'inflight';
  zone: 'a' | 'b';
  verdict: VerdictAction;
  pref: ConfirmationPolicy | undefined;
  agent: ConfirmationPolicy | undefined;
  confirmed: boolean;
  steps: number;
  focus: string | undefined;
  treeIdx: number;
}

const PROP_TREES: IRNode[] = [T1, T2, T3];

const opArbitrary: fc.Arbitrary<Op> = fc.record({
  kind: fc.constantFrom('stage', 'commit', 'abort', 'revert', 'lock', 'unlock', 'inflight'),
  zone: fc.constantFrom('a', 'b'),
  verdict: fc.constantFrom('pass', 'transform', 'requireApproval', 'block'),
  pref: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
  agent: fc.option(fc.constantFrom(...POLICIES), { nil: undefined }),
  confirmed: fc.boolean(),
  steps: fc.constantFrom(1, 2),
  focus: fc.option(
    fc
      .string({ minLength: 1, maxLength: 4 })
      .filter((value) => value.trim() !== ''),
    { nil: undefined },
  ),
  treeIdx: fc.nat({ max: 2 }),
});

const ZONES = ['a', 'b'] as const;

function execOp(session: ProposalSession, op: Op): void {
  switch (op.kind) {
    case 'stage':
      session.stage(op.zone, mkGate(PROP_TREES[op.treeIdx]!, op.verdict), {
        userPreference: op.pref,
        agentRequest: op.agent,
      });
      return;
    case 'commit':
      session.commit(op.zone, { confirmed: op.confirmed, focusHint: op.focus });
      return;
    case 'abort':
      session.abort(op.zone);
      return;
    case 'revert':
      session.revert(op.zone, op.steps);
      return;
    case 'lock':
      session.lockZone(op.zone);
      return;
    case 'unlock':
      session.unlockZone(op.zone);
      return;
    case 'inflight':
      session.registerInflight(op.zone, new SpyToken());
      return;
  }
}

describe('性质：模型对拍（≥200 runs）', () => {
  it('随机操作序列下与规格影子模型全等（状态/结果/事件序）', () => {
    fc.assert(
      fc.property(
        fc.nat({ max: 3 }).map((n) => n + 1),
        fc.array(opArbitrary, { minLength: 10, maxLength: 40 }),
        (ringSize, ops) => {
          const sutEvents: string[] = [];
          const session = new ProposalSession({
            ringSize,
            onEvent: (event) => sutEvents.push(`${event.kind}:${event.zone}`),
          });
          const model = new ModelSession(ringSize);
          for (const op of ops) {
            switch (op.kind) {
              case 'stage': {
                const request: ArbitrationRequest = { userPreference: op.pref, agentRequest: op.agent };
                const sut = session.stage(op.zone, mkGate(PROP_TREES[op.treeIdx]!, op.verdict), request);
                const mdl = model.stage(op.zone, op.verdict, request);
                expect(sut.status).toBe(mdl.status);
                expect(sut.proposal?.id ?? null).toBe(mdl.id);
                expect(sut.proposal?.confirmation ?? mdl.confirmation).toBe(mdl.confirmation);
                expect(sut.abortedPreviousId).toBe(mdl.abortedPreviousId);
                if (sut.proposal !== null) {
                  expect(sut.proposal.irPrime).toBe(PROP_TREES[op.treeIdx]!);
                  expect(sut.proposal.irPrimeHash).toBe(specHash(PROP_TREES[op.treeIdx]!));
                }
                break;
              }
              case 'commit': {
                const stagedBefore = session.getStaged(op.zone);
                const sut = session.commit(op.zone, { confirmed: op.confirmed, focusHint: op.focus });
                const mdl = model.commit(op.zone, op.confirmed, op.focus);
                expect(sut.status).toBe(mdl.status);
                expect(sut.proposal?.id ?? null).toBe(mdl.id);
                expect(sut.proposal?.committedSeq ?? null).toBe(mdl.committedSeq);
                expect(sut.supersededId).toBe(mdl.supersededId);
                expect(sut.proposal?.focusHint ?? null).toBe(mdl.focus);
                expect(sut.proposal?.inflightCount ?? mdl.inflightCount).toBe(mdl.inflightCount);
                if (sut.status === 'committed') {
                  // v2 §9.1 验收：预览与 commit 消费同一个 IR′
                  expect(sut.proposal!.irPrime).toBe(stagedBefore!.irPrime);
                  expect(sut.proposal!.committedSeq).toBeGreaterThan(sut.proposal!.seq);
                }
                break;
              }
              case 'abort': {
                const sut = session.abort(op.zone);
                const mdl = model.abort(op.zone);
                expect(sut.status).toBe(mdl.status);
                expect(sut.abortedId).toBe(mdl.id);
                break;
              }
              case 'revert': {
                const appliedBefore = session.getApplied(op.zone);
                const sut = session.revert(op.zone, op.steps);
                const mdl = model.revert(op.zone, op.steps);
                expect(sut.status).toBe(mdl.status);
                expect(sut.snapshot?.id ?? null).toBe(mdl.snapshotId);
                expect(sut.revertedProposalId).toBe(mdl.revertedId);
                expect(sut.cancelledInflight).toBe(mdl.cancelledInflight);
                if (sut.status === 'reverted') {
                  // applied ≡ ring[cursor]：revert 后 getApplied 即恢复的快照
                  expect(session.getApplied(op.zone)).toBe(sut.snapshot);
                  expect(sut.snapshot!.id).not.toBe(appliedBefore?.id);
                }
                break;
              }
              case 'lock':
                session.lockZone(op.zone);
                model.lock(op.zone);
                break;
              case 'unlock':
                session.unlockZone(op.zone);
                model.unlock(op.zone);
                break;
              case 'inflight':
                session.registerInflight(op.zone, new SpyToken());
                model.registerInflight(op.zone);
                break;
            }
            for (const zone of ZONES) {
              // v2 §9.1 验收：同 zone 至多一个 staged（单槽位 + 与模型一致）
              const state = model.stateOf(zone);
              expect(session.getStaged(zone)?.id ?? null).toBe(state.stagedId);
              expect(session.getApplied(zone)?.id ?? null).toBe(state.appliedId);
              expect(session.getRevertDepth(zone)).toBe(state.depth);
              expect(session.isZoneLocked(zone)).toBe(state.locked);
            }
            expect(session.getZones()).toEqual(model.zoneNames());
            expect(sutEvents).toEqual(model.events);
          }
        },
      ),
      { numRuns: 200 },
    );
  }, 20000);

  it('确定性：同一操作序列两次运行的事件流与终态深度相等（200 runs）', () => {
    fc.assert(
      fc.property(
        fc.nat({ max: 3 }).map((n) => n + 1),
        fc.array(opArbitrary, { minLength: 5, maxLength: 25 }),
        (ringSize, ops) => {
          const eventsA: SessionEvent[] = [];
          const eventsB: SessionEvent[] = [];
          const a = new ProposalSession({ ringSize, onEvent: (e) => eventsA.push(e) });
          const b = new ProposalSession({ ringSize, onEvent: (e) => eventsB.push(e) });
          for (const op of ops) execOp(a, op);
          for (const op of ops) execOp(b, op);
          expect(eventsA).toEqual(eventsB);
          for (const zone of ZONES) {
            expect(b.getStaged(zone)?.id ?? null).toBe(a.getStaged(zone)?.id ?? null);
            expect(b.getApplied(zone)?.id ?? null).toBe(a.getApplied(zone)?.id ?? null);
            expect(b.getRevertDepth(zone)).toBe(a.getRevertDepth(zone));
            expect(b.isZoneLocked(zone)).toBe(a.isZoneLocked(zone));
          }
        },
      ),
      { numRuns: 200 },
    );
  }, 20000);
});

describe('KAN-490 gateResult trace action bounded by verdict', () => {
  it('rejects an enforced block trace under a pass verdict', () => {
    const { session } = newSession();
    expect(() => session.stage('z', mkGate(T1, 'pass', [
      { ruleId: 'x', severity: 'error', action: 'block', nodePath: '<root>', message: 'blocked trace' },
    ]), { agentRequest: 'auto' })).toThrow(/stronger than verdict/);
  });
  it('accepts a shadow trace whose effective action is pass', () => {
    const { session } = newSession();
    const result = session.stage('z', mkGate(T1, 'pass', [
      { ruleId: 's', severity: 'error', action: 'pass', shadowAction: 'block', nodePath: '<root>', message: 'shadow' },
    ]), { agentRequest: 'auto' });
    expect(result.status).toBe('staged');
  });
});

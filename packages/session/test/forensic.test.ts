import type { GateResult, VerdictAction } from '@genui/gate';
import type { IRNode, JsonObject } from '@genui/ir';
import { inspectLedger, verifyChain } from '@genui/tx';
import type { TxLedgerEntry } from '@genui/tx';
import { describe, expect, it } from 'vitest';
import { ProposalSession } from '../src/proposal';
import type { SessionEvent } from '../src/types';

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

interface ScriptHarness {
  session: ProposalSession;
  events: SessionEvent[];
}

/** forensic 会话 + onEvent 收集器（同一事件流双路记录，供账本↔事件对照） */
function newForensicSession(ringSize = 2): ScriptHarness {
  const events: SessionEvent[] = [];
  const session = new ProposalSession({ ringSize, forensic: true, onEvent: (event) => events.push(event) });
  return { session, events };
}

/**
 * 驱动全部 11 种 SessionEvent 形态的操作脚本（单 zone，ringSize 2）：
 * revert-failed(no-snapshot) → stage-denied(blocked) → staged →
 * staged-aborted(superseded) → staged-aborted(user-abort) → staged →
 * staged-aborted(zone-locked) + zone-locked → stage-denied(user-lock) →
 * zone-unlocked → staged/committed ×3（含 snapshot-evicted）→ reverted →
 * committed → revert-failed(snapshot-corrupted)。
 *
 * 每次运行构造全新节点树：脚本末尾变异 p5 的活 IR 引用（防投毒路径），
 * 共享模块常量会把变异泄漏进后续运行。
 */
interface CommittedProposalLike {
  readonly irPrime: IRNode;
}

function runFullScript(h: ScriptHarness): CommittedProposalLike[] {
  const { session } = h;
  // 全新树工厂：隔离脚本末尾的防投毒变异
  const t1 = (): IRNode => node('t1', 'Column', { v: 1 }, { default: [node('t1a', 'Text', { c: 'x' })] });
  const t2 = (): IRNode => node('t2', 'Column', { v: 2 }, { default: [node('t2a', 'Text', { c: 'y' })] });
  const t3 = (): IRNode => node('t3', 'Stack', { v: 3 }, { footer: [node('t3a', 'Text')] });
  const committed: CommittedProposalLike[] = [];
  session.revert('main'); // revert-failed no-snapshot
  session.stage('main', mkGate(t1(), 'block')); // stage-denied blocked
  session.stage('main', mkGate(t1(), 'pass')); // staged p1
  session.stage('main', mkGate(t2(), 'pass')); // staged-aborted superseded + staged p2
  session.abort('main'); // staged-aborted user-abort
  session.stage('main', mkGate(t3(), 'pass')); // staged p3
  session.lockZone('main'); // staged-aborted zone-locked + zone-locked
  session.stage('main', mkGate(t1(), 'pass')); // stage-denied user-lock
  session.unlockZone('main'); // zone-unlocked
  session.stage('main', mkGate(t1(), 'pass')); // staged p4
  committed.push(session.commit('main', { confirmed: true }).proposal!); // committed p4
  session.stage('main', mkGate(t2(), 'pass')); // staged p5
  committed.push(session.commit('main', { confirmed: true }).proposal!); // committed p5
  session.stage('main', mkGate(t3(), 'pass')); // staged p6
  committed.push(session.commit('main', { confirmed: true }).proposal!); // snapshot-evicted p4 + committed p6
  session.revert('main'); // reverted（restored p5）
  session.stage('main', mkGate(t1(), 'pass')); // staged p7
  committed.push(session.commit('main', { confirmed: true }).proposal!); // committed p7
  // 防投毒路径：变异 p6 快照持有的活 IR 引用（宿主侧投毒模拟）→ revert 校验失败
  // commit 也消耗全局 seq：staged/committed id 序列 = p1..p4, p6, p8, p10
  // committed[1] = p6：环形 [p6, p10]，revert(1) 目标 = p6
  committed[1]!.irPrime.props['v'] = 999;
  session.revert('main'); // revert-failed snapshot-corrupted
  return committed;
}

describe('forensic ledger (方向清单⑤)', () => {
  it('is null by default (opt-in, zero overhead)', () => {
    const session = new ProposalSession();
    session.stage('main', mkGate(T1, 'pass'));
    session.commit('main', { confirmed: true });
    expect(session.forensicLedger()).toBeNull();
  });

  it('is an empty chain when enabled and idle', () => {
    const session = new ProposalSession({ forensic: true });
    expect(session.forensicLedger()).toEqual([]);
  });

  it('chains every emitted event: kinds 1:1 in order, payloads deep-equal, all 11 shapes', () => {
    const h = newForensicSession();
    runFullScript(h);
    const ledger = h.session.forensicLedger()!;
    expect(ledger.length).toBe(h.events.length);
    expect(h.events.length).toBe(22);
    expect(ledger.map((entry) => entry.kind)).toEqual(h.events.map((event) => event.kind));
    // 全部 11 种事件形态都进了链
    expect(new Set(ledger.map((entry) => entry.kind))).toEqual(
      new Set([
        'staged',
        'stage-denied',
        'staged-aborted',
        'committed',
        'reverted',
        'revert-failed',
        'snapshot-evicted',
        'zone-locked',
        'zone-unlocked',
      ]),
    );
    // staged-aborted 三种 reason、stage-denied 两种 reason、revert-failed 两种 reason
    expect(ledger.map((entry) => entry.kind).filter((k) => k === 'staged-aborted').length).toBe(3);
    for (let i = 0; i < ledger.length; i += 1) {
      expect(ledger[i]!.payload).toEqual(h.events[i]!);
      expect(ledger[i]!.seq).toBe(i + 1);
    }
  });

  it('exports a chain that passes verifyChain and inspectLedger', () => {
    const h = newForensicSession();
    runFullScript(h);
    const ledger = h.session.forensicLedger()!;
    expect(verifyChain(ledger).ok).toBe(true);
    const inspection = inspectLedger(ledger);
    expect(inspection.status).toBe('ok');
    if (inspection.status !== 'ok') return;
    expect(inspection.entryCount).toBe(22);
    expect(inspection.tipHash).toBe(ledger[ledger.length - 1]!.hash);
    expect(inspection.kindCounts).toEqual({
      staged: 7,
      'stage-denied': 2,
      'staged-aborted': 3,
      committed: 4,
      reverted: 1,
      'revert-failed': 2,
      'snapshot-evicted': 1,
      'zone-locked': 1,
      'zone-unlocked': 1,
    });
  });

  it('is deterministic: identical op sequence yields byte-identical chains', () => {
    const a = newForensicSession();
    const b = newForensicSession();
    runFullScript(a);
    runFullScript(b);
    expect(JSON.stringify(a.session.forensicLedger())).toBe(JSON.stringify(b.session.forensicLedger()));
  });

  it('survives a JSON round-trip and detects payload tampering at the exact index', () => {
    const h = newForensicSession();
    runFullScript(h);
    const parsed = JSON.parse(JSON.stringify(h.session.forensicLedger()!)) as TxLedgerEntry[];
    expect(inspectLedger(parsed).status).toBe('ok');
    (parsed[10]!.payload as Record<string, unknown>)['zone'] = 'tampered';
    const inspection = inspectLedger(parsed);
    expect(inspection.status).toBe('chain-broken');
    if (inspection.status !== 'chain-broken') return;
    expect(inspection.firstBrokenIndex).toBe(10);
  });

  it('returns a fresh array per call: structural mutation of the export does not affect the session', () => {
    const h = newForensicSession();
    runFullScript(h);
    const first = h.session.forensicLedger()!;
    const second = h.session.forensicLedger()!;
    // 数组副本契约（TxLedger.getEntries）：每次导出新数组，内容一致；
    // 条目对象按契约不可变（readonly 字段，共享引用——与 tx 收养语义一致），
    // 调用方对导出数组的任何结构操作都无法回写会话账本
    expect(first).not.toBe(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    const shortened = [...first];
    shortened.shift();
    expect(shortened).toHaveLength(first.length - 1);
    expect(h.session.forensicLedger()!.length).toBe(first.length);
  });

  it('mutating exported ledger entry fields does not corrupt the session chain', () => {
    const h = newForensicSession();
    runFullScript(h);
    const before = h.session.forensicLedger()!;
    const original = { kind: before[0]!.kind, seq: before[0]!.seq, hash: before[0]!.hash };
    const exported = before as unknown as Array<{ kind: string; seq: number; hash: string }>;
    exported[0]!.kind = 'forged';
    exported[0]!.seq = 999;
    exported[0]!.hash = 'deadbeef';
    const after = h.session.forensicLedger()!;
    expect(after[0]).toMatchObject(original);
    expect(inspectLedger(after).status).toBe('ok');
  });

  it('records the event even when the onEvent observer throws', () => {
    const events: SessionEvent[] = [];
    let calls = 0;
    const session = new ProposalSession({
      forensic: true,
      onEvent: (event) => {
        events.push(event);
        calls += 1;
        if (calls === 1) throw new Error('observer blew up');
      },
    });
    expect(() => session.stage('main', mkGate(T1, 'pass'))).toThrow('observer blew up');
    // 账本先落条目再回调观察者：第一条事实已在链上
    const ledger = session.forensicLedger()!;
    expect(ledger.length).toBe(1);
    expect(ledger[0]!.kind).toBe('staged');
    // 观察者抛错向上传播，不吞事件
    expect(events.length).toBe(1);
    session.stage('main', mkGate(T2, 'pass'));
    expect(session.forensicLedger()!.length).toBe(3); // staged-aborted + staged
  });

  it('observer mutation of an emitted event cannot corrupt the recorded forensic chain', () => {
    let mutated = false;
    const session = new ProposalSession({
      forensic: true,
      onEvent: (event) => {
        if (!mutated) {
          mutated = true;
          (event as unknown as { zone: string }).zone = 'tampered';
        }
      },
    });
    session.stage('main', mkGate(T1, 'pass'));
    const ledger = session.forensicLedger()!;
    expect(ledger[0]!.payload).toMatchObject({ kind: 'staged', zone: 'main' });
    expect(verifyChain(ledger)).toEqual({ ok: true, firstBrokenIndex: null });
  });

  it('does not change session behavior: identical results with and without forensic', () => {
    const run = (forensic: boolean): string => {
      const events: SessionEvent[] = [];
      const session = new ProposalSession({ forensic, onEvent: (e) => events.push(e) });
      const trail: string[] = [];
      trail.push(JSON.stringify(session.stage('main', mkGate(T1, 'pass')).status));
      trail.push(JSON.stringify(session.commit('main', { confirmed: true }).status));
      trail.push(JSON.stringify(session.stage('main', mkGate(T2, 'pass')).status));
      trail.push(JSON.stringify(session.revert('main').status));
      trail.push(JSON.stringify(session.abort('main').status));
      trail.push(JSON.stringify(events));
      return trail.join('|');
    };
    expect(run(false)).toBe(run(true));
  });
});

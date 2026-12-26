import type { GateResult, VerdictAction } from '@genui/gate';
import type { IRNode, JsonObject } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { ProposalSession } from '../src/proposal';
import type { CommittedProposal, SessionEvent } from '../src/types';

function node(
  id: string,
  type: string,
  props: JsonObject = {},
  slots: Record<string, IRNode[]> = {},
): IRNode {
  return { id, type, props, slots };
}

function mkGate(ir: IRNode, verdict: VerdictAction): GateResult {
  return { ir, verdict, trace: [] };
}

const ZONE = 'surface-a';
const T1 = node('t1', 'Column', { v: 1 });
const T2 = node('t2', 'Column', { v: 2 });
const T3 = node('t3', 'Stack', { v: 3 });

function commitOnce(session: ProposalSession, tree: IRNode): void {
  session.stage(ZONE, mkGate(tree, 'pass'));
  const result = session.commit(ZONE, { confirmed: true });
  expect(result.status).toBe('committed');
}

describe('getHistory', () => {
  it('无 commit 的 zone → 空数组', () => {
    const session = new ProposalSession();
    expect(session.getHistory(ZONE)).toEqual([]);
  });

  it('commit 序最旧→最新，与 getApplied 呼应', () => {
    const session = new ProposalSession();
    commitOnce(session, T1);
    commitOnce(session, T2);
    const history = session.getHistory(ZONE);
    expect(history.length).toBe(2);
    // stage 与 commit 各消费一个 seq：提案 id p1/p3、committedSeq 2/4（既有语义）
    expect(history[0]!.id).toBe('p1');
    expect(history[1]!.id).toBe('p3');
    expect(session.getApplied(ZONE)).toBe(history[1]);
    // applied 下标公式：cursor 即 applied 下标 = getRevertDepth()
    expect(session.getRevertDepth(ZONE)).toBe(1);
    expect(history[session.getRevertDepth(ZONE)]!).toBe(session.getApplied(ZONE));
  });

  it('revert 只移 cursor 不剪 ring：历史完整保留（重做尾巴可见）', () => {
    const session = new ProposalSession();
    commitOnce(session, T1);
    commitOnce(session, T2);
    commitOnce(session, T3);
    const reverted = session.revert(ZONE, 2);
    expect(reverted.status).toBe('reverted');
    expect(session.getHistory(ZONE).length).toBe(3);
    expect(session.getApplied(ZONE)!.id).toBe('p1');
  });

  it('环形逐出：ringSize=3 五次 commit → 仅最近 3 条', () => {
    const events: SessionEvent[] = [];
    const session = new ProposalSession({ ringSize: 3, onEvent: (e) => events.push(e) });
    for (const tree of [T1, T2, T3, node('t4', 'Stack', { v: 4 }), node('t5', 'Stack', { v: 5 })]) {
      commitOnce(session, tree);
    }
    const history = session.getHistory(ZONE);
    expect(history.map((snap) => snap.id)).toEqual(['p5', 'p7', 'p9']);
    expect(events.filter((e) => e.kind === 'snapshot-evicted').length).toBe(2);
  });

  it('默认环形大小 = 20（交接 §1.7「环形 N=20」绝对值 pin）', () => {
    const events: SessionEvent[] = [];
    const session = new ProposalSession({ onEvent: (e) => events.push(e) });
    const trees: IRNode[] = [];
    for (let i = 0; i < 25; i++) trees.push(node(`d${i}`, 'Stack', { v: i }));
    for (const tree of trees) commitOnce(session, tree);
    const history = session.getHistory(ZONE);
    // 25 commits, default ring 20 → 5 evicted, oldest remaining is commit #6 (id p11).
    expect(history.length).toBe(20);
    expect(history[0]!.id).toBe('p11');
    expect(events.filter((e) => e.kind === 'snapshot-evicted').length).toBe(5);
  });

  it('返回副本：外部修改不污染 ring', () => {
    const session = new ProposalSession();
    commitOnce(session, T1);
    const history = session.getHistory(ZONE);
    (history as CommittedProposal[]).pop();
    expect(session.getHistory(ZONE).length).toBe(1);
  });

  it('非法 zone → RangeError（与其它访问器同口径）', () => {
    const session = new ProposalSession();
    expect(() => session.getHistory('')).toThrow(RangeError);
  });

  it('确定性 ×100：同操作序列两实例历史 deep-equal', () => {
    const run = (): string => {
      const session = new ProposalSession();
      commitOnce(session, T1);
      commitOnce(session, T2);
      session.revert(ZONE, 1);
      commitOnce(session, T3);
      return JSON.stringify(session.getHistory(ZONE).map((s) => [s.id, s.irPrimeHash, s.committedSeq]));
    };
    const golden = run();
    for (let i = 0; i < 100; i++) expect(run()).toBe(golden);
  });
});

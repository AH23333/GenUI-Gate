/**
 * 优先级仲裁（v2 §9.2）：固定求值序，确定性，结果进 trace。
 *
 * 求值序（先到先决，短路）：
 *   用户锁定（zone 级硬停） > 用户偏好 > 平台策略（zones/预算） > Agent 提议 > 保守默认
 *
 * 确认策略（confirmation）本身由 policy 决定（user-confirm / auto / never）；
 * 本函数只做优先级裁决：第一个有权决定的层给出 confirmation，后续层不再求值。
 * 「为什么这样展示」直接由 trace 渲染——解释的可验证性优先于流畅性，
 * 禁止 LLM 生成解释（v2 §9.2 沿用 v1）。
 */

/** 确认策略（v2 §9.2）：user-confirm（运营侧默认）/ auto（低风险白名单变更）/ never */
export type ConfirmationPolicy = 'user-confirm' | 'auto' | 'never';

/** 宿主侧仲裁请求（不含 userLock——由 Session 注入其权威锁状态） */
export interface ArbitrationRequest {
  readonly userPreference?: ConfirmationPolicy;
  readonly platformPolicy?: ConfirmationPolicy;
  readonly agentRequest?: ConfirmationPolicy;
}

/** arbitrate() 的完整输入：请求 + Session 权威的 zone 锁状态 */
export interface ArbitrationInputs extends ArbitrationRequest {
  readonly userLock: boolean;
}

/** 求值层级，即固定优先级序 */
export type ArbitrationLevel = 'user-lock' | 'user-preference' | 'platform-policy' | 'agent-proposal' | 'default';

export interface ArbitrationTraceEntry {
  readonly level: ArbitrationLevel;
  readonly outcome: 'deny' | 'decide' | 'skip';
  readonly detail: string;
}

export interface ArbitrationResult {
  /** false = 拒绝（仅 user-lock 会拒绝）；true = 允许进入提案流程 */
  readonly allowed: boolean;
  /** 生效的确认策略；仅 allowed === true 时有意义（拒绝时保守置 user-confirm） */
  readonly confirmation: ConfirmationPolicy;
  /** 做出决定的层级 */
  readonly decidedBy: ArbitrationLevel;
  /** 固定求值序的完整轨迹（含跳过层），随提案进 trace */
  readonly trace: readonly ArbitrationTraceEntry[];
}

function finalizeArbitration(result: ArbitrationResult): ArbitrationResult {
  return Object.freeze({
    allowed: result.allowed,
    confirmation: result.confirmation,
    decidedBy: result.decidedBy,
    trace: Object.freeze(
      result.trace.map((entry) =>
        Object.freeze({ level: entry.level, outcome: entry.outcome, detail: entry.detail }),
      ),
    ),
  });
}

function decide(
  trace: ArbitrationTraceEntry[],
  level: ArbitrationLevel,
  source: string,
  confirmation: ConfirmationPolicy,
): ArbitrationResult {
  trace.push({ level, outcome: 'decide', detail: `${source} decides confirmation "${confirmation}"` });
  return finalizeArbitration({ allowed: true, confirmation, decidedBy: level, trace });
}

const CONFIRMATION_POLICIES: readonly ConfirmationPolicy[] = ['user-confirm', 'auto', 'never'];

type OwnRead =
  | { kind: 'data'; value: unknown }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

function readOwnData(input: object, key: string): OwnRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined) return { kind: 'missing' };
    if (!('value' in descriptor)) return { kind: 'unreadable' };
    return { kind: 'data', value: descriptor.value };
  } catch {
    return { kind: 'unreadable' };
  }
}

function assertConfirmationPolicy(name: string, value: unknown): void {
  if (value === undefined) return;
  if (!CONFIRMATION_POLICIES.includes(value as ConfirmationPolicy)) {
    throw new RangeError(`${name} must be "user-confirm", "auto", or "never"`);
  }
}

function readPolicyInput(
  inputs: object,
  name: string,
  listedKeys: ReadonlySet<string>,
): ConfirmationPolicy | undefined {
  const read = readOwnData(inputs, name);
  if (read.kind === 'unreadable' || (read.kind === 'missing' && listedKeys.has(name))) {
    throw new RangeError(`${name} must be an own data property`);
  }
  const value = read.kind === 'data' ? read.value : undefined;
  assertConfirmationPolicy(name, value);
  return value as ConfirmationPolicy | undefined;
}

/**
 * 纯函数、确定性：同一输入恒得同一 trace 与结果。
 * 拒绝路径只走 level 1（用户锁定 = zone 级硬停）；
 * 硬性拒绝（zone 越权/预算超限）由 gate 的 whitelist/budget 阶段以 block verdict 表达，
 * 在进入本函数之前就已出局。
 */
const ARBITRATION_INPUT_KEYS = ['userLock', 'userPreference', 'platformPolicy', 'agentRequest'] as const;

export function arbitrate(inputs: ArbitrationInputs): ArbitrationResult {
  if (inputs === null || typeof inputs !== 'object') {
    throw new RangeError('arbitration inputs must be an object');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(inputs);
  } catch {
    throw new RangeError('arbitration inputs must be an object');
  }
  if (isArray) throw new RangeError('arbitration inputs must be an object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(inputs);
  } catch {
    throw new RangeError('arbitration inputs must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('arbitration inputs must be a plain object');
  }
  let inputKeys: (string | symbol)[];
  try {
    inputKeys = Reflect.ownKeys(inputs);
  } catch {
    throw new RangeError('arbitration inputs must be a readable object');
  }
  const listedInputKeys = new Set<string>();
  for (const key of inputKeys) {
    // A misspelled key (userPrefernce) must not silently fall through to the
    // conservative default as if no preference was supplied.
    if (typeof key !== 'string' || !(ARBITRATION_INPUT_KEYS as readonly string[]).includes(key)) {
      throw new RangeError(
        `arbitration inputs has unknown key "${String(key)}" (known: ${ARBITRATION_INPUT_KEYS.join(', ')})`,
      );
    }
    listedInputKeys.add(key);
  }
  // fail-closed：非法 confirmation 字符串（宿主/Agent 运行时脏值）若静默透传，
  // ProposalSession.commit 只把 'user-confirm' 当需确认 → 任意拼写错误都会绕过确认。
  const userPreference = readPolicyInput(inputs, 'userPreference', listedInputKeys);
  const platformPolicy = readPolicyInput(inputs, 'platformPolicy', listedInputKeys);
  const agentRequest = readPolicyInput(inputs, 'agentRequest', listedInputKeys);
  const lockRead = readOwnData(inputs, 'userLock');
  if (lockRead.kind === 'missing' || lockRead.kind === 'unreadable') {
    throw new RangeError('userLock must be an own data property');
  }
  if (typeof lockRead.value !== 'boolean') {
    throw new RangeError('userLock must be a boolean');
  }
  const userLock = lockRead.value;
  const trace: ArbitrationTraceEntry[] = [];

  // Level 1: 用户锁定（zone 级硬停）——最高优先级，唯一拒绝层
  if (userLock) {
    trace.push({ level: 'user-lock', outcome: 'deny', detail: 'zone-level user lock is active' });
    return finalizeArbitration({
      allowed: false,
      confirmation: 'user-confirm',
      decidedBy: 'user-lock',
      trace,
    });
  }
  trace.push({ level: 'user-lock', outcome: 'skip', detail: 'zone not locked' });

  // Level 2: 用户偏好
  if (userPreference !== undefined) {
    return decide(trace, 'user-preference', 'user preference', userPreference);
  }
  trace.push({ level: 'user-preference', outcome: 'skip', detail: 'no user preference set' });

  // Level 3: 平台策略（zones/预算）
  if (platformPolicy !== undefined) {
    return decide(trace, 'platform-policy', 'platform policy', platformPolicy);
  }
  trace.push({ level: 'platform-policy', outcome: 'skip', detail: 'no platform policy set' });

  // Level 4: Agent 提议
  if (agentRequest !== undefined) {
    return decide(trace, 'agent-proposal', 'agent request', agentRequest);
  }
  trace.push({ level: 'agent-proposal', outcome: 'skip', detail: 'no agent request set' });

  // 保守默认（运营侧默认，v2 §9.2）
  return decide(trace, 'default', 'conservative fallback', 'user-confirm');
}

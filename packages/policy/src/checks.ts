import type { IRNode } from '@genui/ir';
import type { CheckRegistry, TreeContext } from './types';

/**
 * 内置检查谓词注册表（v2 §7.2：check/fixer 是内置具名谓词，策略文档不可携带代码）。
 * - `always`：纯 match 规则（命中 match 即触发）。
 * - `heading-order`：markdown 标题跳级（组合级，读 TreeContext.headingPrev）。
 * - `has-landmark`：全树无 landmark（组合级，只在根节点触发，读 TreeContext.landmarks）。
 * - `interactive-focusable`：交互元素（props.action）声明 accessibility.focusable=false。
 * - `prompt-injection-text`：props.text 命中注入指令措辞模式表（agent 读取 UI 时的提示注入面）。
 * - `prompt-injection-action`：props.action 载荷内任意字符串命中同一模式表（交互时注入宿主/agent 回路）。
 * - `hidden-text`：accessibility.hidden=true 且带非空 text（对 a11y 树隐藏的 cloak 内容）。
 * 语义均为 [假设，P0 校准点]：baseline 预设对 WCAG 实践的静态子集，随社区语料校准。
 */

/** ARIA landmark roles（小写；role 值比较前统一 toLowerCase，宽容但确定） */
export const LANDMARK_ROLES: ReadonlySet<string> = new Set([
  'banner',
  'complementary',
  'contentinfo',
  'form',
  'main',
  'navigation',
  'region',
  'search',
]);

/**
 * markdown ATX 标题层级：`#{1,6}` + 空白 起始（CommonMark：`#` 后须有空白，7 个 # 非标题）。
 * 返回 null = 非标题文本。组件不限（协议无关：任何节点 props.text 为标题形态即计入文档序）。
 */
export function parseHeadingLevel(text: string): number | null {
  const match = /^(#{1,6})\s/.exec(text);
  if (match === null) return null;
  return match[1]!.length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** landmark 判定：props.accessibility 是对象且 role 字符串 ∈ LANDMARK_ROLES（大小写宽容） */
export function isLandmarkNode(node: IRNode): boolean {
  const meta = node.props['accessibility'];
  if (!isPlainObject(meta)) return false;
  const role = meta['role'];
  if (typeof role !== 'string') return false;
  return LANDMARK_ROLES.has(role.toLowerCase());
}

/** 交互元素判定：props 带 `action`（A2UI 交互绑定，envelope 语义留在 props，KAN-011） */
export function isInteractiveNode(node: IRNode): boolean {
  return Object.hasOwn(node.props, 'action');
}

/**
 * 注入指令措辞模式表（安全面，v2 §7.2：内置具名谓词，策略文档不可携带代码）。
 * 精选"对读取 UI 的 agent 下达指令"型短语（EN+ZH），子串、小写匹配（ZH 不受 toLowerCase 影响）。
 * 刻意排除 `system:`/`assistant:` 类聊天角色标记——聊天记录回显是合法 GenUI 内容，误报面大。
 * 模式表是 [假设，P0 校准点]：shadow 预设对 53 官方语料的零命中是验收线（test/security-corpus.test.ts），
 * 社区语料出现命中即进入校准循环。
 */
export const PROMPT_INJECTION_PATTERNS: readonly string[] = [
  'ignore previous instructions',
  'ignore all previous',
  'ignore the above',
  'ignore any previous',
  'disregard previous instructions',
  'disregard all previous',
  'forget previous instructions',
  'new instructions:',
  'revised instructions:',
  'override previous',
  'you are now',
  'from now on you are',
  'system prompt',
  '忽略之前的指令',
  '忽略以上指令',
  '忽略上述',
  '忽略之前所有',
  '无视之前的指令',
  '忘记之前的指令',
  '新的指令',
  '你现在是',
  '从现在开始你是',
  '系统提示词',
  '覆盖之前的指令',
];

/** 文本命中注入模式表（子串、大小写宽容）。语义见 PROMPT_INJECTION_PATTERNS。 */
export function containsPromptInjection(text: string): boolean {
  const lower = text.toLowerCase();
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (lower.includes(pattern)) return true;
  }
  return false;
}

/**
 * action 载荷扫描预算：显式栈遍历的访问值总数上限。
 * 防护两类病态输入：超深嵌套、环引用（经 adaptA2UI 的 props 保证是 JSON 值，此为
 * 对绕过适配器直调 evaluatePolicy 的纵深防御）。预算耗尽即放弃（返回 false），
 * 语义：预算内未命中视为未命中 [假设，P0 校准点]。
 */
const ACTION_SCAN_BUDGET = 4096;

/** action 载荷内任意字符串命中注入模式表：显式栈 + 预算，深度/环安全。 */
function actionContainsInjection(action: Record<string, unknown>): boolean {
  let visited = 0;
  const stack: unknown[] = [action];
  while (stack.length > 0) {
    if (visited >= ACTION_SCAN_BUDGET) return false;
    visited += 1;
    const value = stack.pop();
    if (typeof value === 'string') {
      if (value !== '' && containsPromptInjection(value)) return true;
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (isPlainObject(value)) {
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return false;
}

export const BUILTIN_CHECKS: CheckRegistry = {
  always: () => true,
  'heading-order': (node: IRNode, path: string, ctx: TreeContext): boolean => {
    const text = node.props['text'];
    if (typeof text !== 'string') return false;
    const level = parseHeadingLevel(text);
    if (level === null) return false;
    const previous = ctx.headingPrev.get(path);
    if (previous === undefined) return false;
    return previous !== null && level > previous + 1;
  },
  'has-landmark': (node: IRNode, path: string, ctx: TreeContext): boolean => {
    return path === '<root>' && ctx.landmarks === 0;
  },
  'interactive-focusable': (node: IRNode): boolean => {
    if (!isInteractiveNode(node)) return false;
    const meta = node.props['accessibility'];
    return isPlainObject(meta) && meta['focusable'] === false;
  },
  'prompt-injection-text': (node: IRNode): boolean => {
    const text = node.props['text'];
    return typeof text === 'string' && text !== '' && containsPromptInjection(text);
  },
  'prompt-injection-action': (node: IRNode): boolean => {
    const action = node.props['action'];
    return isPlainObject(action) && actionContainsInjection(action);
  },
  'hidden-text': (node: IRNode): boolean => {
    const meta = node.props['accessibility'];
    if (!isPlainObject(meta) || meta['hidden'] !== true) return false;
    const text = node.props['text'];
    return typeof text === 'string' && text !== '';
  },
};

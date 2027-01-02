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
 * - `image-alt`：图片类组件无文本替代（props.alt / accessibility.label 皆空，未声明 decorative）。
 * - `interactive-name`：交互元素无可及名（自身 text / accessibility.label / slot 子树文本皆空）。
 * - `field-label`：表单字段类组件无标签（props.label / accessibility.label 皆空）。
 * - `urgency-text`：props.text 命中时间压力措辞模式表（fake urgency——时限/倒计时/催促）。
 * - `scarcity-text`：props.text 命中数量压力措辞模式表（fake scarcity——库存紧张/需求爆棚）。
 * - `confirmshaming-text`：props.text 命中羞辱式拒绝措辞模式表（guilt-trip decline）。
 * - `has-lang`：全树无文档语言声明（组合级，只在根节点触发，读 TreeContext.hasLang；WCAG 3.1.1）。
 * - `multiple-main`：全树 main landmark 多于一个（组合级，只在根节点触发，读 TreeContext.mains）。
 * - `media-description`：富媒体组件（Chart/GoogleMap/AudioPlayer）无文本替代（title/description/accessibility.label）。
 * - `empty-text`：props.text 存在但为空白（渲染空、破坏阅读流）。
 * - `autofocus`：声明 autofocus/autoFocus=true（加载即移焦点，屏幕阅读器/键盘用户迷失）。
 * - `positive-tabindex`：正 tabIndex 劫持顺序焦点（结构性 WCAG 2.4.3 失败，enforce 面）。
 * - `slider-bad-range`：Slider min >= max（控件矛盾不可用，enforce 面）。
 * - `choice-empty`：ChoicePicker options/choices 为空数组（无可选项，enforce 面）。
 * - `tabs-empty`：Tabs tabs 为空数组（无可导航项，enforce 面）。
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

function isArrayValue(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** 读取自有数据描述符的 value；缺省、访问器或 hostile Proxy 一律视为不可读。 */
function ownDataValue(target: object, key: PropertyKey): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return undefined;
  }
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

function arrayLength(value: unknown): number | null {
  if (!isArrayValue(value)) return null;
  const length = ownDataValue(value as object, 'length');
  return typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 ? length : null;
}

function propValue(node: IRNode, key: string): unknown {
  const props = ownDataValue(node as object, 'props');
  return isPlainObject(props) ? ownDataValue(props, key) : undefined;
}

function typeValue(node: IRNode): unknown {
  return ownDataValue(node as object, 'type');
}

/** landmark 判定用的 role 读取：accessibility.role 字符串（小写宽容），非字符串 = null */
export function a11yRoleFromProps(props: Record<string, unknown>): string | null {
  const meta = ownDataValue(props, 'accessibility');
  if (!isPlainObject(meta)) return null;
  const role = ownDataValue(meta, 'role');
  if (typeof role !== 'string') return null;
  return role.toLowerCase();
}

export function a11yRole(node: IRNode): string | null {
  const props = ownDataValue(node as object, 'props');
  return isPlainObject(props) ? a11yRoleFromProps(props) : null;
}

/** landmark 判定：props.accessibility 是对象且 role 字符串 ∈ LANDMARK_ROLES（大小写宽容） */
export function isLandmarkNode(node: IRNode): boolean {
  const role = a11yRole(node);
  return role !== null && LANDMARK_ROLES.has(role);
}

/**
 * 图片类组件（a11y 纵深，A2UI catalog 子集）：静态子集判定，未列组件不查。
 * [假设，P0 校准点]：官方语料 Image 均无替代文本——shadow 命中即真实测量。
 */
export const A11Y_IMAGE_TYPES: ReadonlySet<string> = new Set(['Image']);

/**
 * 表单字段类组件（a11y 纵深，A2UI catalog 子集）：无 label 的输入类控件。
 * [假设，P0 校准点]：Slider/ChoicePicker 官方语料存在无 label 实例——shadow 命中即真实测量。
 */
export const A11Y_FIELD_TYPES: ReadonlySet<string> = new Set([
  'TextField',
  'ChoicePicker',
  'DateTimeInput',
  'CheckBox',
  'Slider',
]);

/**
 * 富媒体组件（a11y 纵深，A2UI catalog 子集）：复杂非文本内容需文本替代（WCAG 1.1.1 延伸）。
 * [假设，P0 校准点]：官方语料 GoogleMap 无任何替代声明——shadow 命中即真实测量；
 * Chart/AudioPlayer 以 @path 绑定信封声明 title/description（到达 IR 为对象），按已声明豁免。
 */
export const A11Y_MEDIA_TYPES: ReadonlySet<string> = new Set(['Chart', 'GoogleMap', 'AudioPlayer']);

/** 非空字符串判定（a11y 名源判定的统一口径；纯空白不构成可读名称/替代文本/语言声明） */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** accessibility 元数据读取：非对象一律视为无元数据（宽容但确定） */
function a11yMeta(node: IRNode): Record<string, unknown> | null {
  const meta = propValue(node, 'accessibility');
  return isPlainObject(meta) ? meta : null;
}

/** 声明对 a11y 树隐藏（decorative 或 cloak）：a11y 纵深检查统一豁免面 */
function isHiddenFromA11yTree(node: IRNode): boolean {
  const meta = a11yMeta(node);
  return meta !== null && ownDataValue(meta, 'hidden') === true;
}

/** accessibility.label 非空（显式可及名源） */
function hasA11yLabel(node: IRNode): boolean {
  const meta = a11yMeta(node);
  return meta !== null && isNonEmptyString(ownDataValue(meta, 'label'));
}

/** 文档语言声明判定：props.lang 或 accessibility.language 任一非空字符串（WCAG 3.1.1 名源） */
export function nodeDeclaresLangFromProps(props: Record<string, unknown>): boolean {
  const lang = ownDataValue(props, 'lang');
  if (isNonEmptyString(lang)) return true;
  const metaValue = ownDataValue(props, 'accessibility');
  const meta = isPlainObject(metaValue) ? metaValue : null;
  return meta !== null && isNonEmptyString(ownDataValue(meta, 'language'));
}

export function nodeDeclaresLang(node: IRNode): boolean {
  const props = ownDataValue(node as object, 'props');
  return isPlainObject(props) && nodeDeclaresLangFromProps(props);
}

/**
 * 文本替代"已声明"判定（media-description 专用）：prop 存在且非空串即算——
 * 字符串字面量与 `@path`/`path` 绑定信封（官方 rizzcharts/podcast 语料实测：title/description
 * 以绑定对象到达 IR，运行时解析为真实文本）都是声明，fail-open 不误报生态规范形态。
 * 与 field-label/image-alt 的严格 isNonEmptyString 口径刻意不同：那些规则已按严格口径锁定语料计数，
 * 绑定面校准是后续独立议题 [假设，P0 校准点]。
 */
function isDeclaredAlternative(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (!isPlainObject(value)) return false;
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  if (
    keys.length !== 1 ||
    typeof keys[0] !== 'string' ||
    (keys[0] !== '@path' && keys[0] !== 'path')
  ) {
    return false;
  }
  const path = ownDataValue(value, keys[0]);
  return typeof path === 'string' && path.trim() !== '';
}

/**
 * interactive-name 的 slot 子树文本扫描预算（显式栈遍历的访问节点数上限）。
 * 纵深防御：绕过适配器直调 evaluatePolicy 的病态 IR（超深嵌套/环引用 slots）。
 * 预算耗尽即视为有名（fail-open：宁可漏报不误报）[假设，P0 校准点]。
 */
export const NAME_SCAN_BUDGET = 4096;

/** slot 子树内存在非空 text（可及名的 content 来源，A2UI Button 的合法命名模式） */
function slotSubtreeHasText(node: IRNode): boolean {
  let visited = 0;
  const stack: IRNode[] = [node];
  while (stack.length > 0) {
    if (visited >= NAME_SCAN_BUDGET) return true;
    visited += 1;
    const current = stack.pop()!;
    if (isNonEmptyString(propValue(current, 'text'))) return true;
    const slots = ownDataValue(current as object, 'slots');
    if (!isPlainObject(slots)) return true;
    let names: string[];
    try {
      // Match evaluatePolicy's traversal: hidden non-enumerable slot names are
      // still part of the subtree and can carry the accessible name.
      names = Object.getOwnPropertyNames(slots);
    } catch {
      return true;
    }
    if (names.length > NAME_SCAN_BUDGET - visited - stack.length) return true;
    for (const slotName of names) {
      const slotNodes = ownDataValue(slots, slotName);
      if (!isArrayValue(slotNodes)) continue;
      const length = arrayLength(slotNodes);
      if (length === null) return true;
      // Mirror actionContainsInjection's sparse-array bound: never iterate a
      // hostile length, and treat an unscanned subtree as named (fail-open).
      if (length > NAME_SCAN_BUDGET - visited - stack.length) return true;
      for (let i = length - 1; i >= 0; i--) {
        const child = ownDataValue(slotNodes as object, String(i));
        if (child !== undefined) stack.push(child as IRNode);
      }
    }
  }
  return false;
}

/** 交互元素判定：props 带 `action`（A2UI 交互绑定，envelope 语义留在 props，KAN-011） */
export function isInteractiveNode(node: IRNode): boolean {
  const props = ownDataValue(node as object, 'props');
  return isPlainObject(props) && Object.hasOwn(props, 'action');
}

/**
 * Fast applicability guard for built-in checks. These predicates already
 * return false outside the listed scope; keeping the guard here avoids
 * repeated descriptor reads when a policy omits an equivalent match clause.
 */
export function builtinCheckApplies(check: string, path: string, type: string): boolean {
  if (
    (check === 'has-landmark' || check === 'has-lang' || check === 'multiple-main') &&
    path !== '<root>'
  ) {
    return false;
  }
  if (check === 'image-alt') return A11Y_IMAGE_TYPES.has(type);
  if (check === 'field-label') return A11Y_FIELD_TYPES.has(type);
  if (check === 'media-description') return A11Y_MEDIA_TYPES.has(type);
  if (check === 'slider-bad-range') return type === 'Slider';
  if (check === 'choice-empty') return type === 'ChoicePicker';
  if (check === 'tabs-empty') return type === 'Tabs';
  return true;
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
 * dark-pattern 时间压力措辞模式表（DSA/FTC 点名的 fake urgency，v2 §7.2：内置具名谓词）。
 * 只收「隐含截止时限/催促决策」型短语（EN+ZH），子串、小写匹配。
 * 时限可能为真（合法促销）——误报面真实存在，规则默认 shadow 测量，
 * 官方 53 语料零命中是验收线（test/dark-pattern.test.ts）[假设，P0 校准点]。
 */
export const DARK_URGENCY_PATTERNS: readonly string[] = [
  'act now',
  'hurry',
  'last chance',
  'limited time',
  'ends soon',
  'time is running out',
  'before it\u2019s too late',
  "before it's too late",
  'offer expires',
  'order today',
  'countdown',
  'while supplies last',
  "don\u2019t miss out",
  "don't miss out",
  '最后机会',
  '限时优惠',
  '欲购从速',
  '手慢无',
  '错过不再',
  '再不抢就没了',
  '倒计时',
  '马上抢',
  '过时不候',
  '仅限今日',
];

/**
 * dark-pattern 数量压力措辞模式表（fake scarcity——库存紧张/需求爆棚声明）。
 * 需求声明可能为真——shadow 测量；数字模板（only 3 left）取带数字形态的稳定子串。
 */
export const DARK_SCARCITY_PATTERNS: readonly string[] = [
  'left in stock',
  'selling fast',
  'selling out',
  'almost sold out',
  'almost gone',
  'going fast',
  'in high demand',
  'limited stock',
  'limited quantities',
  'only a few left',
  'only 1 left',
  'only 2 left',
  'only 3 left',
  'people are viewing',
  'people are buying',
  '仅剩',
  '库存紧张',
  '即将售罄',
  '人正在浏览',
  '人正在抢购',
  '热销中',
  '爆款',
  '先到先得',
];

/**
 * dark-pattern 羞辱式拒绝措辞模式表（confirmshaming——把拒绝路径写成自我贬损）。
 * 与 urgency/scarcity 不同：文案本身即违规（无真假问题），DSA 列为 per-se deceptive。
 * 官方 53 语料零命中是验收线。
 */
export const CONFIRMSHAMING_PATTERNS: readonly string[] = [
  'no thanks, i hate',
  'no thanks, i don\u2019t want',
  "no thanks, i don't want",
  'no thanks, i prefer',
  'i\u2019d rather pay full price',
  "i'd rather pay full price",
  'i prefer to pay full price',
  'i want to pay full price',
  'i don\u2019t like saving',
  "i don't like saving",
  'keep wasting money',
  '宁愿付全价',
  '宁愿原价',
  '我讨厌省钱',
  '不喜欢省钱',
  '我讨厌打折',
];

/** 文本命中任一模式表（子串、大小写宽容；ZH 不受 toLowerCase 影响）。 */
function textHitsPatterns(text: string, patterns: readonly string[]): boolean {
  const lower = text.toLowerCase();
  for (const pattern of patterns) {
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

/** action 载荷字段：显式 data: undefined 与 accessor/不可读、ownKeys 列出的键 descriptor 消失三种语义。 */
function readActionOwnData(
  target: object,
  key: PropertyKey,
):
  | { readonly kind: 'data'; readonly value: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return { kind: 'unreadable' };
  }
  if (descriptor === undefined) return { kind: 'missing' };
  if (!('value' in descriptor)) return { kind: 'unreadable' };
  return { kind: 'data', value: descriptor.value };
}

/** action 载荷键名（含 symbol 描述）命中注入模式表：键名同样是 agent 可读字符串。 */
function actionKeyContainsInjection(key: string | symbol): boolean {
  if (typeof key === 'string') return key !== '' && containsPromptInjection(key);
  const description = key.description;
  return typeof description === 'string' && description !== '' && containsPromptInjection(description);
}

function isDefaultFunctionPrototype(fn: Function, prototype: unknown): boolean {
  if (prototype === null || typeof prototype !== 'object') return false;
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(prototype);
  } catch {
    return false;
  }
  if (keys.length !== 1 || keys[0] !== 'constructor') return false;
  const ctor = readActionOwnData(prototype, 'constructor');
  return ctor.kind === 'data' && ctor.value === fn;
}

/** action 载荷内任意字符串命中注入模式表：显式栈 + 预算，深度/环安全。 */
function actionContainsInjection(action: unknown): boolean {
  let visited = 0;
  const stack: unknown[] = [action];
  while (stack.length > 0) {
    // An unscanned action is not evidence of safety. Treat exhaustion as a
    // hit so a hostile payload cannot place its directive just beyond the
    // bounded walk and turn a security rule into a fail-open predicate.
    if (visited >= ACTION_SCAN_BUDGET) return true;
    visited += 1;
    const value = stack.pop();
    if (typeof value === 'string') {
      if (value !== '' && containsPromptInjection(value)) return true;
    } else if (isArrayValue(value)) {
      const length = arrayLength(value);
      // An unreadable length cannot prove every element was scanned; fail closed.
      if (length === null) return true;
      // 视图与动作载荷只按自有数据描述符读取：不触发下标访问器，也不对
      // revoked Proxy 抛 TypeError；超预算数组直接按命中处理（fail-closed），
      // 避免把未扫描（包括稀疏高下标）的条目当成安全。
      if (length > ACTION_SCAN_BUDGET) return true;
      let keys: (string | symbol)[];
      try {
        // Arrays can carry hidden/symbol-keyed own properties beyond their
        // indices. Scan every own key from one ownKeys view, mirroring the
        // object branch, so an injection string cannot hide off-index.
        keys = Reflect.ownKeys(value as object);
      } catch {
        // An unreadable ownKeys view cannot prove the array is clean; fail closed.
        return true;
      }
      if (keys.length > ACTION_SCAN_BUDGET + 1) return true;
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (actionKeyContainsInjection(key)) return true;
        if (typeof key === 'string') {
          const index = Number(key);
          if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
            indexCount += 1;
          }
        }
      }
      // A Proxy may omit configurable array indexes from ownKeys while keeping
      // the real length; unscanned slots are treated as a hit (fail-closed).
      if (indexCount !== length) return true;
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === 'length') continue;
        const read = readActionOwnData(value as object, key);
        // A listed key whose descriptor vanished is unscanned content; treat it
        // as a hit rather than letting injection hide behind the trap. Accessor /
        // revoked descriptors keep the existing no-getter "unreadable = clean" rule.
        if (read.kind === 'missing') return true;
        if (read.kind === 'data' && read.value !== undefined) stack.push(read.value);
      }
    } else if (typeof value === 'function' || isPlainObject(value)) {
      let keys: (string | symbol)[];
      try {
        // Every own key is scanned, including hidden and symbol-keyed payload
        // fields: an unscanned string would hide injection wording from the
        // prompt-injection-action predicate.
        keys = Reflect.ownKeys(value);
      } catch {
        // A revoked proxy (whose prototype is also unreadable) keeps the
        // existing unreadable = clean rule. A live object whose ownKeys view
        // throws must not hide payload content from the scan.
        try {
          Object.getPrototypeOf(value);
        } catch {
          continue;
        }
        return true;
      }
      if (keys.length > ACTION_SCAN_BUDGET) return true;
      for (const key of keys) {
        if (actionKeyContainsInjection(key)) return true;
        const read = readActionOwnData(value, key);
        if (read.kind === 'missing') return true;
        if (
          typeof value === 'function' &&
          key === 'prototype' &&
          read.kind === 'data' &&
          isDefaultFunctionPrototype(value, read.value)
        ) {
          // A plain function's default prototype points back to the function and
          // would otherwise look like a cyclic action payload.
          continue;
        }
        if (read.kind === 'data' && read.value !== undefined) stack.push(read.value);
      }
    } else if (typeof value === 'object' && value !== null) {
      // A readable non-plain object (Map, Set, Date, class instance, ...) cannot
      // arrive through JSON IR, and its internal slots are invisible to own-key
      // scanning. Treat it as unscanned content instead of declaring it clean;
      // an unreadable prototype (revoked Proxy) keeps the existing clean rule.
      try {
        Object.getPrototypeOf(value);
      } catch {
        continue;
      }
      return true;
    }
  }
  return false;
}

export const BUILTIN_CHECKS: CheckRegistry = {
  always: () => true,
  'heading-order': (node: IRNode, path: string, ctx: TreeContext): boolean => {
    const text = propValue(node, 'text');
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
    const meta = propValue(node, 'accessibility');
    return isPlainObject(meta) && ownDataValue(meta, 'focusable') === false;
  },
  'prompt-injection-text': (node: IRNode): boolean => {
    const text = propValue(node, 'text');
    return typeof text === 'string' && text !== '' && containsPromptInjection(text);
  },
  'prompt-injection-action': (node: IRNode): boolean => {
    const action = propValue(node, 'action');
    return actionContainsInjection(action);
  },
  'hidden-text': (node: IRNode): boolean => {
    const meta = propValue(node, 'accessibility');
    if (!isPlainObject(meta) || ownDataValue(meta, 'hidden') !== true) return false;
    const text = propValue(node, 'text');
    return typeof text === 'string' && text !== '';
  },
  'image-alt': (node: IRNode): boolean => {
    if (!A11Y_IMAGE_TYPES.has(typeValue(node) as string)) return false;
    if (isHiddenFromA11yTree(node)) return false;
    if (isNonEmptyString(propValue(node, 'alt'))) return false;
    return !hasA11yLabel(node);
  },
  'interactive-name': (node: IRNode, path: string, ctx: TreeContext): boolean => {
    if (!isInteractiveNode(node)) return false;
    if (isHiddenFromA11yTree(node)) return false;
    if (isNonEmptyString(propValue(node, 'text'))) return false;
    if (hasA11yLabel(node)) return false;
    const known = ctx.subtreeHasText?.get(path);
    if (known !== undefined) return !known;
    return !slotSubtreeHasText(node);
  },
  'field-label': (node: IRNode): boolean => {
    if (!A11Y_FIELD_TYPES.has(typeValue(node) as string)) return false;
    if (isHiddenFromA11yTree(node)) return false;
    if (isNonEmptyString(propValue(node, 'label'))) return false;
    return !hasA11yLabel(node);
  },
  'urgency-text': (node: IRNode): boolean => {
    const text = propValue(node, 'text');
    return typeof text === 'string' && text !== '' && textHitsPatterns(text, DARK_URGENCY_PATTERNS);
  },
  'scarcity-text': (node: IRNode): boolean => {
    const text = propValue(node, 'text');
    return typeof text === 'string' && text !== '' && textHitsPatterns(text, DARK_SCARCITY_PATTERNS);
  },
  'confirmshaming-text': (node: IRNode): boolean => {
    const text = propValue(node, 'text');
    return typeof text === 'string' && text !== '' && textHitsPatterns(text, CONFIRMSHAMING_PATTERNS);
  },
  'has-lang': (node: IRNode, path: string, ctx: TreeContext): boolean => {
    return path === '<root>' && !ctx.hasLang;
  },
  'multiple-main': (node: IRNode, path: string, ctx: TreeContext): boolean => {
    return path === '<root>' && ctx.mains > 1;
  },
  'media-description': (node: IRNode): boolean => {
    if (!A11Y_MEDIA_TYPES.has(typeValue(node) as string)) return false;
    if (isHiddenFromA11yTree(node)) return false;
    if (isDeclaredAlternative(propValue(node, 'title'))) return false;
    if (isDeclaredAlternative(propValue(node, 'description'))) return false;
    return !hasA11yLabel(node);
  },
  'empty-text': (node: IRNode): boolean => {
    const text = propValue(node, 'text');
    return typeof text === 'string' && text.trim() === '';
  },
  autofocus: (node: IRNode): boolean => {
    return propValue(node, 'autofocus') === true || propValue(node, 'autoFocus') === true;
  },
  'positive-tabindex': (node: IRNode): boolean => {
    for (const key of ['tabIndex', 'tabindex']) {
      const value = propValue(node, key);
      if (typeof value === 'number' && value > 0) return true;
    }
    return false;
  },
  'slider-bad-range': (node: IRNode): boolean => {
    if (typeValue(node) !== 'Slider') return false;
    const min = propValue(node, 'min');
    const max = propValue(node, 'max');
    return typeof min === 'number' && typeof max === 'number' && min >= max;
  },
  'choice-empty': (node: IRNode): boolean => {
    if (typeValue(node) !== 'ChoicePicker') return false;
    const options = propValue(node, 'options') ?? propValue(node, 'choices');
    return arrayLength(options) === 0;
  },
  'tabs-empty': (node: IRNode): boolean => {
    if (typeValue(node) !== 'Tabs') return false;
    const tabs = propValue(node, 'tabs');
    return arrayLength(tabs) === 0;
  },
};

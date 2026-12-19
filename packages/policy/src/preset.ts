import type { PolicyDocument } from './types';

/**
 * baseline a11y 预设（M1 任务 1.5，v3 §5：组合检查 3 条起步；a11y 纵深扩至 15 条）。
 * - **shadow 11 条**（v2 §7.3）：只记录不聚合、不阻断——注解依赖型语义（缺 lang/landmark/alt
 *   是生态现状的真实测量），宿主按 zone 自行升 enforce（分层单调收紧，v2 §7.1）。
 * - **enforce 4 条**（结构性矛盾，不依赖校准、官方 53 语料零命中）：positive-tabindex
 *   （焦点劫持）、slider-bad-range（min>=max）、choice-empty（空 options）、tabs-empty
 *   （空 tabs）——error/block，命中即拦。
 * 语义定义 = 对 WCAG 实践的静态子集 [假设，P0 校准点]，见 KAN-023。
 * 官方语料实测（锁定于 test/a11y-corpus.test.ts）：
 * heading-order 1、landmark 51、image-alt 10、interactive-name 4（icon-only Button）、
 * field-label 3（Slider、ChoicePicker、空串 label 的 CheckBox）、document-lang 51（全语料无语言声明）、
 * media-description 2（GoogleMap 无任何声明；Chart/AudioPlayer 经 @path 绑定声明替代，不算缺失）；
 * enforce 四条与其余新规则零命中——命中即真实测量（语料自身缺陷），语料变化强制重新校准。
 * 同色文字对比度规则候选池留存未入：A2UI 协议无 color/backgroundColor prop 面（实测），
 * 现在入即是永零命中的死规则。
 */
export const BASELINE_A11Y: PolicyDocument = {
  baseline: [
    {
      id: 'a11y-heading-order',
      match: { props: { present: ['text'] } },
      check: 'heading-order',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'markdown heading skips a level (e.g. h1 followed by h3)',
    },
    {
      id: 'a11y-landmark',
      check: 'has-landmark',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'tree has no landmark (accessibility.role in ARIA landmark roles)',
    },
    {
      id: 'a11y-focus-order',
      match: { props: { present: ['action'] } },
      check: 'interactive-focusable',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'interactive element (props.action) declares accessibility.focusable=false',
    },
    {
      id: 'a11y-image-alt',
      match: { component: 'Image' },
      check: 'image-alt',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'image has no text alternative (props.alt or accessibility.label) - decorative images must be declared (accessibility.hidden=true)',
    },
    {
      id: 'a11y-interactive-name',
      match: { props: { present: ['action'] } },
      check: 'interactive-name',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'interactive element has no accessible name (props.text, accessibility.label, or slot content)',
    },
    {
      id: 'a11y-field-label',
      check: 'field-label',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'form field has no label (props.label or accessibility.label)',
    },
    {
      id: 'a11y-document-lang',
      check: 'has-lang',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'tree declares no document language (props.lang or accessibility.language) - screen readers cannot pick voice and pronunciation (WCAG 3.1.1)',
    },
    {
      id: 'a11y-multiple-main',
      check: 'multiple-main',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'tree has more than one main landmark (accessibility.role=main) - a document should expose a single main',
    },
    {
      id: 'a11y-media-description',
      check: 'media-description',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'rich media component (Chart/GoogleMap/AudioPlayer) has no text alternative (props.title, props.description, or accessibility.label) - WCAG 1.1.1 for complex non-text content',
    },
    {
      id: 'a11y-empty-text',
      match: { props: { present: ['text'] } },
      check: 'empty-text',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'text prop is present but empty or whitespace-only (renders nothing, breaks the reading flow)',
    },
    {
      id: 'a11y-autofocus',
      check: 'autofocus',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'component declares autofocus (moves focus on load - disorienting for screen-reader and keyboard users)',
    },
    {
      id: 'a11y-positive-tabindex',
      check: 'positive-tabindex',
      severity: 'error',
      action: 'block',
      mode: 'enforce',
      message:
        'positive tabIndex hijacks the sequential focus order (structural WCAG 2.4.3 failure - use 0 or drop it)',
    },
    {
      id: 'a11y-slider-range',
      match: { component: 'Slider' },
      check: 'slider-bad-range',
      severity: 'error',
      action: 'block',
      mode: 'enforce',
      message: 'slider range is contradictory (min >= max - the control is unusable)',
    },
    {
      id: 'a11y-choice-empty',
      match: { component: 'ChoicePicker' },
      check: 'choice-empty',
      severity: 'error',
      action: 'block',
      mode: 'enforce',
      message: 'ChoicePicker carries an empty options/choices array (nothing to select - unusable control)',
    },
    {
      id: 'a11y-tabs-empty',
      match: { component: 'Tabs' },
      check: 'tabs-empty',
      severity: 'error',
      action: 'block',
      mode: 'enforce',
      message: 'Tabs carries an empty tabs array (nothing to navigate - unusable control)',
    },
  ],
};

/**
 * baseline 安全预设（安全面规则包，第一梯队）。
 * 三条规则默认 **shadow**（v2 §7.3）：注入语义是 [假设，P0 校准点]，enforce 误报即阻断，
 * 先测量再由宿主按 zone 升 enforce（分层单调收紧，v2 §7.1）。
 * 预设 action/severity 是"宿主升级 enforce 后的处置建议"：注入=error/block，cloak=warn/requireApproval。
 */
export const BASELINE_SECURITY: PolicyDocument = {
  baseline: [
    {
      id: 'sec-prompt-injection-text',
      check: 'prompt-injection-text',
      severity: 'error',
      action: 'block',
      mode: 'shadow',
      message: 'UI text carries agent-directive wording (possible prompt injection into agents reading this UI)',
    },
    {
      id: 'sec-prompt-injection-action',
      check: 'prompt-injection-action',
      severity: 'error',
      action: 'block',
      mode: 'shadow',
      message: 'action payload carries agent-directive wording (fires into the host/agent loop on interaction)',
    },
    {
      id: 'sec-hidden-text',
      check: 'hidden-text',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'text node is hidden from the a11y tree (accessibility.hidden=true) - cloaked content',
    },
  ],
};

/**
 * baseline dark-pattern 预设（DSA/FTC 点名的操纵模式，第一梯队自用刚需）。
 * 三条规则默认 **shadow**（v2 §7.3）：先测量再由宿主按 zone 升 enforce（分层单调收紧）。
 * 预设 action/severity 是"宿主升级 enforce 后的处置建议"：
 * - urgency/scarcity 的时限与需求声明**可能为真**（合法促销存在）→ warn/requireApproval，
 *   真假由人仲裁；
 * - confirmshaming 的**文案本身即违规**（无真假问题，DSA 列 per-se deceptive）→ error/block。
 * 官方 53 语料零命中是验收线（test/dark-pattern.test.ts）[假设，P0 校准点]。
 */
export const BASELINE_DARKPATTERN: PolicyDocument = {
  baseline: [
    {
      id: 'dark-urgency',
      check: 'urgency-text',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'UI text applies time pressure (fake urgency: deadlines, countdowns, rush-to-decide wording) - legitimate deadlines exist, truth is arbitrated by the host',
    },
    {
      id: 'dark-scarcity',
      check: 'scarcity-text',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'UI text claims scarcity or high demand (fake scarcity: low stock, selling fast, crowds viewing) - claims may be true, truth is arbitrated by the host',
    },
    {
      id: 'dark-confirmshaming',
      check: 'confirmshaming-text',
      severity: 'error',
      action: 'block',
      mode: 'shadow',
      message:
        'decline path is written as self-deprecation (confirmshaming: "no thanks, I hate saving money") - the copy itself is the violation (DSA per-se deceptive)',
    },
  ],
};

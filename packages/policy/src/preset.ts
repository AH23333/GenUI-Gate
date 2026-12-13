import type { PolicyDocument } from './types';

/**
 * baseline a11y 预设（M1 任务 1.5，v3 §5：组合检查 3 条起步；a11y 纵深扩至 6 条）。
 * 全部规则默认 **shadow**（v2 §7.3）：只记录不聚合、不阻断——官方 53 语料
 * accessibility 元数据覆盖率为 0（M0 实测），enforce 会拦截全部现存生态；
 * shadow 先测量，宿主按 zone 自行升 enforce（分层单调收紧，v2 §7.1）。
 * 语义定义 = 对 WCAG 实践的静态子集 [假设，P0 校准点]，见 KAN-023。
 * 纵深三条的官方语料实测（锁定于 test/a11y-corpus.test.ts）：
 * image-alt 10、interactive-name 4（icon-only Button）、field-label 3（Slider、ChoicePicker、空串 label 的 CheckBox）——
 * 命中即真实测量（语料自身缺陷），语料变化强制重新校准。
 */
export const BASELINE_A11Y: PolicyDocument = {
  baseline: [
    {
      id: 'a11y-heading-order',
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
      check: 'interactive-focusable',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message: 'interactive element (props.action) declares accessibility.focusable=false',
    },
    {
      id: 'a11y-image-alt',
      check: 'image-alt',
      severity: 'warn',
      action: 'requireApproval',
      mode: 'shadow',
      message:
        'image has no text alternative (props.alt or accessibility.label) - decorative images must be declared (accessibility.hidden=true)',
    },
    {
      id: 'a11y-interactive-name',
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

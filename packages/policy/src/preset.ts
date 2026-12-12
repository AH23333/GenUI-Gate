import type { PolicyDocument } from './types';

/**
 * baseline a11y 预设（M1 任务 1.5，v3 §5：组合检查 3 条起步）。
 * 三条规则默认 **shadow**（v2 §7.3）：只记录不聚合、不阻断——官方 53 语料
 * accessibility 元数据覆盖率为 0（M0 实测），enforce 会拦截全部现存生态；
 * shadow 先测量，宿主按 zone 自行升 enforce（分层单调收紧，v2 §7.1）。
 * 语义定义 = 对 WCAG 实践的静态子集 [假设，P0 校准点]，见 KAN-023。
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

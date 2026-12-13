export {
  A11Y_FIELD_TYPES,
  A11Y_IMAGE_TYPES,
  BUILTIN_CHECKS,
  LANDMARK_ROLES,
  PROMPT_INJECTION_PATTERNS,
  containsPromptInjection,
  isInteractiveNode,
  isLandmarkNode,
  parseHeadingLevel,
} from './checks';
export { PolicyCompileError, compilePolicy, type CompilePolicyOptions } from './compile';
export { computeTreeContext, evaluatePolicy } from './evaluate';
export { BASELINE_A11Y, BASELINE_SECURITY } from './preset';
export type {
  Check,
  CheckRegistry,
  CompiledPolicy,
  CompiledRule,
  PolicyDocument,
  PolicyEvaluation,
  PolicyIssue,
  PolicyLayerName,
  PolicyRuleData,
  RuleMatch,
  RuleMode,
  TreeContext,
} from './types';

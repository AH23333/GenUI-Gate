export { audit, auditExitCode } from './analyze';
export { renderGithub } from './github';
export { renderHtml } from './html';
export { renderJson, renderText } from './report';
export { runCli, USAGE, type CliIo } from './cli';
export type {
  A11yBaseline,
  AuditReport,
  IssueGroup,
  RuleHit,
  RuleHitSample,
  SurfaceAudit,
} from './types';

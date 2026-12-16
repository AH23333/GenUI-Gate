/**
 * Public surface of the CDN single-file bundle (esbuild entry point;
 * `GenUIGate` global at runtime). Curated, high-level audit path first:
 * one call for host pages, primitives for power users. Types are re-exported
 * for source-level consumers; the IIFE erases them.
 */

export { audit, auditExitCode } from '../../audit/src/analyze';
export type { AuditOptions, AuditReport } from '../../audit/src/types';
export { renderJson, renderText } from '../../audit/src/report';
export { renderHtml } from '../../audit/src/html';
export { gate } from '@genui/gate';
export type { GateOptions, GateResult, VerdictAction } from '@genui/gate';
export { adaptA2UI } from '@genui/adapter-a2ui';
export { canonicalHash, sha256Hex, specHash } from '@genui/ir';
export {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
  evaluatePolicy,
} from '@genui/policy';
export type { PolicyDocument } from '@genui/policy';
export { auditWithPreset } from './preset';
export type { CdnPresetId } from './preset';

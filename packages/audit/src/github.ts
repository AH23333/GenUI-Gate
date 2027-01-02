import { snapshotAuditReport } from './report';
import type { AuditReport, RuleHit, SurfaceAudit } from './types';

/**
 * Strips all C0/C1 control characters (including DEL) from input-derived strings
 * before they reach workflow commands (same PIT-008 discipline as renderText:
 * no forged commands via embedded \r/\n, no terminal escape injection).
 */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/**
 * Escapes workflow command message data per the GitHub Actions toolkit rules.
 * safeText already strips \r/\n; the newline/carriage-return escapes remain
 * as defense in depth in case the strip is ever relaxed.
 */
function escapeCommandData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Property values additionally escape `:` and `,` (command/property separators). */
function escapePropertyValue(value: string): string {
  return escapeCommandData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function annotation(
  level: 'error' | 'warning',
  file: string,
  message: string,
): string {
  return `::${level} file=${escapePropertyValue(safeText(file))},title=GenUI%20Gate::${escapeCommandData(safeText(message))}`;
}

function hitMessage(hit: RuleHit): string {
  const shadow = hit.shadow === true ? ' [shadow]' : '';
  const first = hit.samples[0];
  const sampleSuffix = first !== undefined ? ` — ${first.nodePath}: ${first.message}` : '';
  return `${hit.ruleId} (${hit.severity}/${hit.action}${shadow}) x${hit.count}${sampleSuffix}`;
}

function surfaceAnnotations(lines: string[], surface: SurfaceAudit, file: string): void {
  if (surface.blocked) {
    lines.push(annotation('error', file, `surface "${surface.surfaceId}" BLOCKED`));
  }
  for (const hit of surface.ruleHits) {
    // Enforce-mode hits that block are errors; shadow (and non-blocking) hits
    // are warnings — recorded, never blocking (v2 §7.3).
    const level: 'error' | 'warning' = hit.action === 'block' && hit.shadow !== true ? 'error' : 'warning';
    lines.push(
      annotation(
        level,
        file,
        `surface "${surface.surfaceId}": ${hitMessage(hit)}`,
      ),
    );
  }
}

function blockReasons(report: AuditReport): string[] {
  const reasons: string[] = [];
  if (report.parseError) reasons.push('parse errors present');
  if (report.surfaceCount === 0) reasons.push('no surfaces');
  if (report.blockedSurfaceCount > 0) {
    reasons.push(`${report.blockedSurfaceCount} surface(s) blocked`);
  }
  return reasons;
}

/**
 * GitHub Actions annotations report: workflow commands on stdout so a CI run
 * of `genui-audit --github` turns blocked surfaces and enforce hits into
 * `::error` annotations (inline in PR diffs) and shadow hits / adapter issues
 * into `::warning` annotations, followed by one plain human-readable summary
 * line. Deterministic: no timestamps; the same report always renders to the
 * same bytes. `file` is the spec path as passed on the command line (GitHub
 * matches annotations against the PR diff by this path).
 */
export function renderGithub(report: AuditReport, file: string): string {
  if (typeof file !== 'string') {
    throw new RangeError('renderGithub file must be a string');
  }
  if (safeText(file).trim() === '') {
    throw new RangeError('renderGithub file must be a non-empty string');
  }
  const snapshot = snapshotAuditReport(report);
  const lines: string[] = [];
  const reasons = blockReasons(snapshot);
  if (reasons.length > 0) {
    lines.push(annotation('error', file, `BLOCK — ${reasons.join('; ')}`));
  }
  for (const surface of snapshot.surfaces) {
    surfaceAnnotations(lines, surface, file);
  }
  for (const group of snapshot.adapterIssues) {
    const first = group.samples[0];
    const sampleSuffix = first !== undefined ? ` — ${first}` : '';
    lines.push(
      annotation('warning', file, `adapter issue ${group.code} x${group.count}${sampleSuffix}`),
    );
  }
  lines.push(reasons.length === 0 ? 'GenUI Gate: PASS' : `GenUI Gate: BLOCK (${reasons.join('; ')})`);
  return `${lines.join('\n')}\n`;
}

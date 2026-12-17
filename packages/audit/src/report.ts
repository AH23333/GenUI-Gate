import type {
  A11yBaseline,
  AuditReport,
  RuleHit,
  SurfaceAudit,
} from './types';

/** Machine-readable report (JSON-safe, deterministic field order; JSON.stringify escapes control chars). */
export function renderJson(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/**
 * Strips all C0/C1 control characters (including DEL) from input-derived strings before
 * they reach the terminal: no terminal escape injection (including 8-bit CSI/OSC),
 * no forged report lines via embedded \n/\r (defense recorded as PIT-008). renderText
 * itself only ever uses \n from `lines.join('\n')`, never from input.
 */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Human-readable terminal report. No ANSI codes, no control characters, no timestamps. */
export function renderText(report: AuditReport): string {
  const lines: string[] = [];
  lines.push('GenUI Gate audit report');
  lines.push('=======================');
  lines.push('');
  lines.push(`Input: ${report.inputBytes} bytes (sha256 ${safeText(report.inputSha256)})`);
  if (report.policy !== undefined) {
    lines.push(
      `Policy: ${report.policy.ruleCount} rules (policyHash ${safeText(report.policy.policyHash)})`,
    );
  }
  lines.push('');
  lines.push(
    `Surfaces: ${report.surfaceCount} (${report.liveSurfaceCount} live), ` +
      `components: ${report.totalComponents}, nodes: ${report.totalNodes}`,
  );
  lines.push(`Adapter issues: ${report.adapterIssueCount}${report.parseError ? ' (parse errors present)' : ''}`);
  lines.push('');
  for (const surface of report.surfaces) {
    pushSurface(lines, surface);
  }
  pushIssues(lines, report);
  pushOverall(lines, report);
  return `${lines.join('\n')}\n`;
}

function pushSurface(lines: string[], surface: SurfaceAudit): void {
  const tags: string[] = [];
  if (surface.deleted) tags.push('deleted');
  if (surface.blocked) tags.push('blocked');
  const tagSuffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
  const catalogSuffix = surface.catalogId !== undefined ? ` (${safeText(surface.catalogId)})` : '';
  lines.push(`Surface "${safeText(surface.surfaceId)}"${catalogSuffix}${tagSuffix}`);
  lines.push(
    `  Components: ${surface.componentCount}, nodes: ${surface.nodeCount}, max depth: ${surface.maxDepth}`,
  );
  if (surface.irHash !== undefined) {
    lines.push(`  IR hash: ${safeText(surface.irHash)}`);
  }
  lines.push(`  Verdict: ${safeText(surface.verdict)}`);
  lines.push(`  A11y baseline: ${formatA11y(surface.a11y)}`);
  if (surface.ruleHits.length === 0) {
    lines.push('  Rule violations: none');
  } else {
    for (const hit of surface.ruleHits) {
      pushRuleHit(lines, hit);
    }
  }
  lines.push('');
}

function pushRuleHit(lines: string[], hit: RuleHit): void {
  const shadowSuffix =
    hit.shadow === true && hit.shadowAction !== undefined ? ` [shadow -> ${safeText(hit.shadowAction)}]` : '';
  lines.push(
    `  Rule: ${safeText(hit.ruleId)} (${safeText(hit.severity)}/${safeText(hit.action)}${shadowSuffix}) x${hit.count}`,
  );
  for (const sample of hit.samples) {
    lines.push(`    ${safeText(sample.nodePath)}: ${safeText(sample.message)}`);
  }
}

function formatA11y(a11y: A11yBaseline): string {
  return (
    `${a11y.nodes} nodes, ` +
    `${a11y.withAccessibility} with accessibility metadata, ` +
    `${a11y.withLabel} with label, ` +
    `${a11y.withDescription} with description, ` +
    `${a11y.withLive} live region, ` +
    `${a11y.withHidden} hidden`
  );
}

function pushIssues(lines: string[], report: AuditReport): void {
  if (report.adapterIssues.length === 0) return;
  lines.push('Adapter issues:');
  for (const group of report.adapterIssues) {
    lines.push(`  ${safeText(group.code)} x${group.count}`);
    for (const sample of group.samples) {
      lines.push(`    ${safeText(sample)}`);
    }
  }
  lines.push('');
}

function pushOverall(lines: string[], report: AuditReport): void {
  const reasons: string[] = [];
  if (report.parseError) reasons.push('parse errors present');
  if (report.surfaceCount === 0) reasons.push('no surfaces');
  if (report.blockedSurfaceCount > 0) {
    reasons.push(`${report.blockedSurfaceCount} surface(s) blocked`);
  }
  if (reasons.length === 0) {
    lines.push('Overall: PASS');
  } else {
    lines.push(`Overall: BLOCK (${reasons.join('; ')})`);
  }
}

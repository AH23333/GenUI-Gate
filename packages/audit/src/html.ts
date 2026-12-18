import { snapshotAuditReport } from './report';
import type { A11yBaseline, AuditReport, RuleHit, SurfaceAudit } from './types';

/**
 * Inline CSS for the HTML report. Authored ASCII-only, no external URLs,
 * no web fonts — the report must render identically offline. Exported so
 * sibling packages (corpus report pages) can embed the same look without
 * duplicating the stylesheet.
 */
export const HTML_CSS = `:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0 auto; max-width: 60rem; padding: 1.5rem 1rem 3rem; }
main { display: block; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; }
h2 { font-size: 1.05rem; margin: 1.6rem 0 0.5rem; border-bottom: 1px solid #8884; padding-bottom: 0.25rem; }
h3 { font-size: 1rem; margin: 0 0 0.5rem; }
h4 { font-size: 0.9rem; margin: 0.75rem 0 0.25rem; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.2rem 1.25rem; margin: 0.5rem 0; }
dt { font-weight: 600; }
dd { margin: 0; font-variant-numeric: tabular-nums; word-break: break-all; }
code { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 0.9em; background: #8882; padding: 0 0.25rem; border-radius: 3px; word-break: break-all; }
.banner { font-weight: 700; padding: 0.6rem 0.9rem; border-radius: 6px; }
.banner.pass { background: #1a7f37; color: #fff; }
.banner.block { background: #cf222e; color: #fff; }
.surface { border: 1px solid #8884; border-radius: 8px; padding: 0.75rem 1rem; margin: 0.75rem 0; }
.verdict { font-weight: 600; margin: 0.25rem 0; }
.verdict.block { color: #cf222e; }
.chip { display: inline-block; font-size: 0.75rem; font-weight: 700; border-radius: 999px; padding: 0.05rem 0.5rem; margin-left: 0.4rem; vertical-align: 1px; }
.chip.blocked { background: #cf222e22; color: #cf222e; }
.chip.deleted { background: #8883; color: inherit; }
.chip.shadow { background: #0969da22; color: #0969da; }
.hit { margin: 0.5rem 0; padding: 0.5rem 0.75rem; background: #8881; border-radius: 6px; }
.hit ul { margin: 0.35rem 0 0; padding-left: 1.2rem; }
.hit li { margin: 0.15rem 0; word-break: break-word; }
.nohits { color: #888; margin: 0.4rem 0 0.2rem; }
.footer { color: #888; font-size: 0.85rem; margin-top: 2rem; border-top: 1px solid #8884; padding-top: 0.75rem; }
@media (prefers-color-scheme: dark) {
  .banner.pass { background: #2ea043; }
  .banner.block { background: #f85149; }
  .verdict.block { color: #f85149; }
  .chip.blocked { background: #f8514922; color: #f85149; }
  .chip.shadow { background: #388bfd22; color: #58a6ff; }
}`;

/**
 * Strips all C0/C1 control characters (including DEL) from input-derived strings
 * before they reach the document (same PIT-008 discipline as renderText: no
 * forged content via embedded control characters).
 */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Full HTML entity escaping for text-node content: & < > " '. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Combined pipeline for every input-derived string rendered into the document. */
function esc(value: string): string {
  return escapeHtml(safeText(value));
}

/**
 * Self-contained HTML report: inline styles, zero scripts, zero external
 * resources — safe to attach to issues, mail, or host anywhere. All
 * input-derived strings pass the PIT-008 control-char strip plus full HTML
 * entity escaping, so hostile spec content cannot inject markup. Deterministic:
 * no timestamps, no random ids; the same report always renders to the same bytes.
 */
export function renderHtml(report: AuditReport): string {
  const parts: string[] = [];
  parts.push('<!DOCTYPE html>');
  parts.push('<html lang="en">');
  parts.push('<head>');
  parts.push('<meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  parts.push('<title>GenUI Gate audit report</title>');
  parts.push(`<style>${HTML_CSS}</style>`);
  parts.push('</head>');
  parts.push('<body>');
  parts.push(renderHtmlBody(report));
  parts.push('</body>');
  parts.push('</html>');
  return `${parts.join('\n')}\n`;
}

/**
 * The `<main>` body of the HTML report (banner, summary, surfaces, adapter
 * issues, footer) for embedding into a larger document, e.g. corpus specimen
 * pages. Same escaping discipline and byte-identical content as the inner
 * part of renderHtml; deterministic.
 */
export function renderHtmlBody(report: AuditReport): string {
  const snapshot = snapshotAuditReport(report);
  const parts: string[] = [];
  parts.push('<main>');
  parts.push('<h1>GenUI Gate audit report</h1>');
  parts.push(renderBanner(snapshot));
  parts.push(renderSummary(snapshot));
  parts.push(renderSurfaces(snapshot));
  parts.push(renderAdapterIssues(snapshot));
  parts.push(
    '<p class="footer">Generated by genui-audit - deterministic output: zero scripts, zero external resources, zero network.</p>',
  );
  parts.push('</main>');
  return parts.join('\n');
}

function renderBanner(report: AuditReport): string {
  const reasons: string[] = [];
  if (report.parseError) reasons.push('parse errors present');
  if (report.surfaceCount === 0) reasons.push('no surfaces');
  if (report.blockedSurfaceCount > 0) {
    reasons.push(`${report.blockedSurfaceCount} surface(s) blocked`);
  }
  if (reasons.length === 0) {
    return '<p class="banner pass">PASS</p>';
  }
  return `<p class="banner block">BLOCK (${esc(reasons.join('; '))})</p>`;
}

function renderSummary(report: AuditReport): string {
  const rows: string[] = [];
  rows.push('<section>');
  rows.push('<h2>Summary</h2>');
  rows.push('<dl>');
  rows.push(`<dt>Input</dt><dd>${report.inputBytes} bytes (sha256 ${esc(report.inputSha256)})</dd>`);
  if (report.policy !== undefined) {
    rows.push(
      `<dt>Policy</dt><dd>${report.policy.ruleCount} rules (policyHash ${esc(report.policy.policyHash)})</dd>`,
    );
  }
  rows.push(
    `<dt>Surfaces</dt><dd>${report.surfaceCount} (${report.liveSurfaceCount} live, ${report.blockedSurfaceCount} blocked)</dd>`,
  );
  rows.push(`<dt>Components</dt><dd>${report.totalComponents}</dd>`);
  rows.push(`<dt>Nodes</dt><dd>${report.totalNodes}</dd>`);
  rows.push(
    `<dt>Adapter issues</dt><dd>${report.adapterIssueCount}${report.parseError ? ' (parse errors present)' : ''}</dd>`,
  );
  rows.push('</dl>');
  rows.push('</section>');
  return rows.join('\n');
}

function renderSurfaces(report: AuditReport): string {
  const parts: string[] = [];
  parts.push('<section>');
  parts.push('<h2>Surfaces</h2>');
  for (const surface of report.surfaces) {
    parts.push(renderSurface(surface));
  }
  parts.push('</section>');
  return parts.join('\n');
}

function renderSurface(surface: SurfaceAudit): string {
  const chips: string[] = [];
  if (surface.deleted) chips.push('<span class="chip deleted">deleted</span>');
  if (surface.blocked) chips.push('<span class="chip blocked">blocked</span>');
  const catalogSuffix = surface.catalogId !== undefined ? ` (${esc(surface.catalogId)})` : '';
  const parts: string[] = [];
  parts.push('<article class="surface">');
  parts.push(`<h3><code>${esc(surface.surfaceId)}</code>${catalogSuffix}${chips.join('')}</h3>`);
  parts.push(`<p class="verdict${surface.blocked ? ' block' : ''}">verdict: ${esc(surface.verdict)}</p>`);
  parts.push('<dl>');
  parts.push(`<dt>Components</dt><dd>${surface.componentCount}</dd>`);
  parts.push(`<dt>Nodes</dt><dd>${surface.nodeCount} (max depth ${surface.maxDepth})</dd>`);
  if (surface.irHash !== undefined) {
    parts.push(`<dt>IR hash</dt><dd>${esc(surface.irHash)}</dd>`);
  }
  parts.push(`<dt>A11y baseline</dt><dd>${formatA11y(surface.a11y)}</dd>`);
  parts.push('</dl>');
  if (surface.ruleHits.length === 0) {
    parts.push('<p class="nohits">Rule violations: none</p>');
  } else {
    parts.push('<h4>Rule violations</h4>');
    for (const hit of surface.ruleHits) {
      parts.push(renderHit(hit));
    }
  }
  parts.push('</article>');
  return parts.join('\n');
}

function renderHit(hit: RuleHit): string {
  const shadowChip =
    hit.shadow === true && hit.shadowAction !== undefined
      ? `<span class="chip shadow">shadow -&gt; ${esc(hit.shadowAction)}</span>`
      : '';
  const parts: string[] = [];
  parts.push('<div class="hit">');
  parts.push(
    `<div><code>${esc(hit.ruleId)}</code> ${esc(hit.severity)}/${esc(hit.action)} x${hit.count}${shadowChip}</div>`,
  );
  if (hit.samples.length > 0) {
    parts.push('<ul>');
    for (const sample of hit.samples) {
      parts.push(`<li><code>${esc(sample.nodePath)}</code>: ${esc(sample.message)}</li>`);
    }
    parts.push('</ul>');
  }
  parts.push('</div>');
  return parts.join('\n');
}

function renderAdapterIssues(report: AuditReport): string {
  if (report.adapterIssues.length === 0) return '';
  const parts: string[] = [];
  parts.push('<section>');
  parts.push('<h2>Adapter issues</h2>');
  for (const group of report.adapterIssues) {
    parts.push(`<p><code>${esc(group.code)}</code> x${group.count}</p>`);
    parts.push('<ul>');
    for (const sample of group.samples) {
      parts.push(`<li>${esc(sample)}</li>`);
    }
    parts.push('</ul>');
  }
  parts.push('</section>');
  return parts.join('\n');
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

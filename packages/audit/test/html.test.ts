import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { audit } from '../src/analyze';
import { renderHtml } from '../src/html';
import type { AuditReport } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));

function official(...segments: string[]): string {
  return readFileSync(
    join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official', ...segments),
    'utf8',
  );
}

function passingReport(): AuditReport {
  return audit(official('basic-v1', '06_music-player.json'));
}

function blockedReport(): AuditReport {
  return audit(
    JSON.stringify([
      {
        version: '1.0',
        createSurface: { surfaceId: 'broken', components: [{ id: 'not-root', component: 'Text' }] },
      },
    ]),
  );
}

function parseErrorReport(): AuditReport {
  return audit('garbage');
}

/** Synthetic report whose strings mimic hostile, fully spec-author-controlled content. */
function hostileReport(): AuditReport {
  return {
    inputSha256: '<script>input</script>',
    inputBytes: 42,
    surfaceCount: 1,
    liveSurfaceCount: 1,
    blockedSurfaceCount: 1,
    totalComponents: 1,
    totalNodes: 2,
    parseError: false,
    adapterIssueCount: 1,
    adapterIssues: [
      {
        code: 'parse-error',
        count: 2,
        samples: ['<script>document.cookie="x"</script>', '\u001b[31m \u009b2J forged line \u001b[0m'],
      },
    ],
    surfaces: [
      {
        surfaceId: '<script>alert("xss")</script>',
        catalogId: '" onmouseover="alert(1)',
        deleted: false,
        componentCount: 1,
        irHash: '<img src=x onerror=alert(2)>',
        nodeCount: 2,
        maxDepth: 2,
        verdict: 'block',
        blocked: true,
        ruleHits: [
          {
            ruleId: 'evil<rule>&"quote"',
            severity: 'critical',
            action: 'block',
            count: 3,
            samples: [
              { nodePath: 'root>&<path', message: '"><img src=x onerror=alert(1)>' },
            ],
          },
          {
            ruleId: 'sec-prompt-injection-text',
            severity: 'error',
            action: 'pass',
            count: 1,
            shadow: true,
            shadowAction: 'block',
            samples: [{ nodePath: '<root>/slots.child[0]', message: 'UI text carries wording' }],
          },
        ],
        a11y: {
          nodes: 2,
          withAccessibility: 0,
          withLabel: 0,
          withDescription: 0,
          withLive: 0,
          withHidden: 0,
        },
      },
    ],
  };
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

describe('renderHtml', () => {
  it('renders a self-contained document for a passing report', () => {
    const html = renderHtml(passingReport());
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<title>GenUI Gate audit report</title>');
    expect(html).toContain('<style>');
    expect(html).toContain('<p class="banner pass">PASS</p>');
    expect(html).toContain('gallery-music-player');
    expect(html).toContain('Rule violations: none');
    expect(html.endsWith('</html>\n')).toBe(true);
  });

  it('renders a BLOCK banner with reasons for a blocked report', () => {
    const html = renderHtml(blockedReport());
    expect(html).toContain('<p class="banner block">BLOCK (1 surface(s) blocked)</p>');
    expect(html).toContain('<span class="chip blocked">blocked</span>');
  });

  it('renders parse errors and adapter issue samples', () => {
    const html = renderHtml(parseErrorReport());
    expect(html).toContain('BLOCK (parse errors present; no surfaces)');
    expect(html).toContain('<h2>Adapter issues</h2>');
    expect(html).toContain('parse-error');
  });

  it('is deterministic: the same report renders to identical bytes', () => {
    for (const report of [passingReport(), blockedReport(), hostileReport()]) {
      expect(renderHtml(report)).toBe(renderHtml(report));
    }
    expect(renderHtml(passingReport())).not.toBe(renderHtml(blockedReport()));
  });

  it('renders each rule hit with severity, action, count, samples, and shadow chips', () => {
    const html = renderHtml(hostileReport());
    expect(html).toContain('x3');
    expect(html).toContain('critical/block');
    expect(html).toContain('<span class="chip shadow">shadow -&gt; block</span>');
    expect(html).toContain('UI text carries wording');
  });

  it('renders policy provenance when a policy was evaluated and omits it otherwise', () => {
    const plain = renderHtml(passingReport());
    expect(plain).not.toContain('policyHash');

    const spec = official('basic-v1', '06_music-player.json');
    const withPolicy = audit(spec, {
      policy: () => ({ entries: [], fixRequests: [] }),
      policyMeta: { policyHash: 'c'.repeat(64), ruleCount: 3 },
    });
    const html = renderHtml(withPolicy);
    expect(html).toContain('Policy');
    expect(html).toContain('c'.repeat(64));
    expect(html).toContain('3 rules');
  });

  it('marks deleted surfaces without a blocked chip', () => {
    const report = audit(
      JSON.stringify([
        {
          version: '1.0',
          createSurface: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
        },
        { version: '1.0', deleteSurface: { surfaceId: 's' } },
      ]),
    );
    const html = renderHtml(report);
    expect(html).toContain('<span class="chip deleted">deleted</span>');
    expect(html).toContain('<p class="banner pass">PASS</p>');
    expect(html).not.toContain('chip blocked');
  });

  it('stays ASCII-only across pass, block, parse-error, and hostile reports', () => {
    for (const report of [passingReport(), blockedReport(), parseErrorReport(), hostileReport()]) {
      expect(isAscii(renderHtml(report))).toBe(true);
    }
  });
});

describe('renderHtml safety', () => {
  it('HTML-escapes every input-derived string', () => {
    const html = renderHtml(hostileReport());
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('(&quot; onmouseover=&quot;alert(1))');
    expect(html).toContain('root&gt;&amp;&lt;path');
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('evil&lt;rule&gt;&amp;&quot;quote&quot;');
    expect(html).toContain('&lt;script&gt;input&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
  });

  it('strips control characters from input-derived strings', () => {
    const html = renderHtml(hostileReport());
    expect(html).not.toContain('\u001b');
    expect(html).not.toContain('\u009b');
    expect(html).not.toContain('\u0000');
    expect(html).toContain('forged line');
  });

  it('contains zero scripts, links, or external resources', () => {
    // Structural claims hold for any report: esc() neutralizes input-derived
    // markup, so <script/<link/<iframe can only ever come from the template.
    for (const report of [passingReport(), blockedReport(), parseErrorReport()]) {
      const html = renderHtml(report);
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<link');
      expect(html).not.toContain('<iframe');
      expect(html).not.toContain('@import');
      expect(html).not.toContain('url(');
    }
    // URL claims are scoped to a clean synthetic report: real fixtures may
    // legitimately carry URLs as content (catalogId), which is text, not a
    // resource reference.
    const clean: AuditReport = {
      inputSha256: 'd'.repeat(64),
      inputBytes: 10,
      surfaceCount: 1,
      liveSurfaceCount: 1,
      blockedSurfaceCount: 0,
      totalComponents: 1,
      totalNodes: 1,
      parseError: false,
      adapterIssueCount: 0,
      adapterIssues: [],
      surfaces: [
        {
          surfaceId: 's',
          deleted: false,
          componentCount: 1,
          irHash: 'e'.repeat(64),
          nodeCount: 1,
          maxDepth: 1,
          verdict: 'pass',
          blocked: false,
          ruleHits: [],
          a11y: {
            nodes: 1,
            withAccessibility: 0,
            withLabel: 0,
            withDescription: 0,
            withLive: 0,
            withHidden: 0,
          },
        },
      ],
    };
    const html = renderHtml(clean);
    expect(html).not.toContain('http:');
    expect(html).not.toContain('https:');
    expect(html).not.toContain('src=');
  });
});

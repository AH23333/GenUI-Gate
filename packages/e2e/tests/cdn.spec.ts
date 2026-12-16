import { expect, test } from '@playwright/test';

/**
 * Real-browser verification of the shipped CDN bundle: the same artifact
 * Pages deploys at /cdn/genui-gate.iife.js. One <script> tag exposes
 * window.GenUIGate and the whole audit pipeline runs in-page - the
 * "drop it on any page" promise, tested against the factory output.
 */

interface RawComponent {
  id: string;
  component: string;
  [key: string]: unknown;
}

function comp(id: string, component: string, props: Record<string, unknown> = {}): RawComponent {
  return { id, component, ...props };
}

function surfaceSpec(surfaceId: string, components: RawComponent[]): string {
  return JSON.stringify([{ createSurface: { surfaceId, components }, version: 'v1' }]);
}

function deepChainComponents(): RawComponent[] {
  const components: RawComponent[] = [
    comp('root', 'Column', { accessibility: { role: 'main' }, lang: 'en', child: 'c1' }),
  ];
  for (let i = 1; i <= 31; i++) {
    components.push(comp(`c${i}`, 'Column', { child: `c${i + 1}` }));
  }
  components.push(comp('c32', 'Text', { text: 'Content buried 33 levels deep.' }));
  return components;
}

const PASS_SPEC = surfaceSpec('cdn-e2e-pass', [
  comp('root', 'Column', { accessibility: { role: 'main' }, lang: 'en', children: ['title', 'body'] }),
  comp('title', 'Text', { text: '# In-page, gated' }),
  comp('body', 'Text', { text: 'Audited by a single script tag.' }),
]);
const DEEP_SPEC = surfaceSpec('cdn-e2e-deep', deepChainComponents());

/** Structural slice of window.GenUIGate as used in-page (types erase before serialization). */
interface InPageReport {
  surfaces: Array<{ verdict: string }>;
  policy?: { ruleCount: number };
}
interface InPageGate {
  auditWithPreset: (raw: string, preset: string) => InPageReport;
  auditExitCode: (report: InPageReport) => number;
  renderText: (report: InPageReport) => string;
}

test('window.GenUIGate audits a passing spec in-page (a11y preset, 15 rules)', async ({ page }) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/cdn/genui-gate.iife.js' });
  const result = await page.evaluate((spec: string) => {
    const gate = (window as unknown as { GenUIGate: InPageGate }).GenUIGate;
    const report = gate.auditWithPreset(spec, 'a11y');
    return {
      exit: gate.auditExitCode(report),
      verdict: report.surfaces[0]?.verdict ?? 'missing',
      ruleCount: report.policy?.ruleCount ?? -1,
      overallPass: gate.renderText(report).includes('Overall: PASS'),
    };
  }, PASS_SPEC);
  expect(result.exit).toBe(0);
  expect(result.verdict).toBe('pass');
  expect(result.ruleCount).toBe(15);
  expect(result.overallPass).toBe(true);
});

test('window.GenUIGate blocks a 33-deep chain in-page (fail-closed limits)', async ({ page }) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/cdn/genui-gate.iife.js' });
  const result = await page.evaluate((spec: string) => {
    const gate = (window as unknown as { GenUIGate: InPageGate }).GenUIGate;
    const report = gate.auditWithPreset(spec, 'none');
    return {
      exit: gate.auditExitCode(report),
      overallBlock: gate.renderText(report).includes('Overall: BLOCK'),
      treeDepthHit: gate.renderText(report).includes('limits.tree-depth'),
    };
  }, DEEP_SPEC);
  expect(result.exit).toBe(2);
  expect(result.overallBlock).toBe(true);
  expect(result.treeDepthHit).toBe(true);
});

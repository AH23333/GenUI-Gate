import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit } from '../packages/audit/src/analyze';
import { BASELINE_A11Y, compilePolicy, evaluatePolicy } from '../packages/policy/src/index';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = join(repoRoot, 'packages/adapter-a2ui/test/fixtures/official');
const compiled = compilePolicy(BASELINE_A11Y);
const policy = (ir: Parameters<typeof evaluatePolicy>[1]) => evaluatePolicy(compiled, ir);

/** Strips all C0/C1 control characters and DEL from terminal output (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

interface Survey {
  specimenCount: number;
  groups: Record<string, number>;
  surfaceCount: number;
  liveSurfaceCount: number;
  blockedSurfaceCount: number;
  totalComponents: number;
  totalNodes: number;
  liveNodes: number;
  withAccessibility: number;
  withLabel: number;
  withDescription: number;
  withLive: number;
  withHidden: number;
  surfacesWithRuleHits: Record<string, number>;
  ruleHitCounts: Record<string, number>;
  specimenSetSha256: string;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')) files.push(path);
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function groupOf(file: string, root: string): string {
  const rel = relative(root, file).split(sep).join('/');
  return rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : 'official';
}

export function survey(root: string = fixtureRoot): Survey {
  const result: Survey = {
    specimenCount: 0,
    groups: Object.create(null) as Record<string, number>,
    surfaceCount: 0,
    liveSurfaceCount: 0,
    blockedSurfaceCount: 0,
    totalComponents: 0,
    totalNodes: 0,
    liveNodes: 0,
    withAccessibility: 0,
    withLabel: 0,
    withDescription: 0,
    withLive: 0,
    withHidden: 0,
    surfacesWithRuleHits: Object.create(null) as Record<string, number>,
    ruleHitCounts: Object.create(null) as Record<string, number>,
    specimenSetSha256: '',
  };
  const digest = createHash('sha256');
  for (const file of walk(root)) {
    const raw = readFileSync(file, 'utf8');
    const report = audit(raw, { policy });
    const group = groupOf(file, root);
    result.specimenCount += 1;
    result.groups[group] = (result.groups[group] ?? 0) + 1;
    result.surfaceCount += report.surfaceCount;
    result.liveSurfaceCount += report.liveSurfaceCount;
    result.blockedSurfaceCount += report.blockedSurfaceCount;
    result.totalComponents += report.totalComponents;
    result.totalNodes += report.totalNodes;
    digest.update(`${relative(root, file).split(sep).join('/')}\0${report.inputSha256}\n`);
    for (const surface of report.surfaces) {
      if (surface.deleted) continue;
      result.liveNodes += surface.nodeCount;
      result.withAccessibility += surface.a11y.withAccessibility;
      result.withLabel += surface.a11y.withLabel;
      result.withDescription += surface.a11y.withDescription;
      result.withLive += surface.a11y.withLive;
      result.withHidden += surface.a11y.withHidden;
      for (const hit of surface.ruleHits) {
        result.ruleHitCounts[hit.ruleId] = (result.ruleHitCounts[hit.ruleId] ?? 0) + hit.count;
        result.surfacesWithRuleHits[hit.ruleId] = (result.surfacesWithRuleHits[hit.ruleId] ?? 0) + 1;
      }
    }
  }
  result.specimenSetSha256 = digest.digest('hex');
  const lexical = ([a]: [string, number], [b]: [string, number]): number =>
    a < b ? -1 : a > b ? 1 : 0;
  result.groups = Object.fromEntries(Object.entries(result.groups).sort(lexical));
  result.surfacesWithRuleHits = Object.fromEntries(
    Object.entries(result.surfacesWithRuleHits).sort(lexical),
  );
  result.ruleHitCounts = Object.fromEntries(Object.entries(result.ruleHitCounts).sort(lexical));
  return result;
}

function main(): void {
  for (const arg of process.argv.slice(2)) {
    if (arg === '--') continue;
    process.stderr.write(`genui-survey: unknown argument "${safeText(String(arg))}"\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(survey(), null, 2)}\n`);
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  resolve(invokedPath).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
) {
  main();
}

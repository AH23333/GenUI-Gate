import { readFileSync } from 'node:fs';
import { audit } from '../../audit/src/analyze';
import { BASELINE_A11Y, BASELINE_DARKPATTERN, BASELINE_SECURITY, compilePolicy, evaluatePolicy } from '../../policy/src/index';
import type { CompiledPolicy } from '../../policy/src/index';
import { inspectLedger } from '../../tx/src/index';
import { MAX_SPEC_BYTES, type McpServerDeps, type PolicyPackName } from './server';
import { serveStdio } from './stdio';

const SERVER_NAME = 'genui-audit-mcp';

/** Builtin packs compiled once at startup; same names as the genui-audit CLI --policy flag. */
const POLICY_PACKS: Record<PolicyPackName, CompiledPolicy> = {
  a11y: compilePolicy(BASELINE_A11Y),
  security: compilePolicy(BASELINE_SECURITY),
  'dark-pattern': compilePolicy(BASELINE_DARKPATTERN),
};

function auditWithPolicy(raw: string, policy: PolicyPackName | undefined) {
  if (policy === undefined) return audit(raw);
  const compiled = POLICY_PACKS[policy];
  return audit(raw, {
    policy: (ir) => evaluatePolicy(compiled, ir),
    policyMeta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
  });
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version;
  } catch {
    // fall through to placeholder
  }
  return '0.0.0';
}

const deps: McpServerDeps = {
  serverName: SERVER_NAME,
  serverVersion: readVersion(),
  maxSpecBytes: MAX_SPEC_BYTES,
  auditSpec: auditWithPolicy,
  inspectLedger,
};

serveStdio(deps, process.stdin, process.stdout);

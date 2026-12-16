import { readFileSync } from 'node:fs';
import { inspectLedger } from '../../tx/src/index';
import { MAX_SPEC_BYTES, type McpServerDeps } from './server';
import { serveStdio } from './stdio';
import { auditWithPolicy, verifyWithPolicy } from './wiring';

const SERVER_NAME = 'genui-audit-mcp';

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
  verifyBundle: verifyWithPolicy,
};

serveStdio(deps, process.stdin, process.stdout);

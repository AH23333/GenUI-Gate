import { readFileSync } from 'node:fs';
import { audit } from '../../audit/src/analyze';
import { MAX_SPEC_BYTES, type McpServerDeps } from './server';
import { serveStdio } from './stdio';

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
  auditSpec: audit,
};

serveStdio(deps, process.stdin, process.stdout);

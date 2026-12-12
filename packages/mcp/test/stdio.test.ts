import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { TOOL_NAME, type McpServerDeps } from '../src/server';
import { serveStdio } from '../src/stdio';
import type { AuditReport } from '../../audit/src/types';
import type { JsonRpcSuccessResponse } from '../src/types';

// The end-to-end test spawns node + tsx per case; under parallel worker load
// the default 5s timeout is too tight (same observation as packages/audit).
vi.setConfig({ testTimeout: 30_000 });

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..');
const officialFixtures = join(packageRoot, '..', 'adapter-a2ui', 'test', 'fixtures', 'official');
const PASSING_SPEC = readFileSync(
  join(officialFixtures, 'basic-v1', '00_simple-text.json'),
  'utf8',
);

const STUB_REPORT: AuditReport = {
  inputSha256: '0'.repeat(64),
  inputBytes: 1,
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
      surfaceId: 'stub',
      deleted: false,
      componentCount: 1,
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

const stubDeps: McpServerDeps = {
  serverName: 'stub-server',
  serverVersion: '0.0.0-test',
  maxSpecBytes: 16 * 1024 * 1024,
  auditSpec: () => STUB_REPORT,
};

/** Runs serveStdio over PassThrough streams and returns the raw output text. */
async function runStream(lines: string[], deps: McpServerDeps = stubDeps): Promise<string> {
  const input = new PassThrough();
  const output = new PassThrough();
  let collected = '';
  output.on('data', (chunk: Buffer) => {
    collected += chunk.toString('utf8');
  });
  serveStdio(deps, input, output);
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  input.end();
  await new Promise<void>((resolve) => {
    input.on('close', () => resolve());
  });
  await new Promise((resolve) => setImmediate(resolve));
  return collected;
}

function parseLines(raw: string): JsonRpcSuccessResponse[] {
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JsonRpcSuccessResponse);
}

describe('serveStdio (in-process streams)', () => {
  it('answers requests, stays silent on notifications, one JSON per line', async () => {
    const raw = await runStream([
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","id":2,"method":"ping"}',
      '{oops',
    ]);
    const responses = parseLines(raw);
    expect(responses).toHaveLength(3);
    expect(responses[0]!.id).toBe(1);
    expect(responses[0]!.result).toHaveProperty('serverInfo');
    expect(responses[1]!.id).toBe(2);
    expect(responses[1]!.result).toEqual({});
    expect(responses[2]!.id).toBeNull();
  });

  it('handles CRLF line endings and ignores blank lines', async () => {
    const raw = await runStream([
      '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\r',
      '',
      '   ',
    ]);
    const responses = parseLines(raw);
    expect(responses).toHaveLength(1);
    expect(responses[0]!.id).toBe(1);
    expect(JSON.stringify(responses[0]!.result)).toContain(TOOL_NAME);
  });
});

describe('genui-audit-mcp (end-to-end via bin launcher)', () => {
  it('speaks the full handshake, lists tools, and audits a fixture', () => {
    const lines = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: TOOL_NAME, arguments: { spec: PASSING_SPEC } },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    ].join('\n');

    const child = spawnSync(
      process.execPath,
      [join(packageRoot, 'bin', 'genui-audit-mcp.mjs')],
      { input: `${lines}\n`, encoding: 'utf8' },
    );
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);

    const responses = parseLines(child.stdout);
    expect(responses).toHaveLength(4);
    expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4]);

    expect(responses[0]!.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'genui-audit-mcp', version: '0.1.0' },
    });

    const listed = JSON.stringify(responses[1]!.result);
    expect(listed).toContain(TOOL_NAME);

    const call = responses[2]!.result;
    expect(call).toHaveProperty('content');
    if (!('content' in call)) throw new Error('expected tools/call content');
    expect(call.content).toHaveLength(1);
    expect(call.content[0]!.type).toBe('text');
    const report = JSON.parse(call.content[0]!.text) as AuditReport;
    expect(report.parseError).toBe(false);
    expect(report.blockedSurfaceCount).toBe(0);
    expect(report.surfaceCount).toBeGreaterThan(0);

    expect(responses[3]!.result).toEqual({});
  });
});

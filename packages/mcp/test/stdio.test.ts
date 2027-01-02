import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { inspectLedger } from '../../tx/src/index';
import { TxLedger } from '../../tx/src/index';
import { LEDGER_TOOL_NAME, TOOL_NAME, type McpServerDeps } from '../src/server';
import { mcpLineByteLimitForSpecBytes, serveStdio } from '../src/stdio';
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
  inspectLedger: (input: unknown) => inspectLedger(input),
  verifyBundle: () => ({ ok: false, reason: 'bad-format', message: 'stub verify' }),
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

  it('rejects an oversized line without JSON.parse and keeps framing after it', async () => {
    const deps: McpServerDeps = { ...stubDeps, maxSpecBytes: 64 };
    const maxLineBytes = mcpLineByteLimitForSpecBytes(64);
    const raw = await runStream(
      [
        'x'.repeat(maxLineBytes + 1),
        '{"jsonrpc":"2.0","id":7,"method":"ping"}',
      ],
      deps,
    );
    const responses = parseLines(raw);
    expect(responses).toHaveLength(2);
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: `Invalid Request: line exceeds ${maxLineBytes} byte limit`,
        data: { ganpCode: 'oversize' },
      },
    });
    expect(responses[1]).toMatchObject({ jsonrpc: '2.0', id: 7, result: {} });
  });

  it('emits one oversize error for a multi-chunk giant line and resynchronizes at newline', async () => {
    const deps: McpServerDeps = { ...stubDeps, maxSpecBytes: 64 };
    const maxLineBytes = mcpLineByteLimitForSpecBytes(64);
    const input = new PassThrough();
    const output = new PassThrough();
    let collected = '';
    output.on('data', (chunk: Buffer) => {
      collected += chunk.toString('utf8');
    });
    serveStdio(deps, input, output);
    const half = Math.floor(maxLineBytes / 2);
    input.write('y'.repeat(half));
    input.write('y'.repeat(half + 10));
    input.write('n'.repeat(100));
    input.write('\n');
    input.write('{"jsonrpc":"2.0","id":8,"method":"ping"}\n');
    input.end();
    await new Promise((resolve) => setImmediate(resolve));
    const responses = parseLines(collected);
    expect(responses).toHaveLength(2);
    expect(responses[0]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(responses[1]).toMatchObject({ id: 8, result: {} });
  });

  it('sizes the frame limit for three maxSpecBytes JSON-escaped verify arguments', () => {
    const maxSpecBytes = 50_000;
    const escaped = '\u0001'.repeat(40_000);
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'genui_verify',
        arguments: { bundle: escaped, publicKey: escaped, spec: escaped },
      },
    });
    const lineBytes = Buffer.byteLength(line, 'utf8');
    expect(lineBytes).toBeGreaterThan(maxSpecBytes * 6 + 64 * 1024);
    expect(mcpLineByteLimitForSpecBytes(maxSpecBytes)).toBeGreaterThanOrEqual(lineBytes);
  });

  it('rejects invalid or non-own maxSpecBytes before attaching stream listeners', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const input = new PassThrough();
      const output = new PassThrough();
      expect(() =>
        serveStdio({ ...stubDeps, maxSpecBytes: bad } as McpServerDeps, input, output),
      ).toThrow(/positive safe integer/);
      expect(input.listenerCount('data')).toBe(0);
      expect(input.listenerCount('end')).toBe(0);
    }

    let getterReads = 0;
    const { maxSpecBytes: _ignoredGetter, ...getterRest } = stubDeps;
    const getterDeps = { ...getterRest } as McpServerDeps;
    Object.defineProperty(getterDeps, 'maxSpecBytes', {
      enumerable: true,
      get() {
        getterReads += 1;
        return 64;
      },
    });
    const getterInput = new PassThrough();
    expect(() => serveStdio(getterDeps, getterInput, new PassThrough())).toThrow(/own data property/);
    expect(getterReads).toBe(0);
    expect(getterInput.listenerCount('data')).toBe(0);

    const { maxSpecBytes: _ignoredInherited, ...inheritedRest } = stubDeps;
    const inheritedDeps = Object.assign(Object.create({ maxSpecBytes: 64 }), inheritedRest) as McpServerDeps;
    const inheritedInput = new PassThrough();
    expect(() => serveStdio(inheritedDeps, inheritedInput, new PassThrough())).toThrow(/own data property/);
    expect(inheritedInput.listenerCount('data')).toBe(0);
  });

  it('rejects non-plain deps after validating maxSpecBytes while accepting null-prototype deps', () => {
    class Deps {
      serverName = 'x';
      serverVersion = '1';
      maxSpecBytes = 64;
      auditSpec = () => null;
      inspectLedger = () => null;
      verifyBundle = () => null;
    }
    const cases: unknown[] = [
      Object.assign(new Date(0), stubDeps),
      new Deps(),
      Object.assign([], stubDeps),
    ];
    for (const deps of cases) {
      const input = new PassThrough();
      expect(() => serveStdio(deps as McpServerDeps, input, new PassThrough())).toThrow(/plain object/);
      expect(input.listenerCount('data')).toBe(0);
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, stubDeps);
    const input = new PassThrough();
    serveStdio(nullProto as unknown as McpServerDeps, input, new PassThrough());
    expect(input.listenerCount('data')).toBe(1);
  });

  it('bounds extreme safe maxSpecBytes without overflowing the line limit', () => {
    expect(mcpLineByteLimitForSpecBytes(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => mcpLineByteLimitForSpecBytes(bad)).toThrow(RangeError);
    }
  });
});

describe('genui-audit-mcp (end-to-end via bin launcher)', () => {
  it('speaks the full handshake, lists both tools, audits a fixture, and inspects a ledger', () => {
    const ledger = new TxLedger();
    ledger.append('stage', { txId: 'e2e', kind: 'probe' });
    ledger.append('commit', { txId: 'e2e', evidence: { ok: true } });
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
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: LEDGER_TOOL_NAME,
          arguments: {
            entries: JSON.stringify(ledger.getEntries()),
            expectedTipHash: ledger.tip(),
          },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    ].join('\n');

    const child = spawnSync(
      process.execPath,
      [join(packageRoot, 'bin', 'genui-audit-mcp.mjs')],
      { input: `${lines}\n`, encoding: 'utf8' },
    );
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);

    const responses = parseLines(child.stdout);
    expect(responses).toHaveLength(5);
    expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);

    expect(responses[0]!.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'genui-audit-mcp', version: '0.1.0' },
    });

    const listed = JSON.stringify(responses[1]!.result);
    expect(listed).toContain(TOOL_NAME);
    expect(listed).toContain(LEDGER_TOOL_NAME);

    const call = responses[2]!.result;
    expect(call).toHaveProperty('content');
    if (!('content' in call)) throw new Error('expected tools/call content');
    expect(call.content).toHaveLength(1);
    expect(call.content[0]!.type).toBe('text');
    const report = JSON.parse(call.content[0]!.text) as AuditReport;
    expect(report.parseError).toBe(false);
    expect(report.blockedSurfaceCount).toBe(0);
    expect(report.surfaceCount).toBeGreaterThan(0);

    const ledgerCall = responses[3]!.result;
    expect(ledgerCall).toHaveProperty('content');
    if (!('content' in ledgerCall)) throw new Error('expected tools/call content');
    expect(ledgerCall.content).toHaveLength(1);
    const inspection = JSON.parse(ledgerCall.content[0]!.text) as Record<string, unknown>;
    expect(inspection['status']).toBe('ok');
    expect(inspection['entryCount']).toBe(2);
    expect(inspection['tipHash']).toBe(ledger.tip());
    expect(inspection['tipMatches']).toBe(true);

    expect(responses[4]!.result).toEqual({});
  });
});

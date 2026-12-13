import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { audit } from '../../audit/src/analyze';
import type { AuditReport } from '../../audit/src/types';
import {
  DEFAULT_PROTOCOL_VERSION,
  MAX_SPEC_BYTES,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOL_NAME,
  handleMcpLine,
  type McpServerDeps,
} from '../src/server';
import type {
  JsonRpcErrorResponse,
  JsonRpcResponse,
  JsonRpcSuccessResponse,
  McpResult,
  McpToolsCallResult,
  McpToolsListResult,
} from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const officialFixtures = join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official');
const PASSING_SPEC = readFileSync(
  join(officialFixtures, 'basic-v1', '00_simple-text.json'),
  'utf8',
);
const BLOCKED_SPEC = JSON.stringify([
  {
    version: '1.0',
    createSurface: { surfaceId: 's', components: [{ id: 'not-root', component: 'Text' }] },
  },
]);

const STUB_REPORT: AuditReport = {
  inputSha256: 'a'.repeat(64),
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
  maxSpecBytes: MAX_SPEC_BYTES,
  auditSpec: () => STUB_REPORT,
};

const realDeps: McpServerDeps = {
  serverName: 'real-server',
  serverVersion: '0.0.0-test',
  maxSpecBytes: MAX_SPEC_BYTES,
  auditSpec: (raw) => audit(raw),
};

function send(payload: unknown, deps: McpServerDeps = stubDeps): JsonRpcResponse | undefined {
  return handleMcpLine(typeof payload === 'string' ? payload : JSON.stringify(payload), deps);
}

function expectOk(response: JsonRpcResponse | undefined): JsonRpcSuccessResponse {
  if (response === undefined || 'error' in response) {
    throw new Error(`expected a success response, got ${JSON.stringify(response)}`);
  }
  return response;
}

function expectError(response: JsonRpcResponse | undefined): JsonRpcErrorResponse {
  if (response === undefined || !('error' in response)) {
    throw new Error(`expected an error response, got ${JSON.stringify(response)}`);
  }
  return response;
}

function callResult(response: JsonRpcResponse | undefined): McpToolsCallResult {
  const ok = expectOk(response);
  if (!('content' in ok.result)) {
    throw new Error(`expected a tools/call result, got ${JSON.stringify(ok.result)}`);
  }
  return ok.result;
}

function listResult(response: JsonRpcResponse | undefined): McpToolsListResult {
  const ok = expectOk(response);
  if (!('tools' in ok.result)) {
    throw new Error(`expected a tools/list result, got ${JSON.stringify(ok.result)}`);
  }
  return ok.result;
}

function initResult(response: JsonRpcResponse | undefined): { protocolVersion: string } {
  const ok = expectOk(response);
  const result: McpResult = ok.result;
  if (!('protocolVersion' in result)) {
    throw new Error(`expected an initialize result, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe('handleMcpLine: initialize', () => {
  it('echoes each supported protocol version', () => {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      const res = initResult(
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version } }),
      );
      expect(res.protocolVersion).toBe(version);
    }
  });

  it('falls back to the default version for unknown or missing requests', () => {
    const unknown = initResult(
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }),
    );
    expect(unknown.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);

    const missing = initResult(send({ jsonrpc: '2.0', id: 2, method: 'initialize' }));
    expect(missing.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);
  });

  it('reports the injected server identity and tools capability', () => {
    const res = expectOk(
      send({ jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    );
    expect(res.id).toBe('init-1');
    expect(res.result).toEqual({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'stub-server', version: '0.0.0-test' },
    });
  });
});

describe('handleMcpLine: other methods', () => {
  it('answers ping with an empty result', () => {
    const res = expectOk(send({ jsonrpc: '2.0', id: 7, method: 'ping' }));
    expect(res.result).toEqual({});
  });

  it('never replies to notifications, known or unknown', () => {
    expect(send({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(send({ jsonrpc: '2.0', method: 'made/up' })).toBeUndefined();
  });

  it('rejects unknown request methods with -32601', () => {
    const res = expectError(send({ jsonrpc: '2.0', id: 3, method: 'resources/list' }));
    expect(res.id).toBe(3);
    expect(res.error.code).toBe(-32601);
    expect(res.error.message).toContain('resources/list');
  });
});

describe('handleMcpLine: tools/list', () => {
  it('exposes exactly one tool with a JSON Schema for spec text', () => {
    const res = listResult(send({ jsonrpc: '2.0', id: 'l', method: 'tools/list' }));
    expect(res.tools).toHaveLength(1);
    const tool = res.tools[0]!;
    expect(tool.name).toBe(TOOL_NAME);
    expect(tool.description.length).toBeGreaterThan(20);
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: {
        spec: {
          type: 'string',
          description: expect.any(String),
        },
        policy: {
          type: 'string',
          description: expect.any(String),
        },
      },
      required: ['spec'],
    });
  });
});

describe('handleMcpLine: tools/call', () => {
  it('audits a passing official fixture and returns the JSON report', () => {
    const res = callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: PASSING_SPEC } },
        },
        realDeps,
      ),
    );
    expect(res.content).toHaveLength(1);
    expect(res.content[0]!.type).toBe('text');
    const report = JSON.parse(res.content[0]!.text) as AuditReport;
    expect(report.parseError).toBe(false);
    expect(report.surfaceCount).toBeGreaterThan(0);
    expect(report.blockedSurfaceCount).toBe(0);
  });

  it('reports a blocked spec as a valid result, not an error', () => {
    const res = callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: BLOCKED_SPEC } },
        },
        realDeps,
      ),
    );
    const report = JSON.parse(res.content[0]!.text) as AuditReport;
    expect(report.blockedSurfaceCount).toBe(1);
    expect(report.surfaces[0]!.blocked).toBe(true);
  });

  it('reports unparseable spec text in-band via the report', () => {
    const res = callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: 'not json at all' } },
        },
        realDeps,
      ),
    );
    const report = JSON.parse(res.content[0]!.text) as AuditReport;
    expect(report.parseError).toBe(true);
  });

  it('is byte-deterministic for repeated calls', () => {
    const payload = {
      jsonrpc: '2.0' as const,
      id: 9,
      method: 'tools/call',
      params: { name: TOOL_NAME, arguments: { spec: BLOCKED_SPEC } },
    };
    const first = JSON.stringify(send(payload, realDeps));
    for (let i = 0; i < 3; i += 1) {
      expect(JSON.stringify(send(payload, realDeps))).toBe(first);
    }
  });

  it('rejects an unknown tool name with -32602', () => {
    const res = expectError(
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } }),
    );
    expect(res.error.code).toBe(-32602);
    expect(res.error.message).toContain('unknown tool');
  });

  it('rejects a missing or non-string spec with -32602', () => {
    const missing = expectError(
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: TOOL_NAME, arguments: {} } }),
    );
    expect(missing.error.code).toBe(-32602);
    expect(missing.error.message).toContain('spec');

    const nonString = expectError(
      send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: TOOL_NAME, arguments: { spec: 42 } },
      }),
    );
    expect(nonString.error.code).toBe(-32602);

    const noArgs = expectError(
      send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: TOOL_NAME } }),
    );
    expect(noArgs.error.code).toBe(-32602);
  });

  it('enforces the injected spec size limit', () => {
    const tightDeps: McpServerDeps = { ...realDeps, maxSpecBytes: 8 };
    const over = expectError(
      send(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: 'x'.repeat(9) } },
        },
        tightDeps,
      ),
    );
    expect(over.error.code).toBe(-32602);
    expect(over.error.message).toContain('byte limit');

    const exactly = callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: 'x'.repeat(8) } },
        },
        tightDeps,
      ),
    );
    expect(exactly.content).toHaveLength(1);
  });
});

describe('handleMcpLine: tools/call policy argument', () => {
  it('passes the optional policy pack through to the audit dependency', () => {
    const calls: Array<[string, string | undefined]> = [];
    const recordingDeps: McpServerDeps = {
      ...stubDeps,
      auditSpec: (raw, policy) => {
        calls.push([raw, policy]);
        return STUB_REPORT;
      },
    };
    callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: 'x', policy: 'security' } },
        },
        recordingDeps,
      ),
    );
    expect(calls).toEqual([['x', 'security']]);
    callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: 'y' } },
        },
        recordingDeps,
      ),
    );
    expect(calls[1]).toEqual(['y', undefined]);
    callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: 'z', policy: 'dark-pattern' } },
        },
        recordingDeps,
      ),
    );
    expect(calls[2]).toEqual(['z', 'dark-pattern']);
  });

  it('rejects an unknown policy pack with -32602', () => {
    const res = expectError(
      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: TOOL_NAME, arguments: { spec: 'x', policy: 'nope' } },
      }),
    );
    expect(res.error.code).toBe(-32602);
    expect(res.error.message).toContain('policy');
  });

  it('lists the optional policy property in the tool schema without making it required', () => {
    const res = listResult(send({ jsonrpc: '2.0', id: 4, method: 'tools/list' }));
    const tool = res.tools[0]!;
    expect(tool.inputSchema.properties['policy']).toBeDefined();
    expect(tool.inputSchema.required).toEqual(['spec']);
  });
});

describe('handleMcpLine: JSON-RPC framing', () => {
  it('rejects unparseable lines with -32700 and a null id', () => {
    const res = expectError(send('{oops'));
    expect(res.id).toBeNull();
    expect(res.error.code).toBe(-32700);
  });

  it('rejects non-object messages (arrays, scalars) with -32600', () => {
    for (const bad of ['[]', '"hi"', '3', 'null', 'true']) {
      const res = expectError(send(bad));
      expect(res.error.code).toBe(-32600);
    }
  });

  it('rejects a missing or wrong jsonrpc version with -32600', () => {
    const missing = expectError(send({ id: 1, method: 'ping' }));
    expect(missing.error.code).toBe(-32600);

    const wrong = expectError(send({ jsonrpc: '1.0', id: 2, method: 'ping' }));
    expect(wrong.error.code).toBe(-32600);
    expect(wrong.id).toBe(2);
  });

  it('rejects a missing method with -32600', () => {
    const res = expectError(send({ jsonrpc: '2.0', id: 5 }));
    expect(res.error.code).toBe(-32600);
  });

  it('rejects non-object params with -32600', () => {
    const res = expectError(send({ jsonrpc: '2.0', id: 6, method: 'ping', params: [1, 2] }));
    expect(res.error.code).toBe(-32600);
  });

  it('rejects an invalid id type with -32600 and a null response id', () => {
    const res = expectError(send({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }));
    expect(res.id).toBeNull();
    expect(res.error.code).toBe(-32600);
  });

  it('echoes string, number, and explicit null ids', () => {
    expect(expectOk(send({ jsonrpc: '2.0', id: 'abc', method: 'ping' })).id).toBe('abc');
    expect(expectOk(send({ jsonrpc: '2.0', id: 12, method: 'ping' })).id).toBe(12);
    expect(expectOk(send({ jsonrpc: '2.0', id: null, method: 'ping' })).id).toBeNull();
  });

  it('ignores blank lines, whitespace, and a UTF-8 BOM elsewhere', () => {
    expect(send('')).toBeUndefined();
    expect(send('   ')).toBeUndefined();
    expect(send('\t\n')).toBeUndefined();
    const bom = expectOk(send('\uFEFF{"jsonrpc":"2.0","id":1,"method":"ping"}'));
    expect(bom.id).toBe(1);
  });
});

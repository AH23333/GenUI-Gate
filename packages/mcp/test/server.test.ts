import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AuditReport } from '../../audit/src/types';
import { TxLedger, inspectLedger } from '../../tx/src/index';
import type { LedgerInspection, TxLedgerEntry } from '../../tx/src/index';
import { POLICY_PACKS, auditWithPolicy, verifyWithPolicy } from '../src/wiring';
import {
  DEFAULT_PROTOCOL_VERSION,
  LEDGER_TOOL_NAME,
  MAX_SPEC_BYTES,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOL_NAME,
  VERIFY_TOOL_NAME,
  handleMcpLine,
  handleMcpMessage,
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
  inspectLedger: (input: unknown) => inspectLedger(input),
  verifyBundle: () => ({ ok: false, reason: 'bad-format', message: 'stub verify' }),
};

const realDeps: McpServerDeps = {
  serverName: 'real-server',
  serverVersion: '0.0.0-test',
  maxSpecBytes: MAX_SPEC_BYTES,
  auditSpec: auditWithPolicy,
  inspectLedger: (input: unknown) => inspectLedger(input),
  verifyBundle: verifyWithPolicy,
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

  it('rejects JSON-RPC envelopes carrying symbol own keys', () => {
    const message: Record<PropertyKey, unknown> = { jsonrpc: '2.0', id: 25, method: 'ping' };
    message[Symbol('extra')] = true;
    const invalid = expectError(handleMcpMessage(message, stubDeps));
    expect(invalid.id).toBeNull();
    expect(invalid.error.code).toBe(-32600);
  });

  it('does not treat prototype-inherited members as a JSON-RPC request', () => {
    const inheritedAll = Object.create({ id: 1, jsonrpc: '2.0', method: 'ping' });
    expect(handleMcpMessage(inheritedAll, stubDeps)).toBeUndefined();

    const inheritedEnvelope = Object.assign(Object.create({ jsonrpc: '2.0', method: 'ping' }), { id: 7 });
    const invalid = expectError(handleMcpMessage(inheritedEnvelope, stubDeps));
    expect(invalid.id).toBe(7);
    expect(invalid.error.code).toBe(-32600);

    const inheritedMethod = Object.assign(Object.create({ method: 'ping' }), { jsonrpc: '2.0', id: 8 });
    expect(expectError(handleMcpMessage(inheritedMethod, stubDeps)).error.message).toContain('missing method');

    const inheritedParams = Object.assign(Object.create({ params: { name: 'genui_hello' } }), {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
    });
    expect(expectError(handleMcpMessage(inheritedParams, stubDeps)).error.code).toBe(-32602);

    const customParams = Object.assign(Object.create({ name: 'genui_hello' }), {
      arguments: { protocolVersions: ['0.1'] },
    });
    expect(expectError(handleMcpMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: customParams }, stubDeps)).error.code).toBe(-32600);

    const customArgs = Object.create({ protocolVersions: ['0.1'] });
    expect(
      expectError(
        handleMcpMessage(
          { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'genui_hello', arguments: customArgs } },
          stubDeps,
        ),
      ).error.code,
    ).toBe(-32602);
  });

  it('rejects params and tool arguments carrying symbol own keys', () => {
    const params: Record<PropertyKey, unknown> = {
      name: 'genui_hello',
      arguments: { protocolVersions: ['0.1'] },
    };
    params[Symbol('extra')] = true;
    const paramsError = expectError(
      handleMcpMessage({ jsonrpc: '2.0', id: 19, method: 'tools/call', params }, stubDeps),
    );
    expect(paramsError.error.code).toBe(-32600);
    expect(paramsError.error.message).toContain('params');

    const args: Record<PropertyKey, unknown> = { protocolVersions: ['0.1'] };
    args[Symbol('extra')] = true;
    const argsError = expectError(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'genui_hello', arguments: args } },
        stubDeps,
      ),
    );
    expect(argsError.error.code).toBe(-32602);
    expect(argsError.error.message).toContain('arguments');
  });

  it('rejects sparse protocolVersions arrays instead of negotiating past holes', () => {
    const sparse: unknown[] = [];
    sparse[1] = '0.1';
    const hello = handleMcpMessage(
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: sparse } } },
      stubDeps,
    );
    const invalid = expectError(hello);
    expect(invalid.error.code).toBe(-32602);
    expect(invalid.error.message).toContain('protocolVersions');

    const sparseOnly: unknown[] = [];
    sparseOnly[1] = '0.2';
    const unsupported = expectError(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: sparseOnly } } },
        stubDeps,
      ),
    );
    expect(unsupported.error.code).toBe(-32602);
    expect(unsupported.error.message).toContain('protocolVersions');
  });

  it('rejects protocolVersions arrays carrying extra own named or symbol properties', () => {
    for (const enumerable of [true, false]) {
      const versions = ['0.1'];
      Object.defineProperty(versions, 'extra', { value: '0.2', enumerable, configurable: true });
      const error = expectError(
        handleMcpMessage(
          { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: versions } } },
          stubDeps,
        ),
      );
      expect(error.error.code).toBe(-32602);
      expect(error.error.message).toContain('protocolVersions');
    }
    const symbolVersions = ['0.1'] as unknown as string[] & Record<symbol, string>;
    symbolVersions[Symbol('extra')] = '0.2';
    const symbolError = expectError(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: symbolVersions } } },
        stubDeps,
      ),
    );
    expect(symbolError.error.code).toBe(-32602);
    expect(symbolError.error.message).toContain('protocolVersions');
  });

  it('rejects hostile protocolVersions arrays without invoking accessors or throwing', () => {
    let reads = 0;
    const accessor: unknown[] = [];
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('protocolVersions getter must not run');
      },
    });
    accessor.length = 1;
    const invalidAccessor = expectError(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: accessor } } },
        stubDeps,
      ),
    );
    expect(invalidAccessor.error.code).toBe(-32602);
    expect(invalidAccessor.error.message).toContain('protocolVersions');
    expect(reads).toBe(0);

    const hostileProxy = new Proxy(['0.1'], {
      getOwnPropertyDescriptor(): never {
        throw new Error('descriptor trap');
      },
    });
    expect(
      expectError(
        handleMcpMessage(
          { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: hostileProxy } } },
          stubDeps,
        ),
      ).error.code,
    ).toBe(-32602);

    const revocable = Proxy.revocable(['0.1'], {});
    revocable.revoke();
    expect(
      expectError(
        handleMcpMessage(
          { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: revocable.proxy } } },
          stubDeps,
        ),
      ).error.code,
    ).toBe(-32602);
    expect(reads).toBe(0);
  });

  it('rejects forged sparse protocolVersions proxies before scanning index descriptors', () => {
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: Number(prop) === 0 ? '0.1' : '1.0',
          };
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    const error = expectError(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'genui_hello', arguments: { protocolVersions: forged } } },
        stubDeps,
      ),
    );
    expect(error.error.code).toBe(-32602);
    expect(error.error.message).toContain('protocolVersions');
    expect(reads).toBe(0);
  });

  it('returns JSON-RPC errors instead of throwing on hostile proxies and accessors', () => {
    let reads = 0;
    const accessorMethod: Record<string, unknown> = { jsonrpc: '2.0', id: 21 };
    Object.defineProperty(accessorMethod, 'method', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('method getter must not run');
      },
    });
    const invalidMethod = expectError(handleMcpMessage(accessorMethod, stubDeps));
    expect(invalidMethod.id).toBe(21);
    expect(invalidMethod.error.code).toBe(-32600);
    expect(invalidMethod.error.message).toContain('missing method');

    const accessorId: Record<string, unknown> = { jsonrpc: '2.0', method: 'ping' };
    Object.defineProperty(accessorId, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('id getter must not run');
      },
    });
    const invalidId = expectError(handleMcpMessage(accessorId, stubDeps));
    expect(invalidId.id).toBeNull();
    expect(invalidId.error.code).toBe(-32600);

    const accessorParams: Record<string, unknown> = { jsonrpc: '2.0', id: 22, method: 'ping' };
    Object.defineProperty(accessorParams, 'params', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('params getter must not run');
      },
    });
    const invalidParams = expectError(handleMcpMessage(accessorParams, stubDeps));
    expect(invalidParams.id).toBe(22);
    expect(invalidParams.error.code).toBe(-32600);

    const hostileProxy = new Proxy(
      { jsonrpc: '2.0', id: 23, method: 'ping' },
      {
        getOwnPropertyDescriptor() {
          throw new Error('descriptor trap');
        },
      },
    );
    expect(expectError(handleMcpMessage(hostileProxy, stubDeps)).error.code).toBe(-32600);

    const hostileParamsProxy = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('prototype trap');
      },
    });
    expect(
      expectError(
        handleMcpMessage(
          { jsonrpc: '2.0', id: 24, method: 'tools/call', params: hostileParamsProxy },
          stubDeps,
        ),
      ).error.code,
    ).toBe(-32600);
    expect(reads).toBe(0);
  });

  it('rejects unknown request methods with -32601', () => {
    const res = expectError(send({ jsonrpc: '2.0', id: 3, method: 'resources/list' }));
    expect(res.id).toBe(3);
    expect(res.error.code).toBe(-32601);
    expect(res.error.message).toContain('resources/list');
  });
});

describe('handleMcpLine: tools/list', () => {
  it('exposes the five GANP tools with JSON Schemas (audit + tx ledger inspect + hello + catalog + verify)', () => {
    const res = listResult(send({ jsonrpc: '2.0', id: 'l', method: 'tools/list' }));
    expect(res.tools).toHaveLength(5);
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
    const ledgerTool = res.tools[1]!;
    expect(ledgerTool.name).toBe(LEDGER_TOOL_NAME);
    expect(ledgerTool.description.length).toBeGreaterThan(20);
    expect(ledgerTool.inputSchema).toEqual({
      type: 'object',
      properties: {
        entries: {
          type: 'string',
          description: expect.any(String),
        },
        expectedTipHash: {
          type: 'string',
          description: expect.any(String),
        },
      },
      required: ['entries'],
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

  it('audits with a builtin policy pack via the shared wiring (report carries policy provenance)', () => {
    const res = callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: PASSING_SPEC, policy: 'a11y' } },
        },
        realDeps,
      ),
    );
    const report = JSON.parse(res.content[0]!.text) as AuditReport;
    expect(report.parseError).toBe(false);
    expect(report.policy).toEqual({
      policyHash: POLICY_PACKS['a11y'].policyHash,
      ruleCount: POLICY_PACKS['a11y'].rules.length,
    });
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

    // Real UTF-8 bytes, not UTF-16 code units (KAN-068): 3 CJK code units =
    // 9 real bytes → rejected by the 8-byte limit even though .length is 3.
    const cjkOver = expectError(
      send(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: '中中中' } },
        },
        tightDeps,
      ),
    );
    expect(cjkOver.error.code).toBe(-32602);
    expect(cjkOver.error.message).toContain('is 9 bytes');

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

  it('rejects whitespace-only verify public keys before calling the verifier', () => {
    let calls = 0;
    const deps: McpServerDeps = {
      ...stubDeps,
      verifyBundle: () => {
        calls += 1;
        return { ok: true, verifiedCount: 1, gateVersion: 'v', inputSha256: null, verdictChecked: false };
      },
    };
    for (const publicKey of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      const res = expectError(
        send(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: VERIFY_TOOL_NAME, arguments: { bundle: {}, publicKey } },
          },
          deps,
        ),
      );
      expect(res.error.code, JSON.stringify(publicKey)).toBe(-32602);
      expect(res.error.message, JSON.stringify(publicKey)).toContain('arguments.publicKey');
    }
    expect(calls).toBe(0);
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

  it('rejects unknown tool argument keys instead of silently ignoring typos', () => {
    // "polciy" (typo) used to be ignored: the audit ran without the requested
    // policy pack while the caller believed it was applied.
    const auditRes = expectError(
      send({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: TOOL_NAME, arguments: { spec: 'x', polciy: 'a11y' } },
      }),
    );
    expect(auditRes.error.code).toBe(-32602);
    expect(auditRes.error.message).toContain('unknown');
    const ledgerRes = expectError(
      send({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'tx_ledger_inspect', arguments: { entries: '[]', expectedTip: 'abc' } },
      }),
    );
    expect(ledgerRes.error.code).toBe(-32602);
    expect(ledgerRes.error.message).toContain('unknown');
  });

  it('lists the optional policy property in the tool schema without making it required', () => {
    const res = listResult(send({ jsonrpc: '2.0', id: 4, method: 'tools/list' }));
    const tool = res.tools[0]!;
    expect(tool.inputSchema.properties['policy']).toBeDefined();
    expect(tool.inputSchema.required).toEqual(['spec']);
  });
});

describe('handleMcpLine: tools/call tx_ledger_inspect (KAN-045)', () => {
  function buildLedger(): TxLedger {
    const ledger = new TxLedger();
    ledger.append('stage', { txId: 't1', kind: 'file-write' });
    ledger.append('commit', { txId: 't1', evidence: { path: '/tmp/x', bytes: 3 } });
    ledger.append('revert', { txId: 't1', evidence: { path: '/tmp/x', bytes: 3 } });
    return ledger;
  }

  function callLedger(
    args: Record<string, unknown>,
    deps: McpServerDeps = realDeps,
  ): Record<string, unknown> {
    const result = callResult(
      send(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: LEDGER_TOOL_NAME, arguments: args },
        },
        deps,
      ),
    );
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.type).toBe('text');
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  }

  it('inspects a real TxLedger end-to-end: ok + counts + tip', () => {
    const ledger = buildLedger();
    const report = callLedger({ entries: JSON.stringify(ledger.getEntries()) });
    expect(report).toEqual({
      status: 'ok',
      entryCount: 3,
      tipHash: ledger.tip(),
      kindCounts: { stage: 1, commit: 1, revert: 1 },
    });
  });

  it('inspects an empty ledger: ok with entryCount 0 and empty tip', () => {
    const report = callLedger({ entries: '[]' });
    expect(report).toEqual({ status: 'ok', entryCount: 0, tipHash: '', kindCounts: {} });
  });

  it('adds tipMatches true when expectedTipHash equals the witnessed tip', () => {
    const ledger = buildLedger();
    const report = callLedger({
      entries: JSON.stringify(ledger.getEntries()),
      expectedTipHash: ledger.tip(),
    });
    expect(report).toEqual({
      status: 'ok',
      entryCount: 3,
      tipHash: ledger.tip(),
      kindCounts: { stage: 1, commit: 1, revert: 1 },
      tipMatches: true,
    });
  });

  it('adds tipMatches false when the tip diverges from the witness (rewrite/truncate/extend)', () => {
    const ledger = buildLedger();
    const report = callLedger({
      entries: JSON.stringify(ledger.getEntries()),
      expectedTipHash: '0'.repeat(64),
    });
    expect(report['status']).toBe('ok');
    expect(report['tipMatches']).toBe(false);
  });

  it('omits tipMatches entirely when no expectedTipHash is given (even on an empty tip)', () => {
    const report = callLedger({ entries: '[]' });
    expect('tipMatches' in report).toBe(false);
  });

  it('reports garbage JSON in-band as parse-error, not a JSON-RPC error', () => {
    const report = callLedger({ entries: '{not json' });
    expect(report['status']).toBe('parse-error');
    expect(typeof report['message']).toBe('string');
  });

  it('reports a non-array entries value in-band as shape-error with a null entryIndex', () => {
    const report = callLedger({ entries: '{"seq": 1}' });
    expect(report).toEqual({
      status: 'shape-error',
      message: expect.stringContaining('array'),
      entryIndex: null,
    });
  });

  it('locates a malformed entry in-band with its precise entryIndex', () => {
    const entries = [...buildLedger().getEntries()] as { payload: unknown }[];
    entries[1]!.payload = undefined;
    const report = callLedger({ entries: JSON.stringify(entries) });
    expect(report).toEqual({
      status: 'shape-error',
      message: expect.stringContaining('entry 1'),
      entryIndex: 1,
    });
  });

  it('reports a tampered chain in-band as chain-broken with the first broken index', () => {
    const entries = [...buildLedger().getEntries()] as { payload: unknown }[];
    entries[0]!.payload = { tampered: true };
    const report = callLedger({ entries: JSON.stringify(entries) });
    expect(report).toEqual({
      status: 'chain-broken',
      firstBrokenIndex: 0,
      entryCount: 3,
    });
  });

  it('passes the parsed entries through to the injected inspectLedger dependency', () => {
    const calls: unknown[] = [];
    const recordingDeps: McpServerDeps = {
      ...stubDeps,
      inspectLedger: (input: unknown) => {
        calls.push(input);
        return { status: 'ok', entryCount: 0, tipHash: '', kindCounts: {} };
      },
    };
    callLedger({ entries: '[{"seq":1}]' }, recordingDeps);
    expect(calls).toEqual([[{ seq: 1 }]]);
  });

  it('rejects a missing or non-string entries argument with -32602', () => {
    const missing = expectError(
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: LEDGER_TOOL_NAME, arguments: {} },
      }),
    );
    expect(missing.error.code).toBe(-32602);
    expect(missing.error.message).toContain('entries');

    const nonString = expectError(
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: LEDGER_TOOL_NAME, arguments: { entries: 42 } },
      }),
    );
    expect(nonString.error.code).toBe(-32602);

    const noArgs = expectError(
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: LEDGER_TOOL_NAME } }),
    );
    expect(noArgs.error.code).toBe(-32602);

    const nonObjectArgs = expectError(
      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: LEDGER_TOOL_NAME, arguments: 'nope' },
      }),
    );
    expect(nonObjectArgs.error.code).toBe(-32602);
  });

  it('rejects a non-string expectedTipHash with -32602', () => {
    const res = expectError(
      send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: LEDGER_TOOL_NAME, arguments: { entries: '[]', expectedTipHash: 7 } },
      }),
    );
    expect(res.error.code).toBe(-32602);
    expect(res.error.message).toContain('expectedTipHash');
  });

  it('enforces the injected byte limit on the entries text', () => {
    const tightDeps: McpServerDeps = { ...realDeps, maxSpecBytes: 8 };
    const over = expectError(
      send(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: LEDGER_TOOL_NAME, arguments: { entries: 'x'.repeat(9) } },
        },
        tightDeps,
      ),
    );
    expect(over.error.code).toBe(-32602);
    expect(over.error.message).toContain('byte limit');

    // Ledger entries are measured in UTF-8 bytes too: two CJK characters plus
    // two ASCII bytes fit exactly; one additional byte is rejected pre-parse.
    const utf8Exactly = expectOk(
      send(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: LEDGER_TOOL_NAME, arguments: { entries: '中中xx' } },
        },
        tightDeps,
      ),
    );
    expect(callResult(utf8Exactly).content[0]?.text).toContain('parse-error');
    const utf8Over = expectError(
      send(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: LEDGER_TOOL_NAME, arguments: { entries: '中中xxx' } },
        },
        tightDeps,
      ),
    );
    expect(utf8Over.error.data).toEqual({ ganpCode: 'oversize' });
    expect(utf8Over.error.message).toContain('is 9 bytes');

    const exactly = callLedger({ entries: '[1,2,3]' }, tightDeps);
    expect(exactly['status']).toBe('shape-error');
  });

  it('is deterministic: identical requests return identical content', () => {
    const payload = {
      jsonrpc: '2.0' as const,
      id: 9,
      method: 'tools/call',
      params: {
        name: LEDGER_TOOL_NAME,
        arguments: { entries: JSON.stringify(buildLedger().getEntries()) },
      },
    };
    const first = JSON.stringify(send(payload, realDeps));
    for (let i = 0; i < 3; i += 1) {
      expect(JSON.stringify(send(payload, realDeps))).toBe(first);
    }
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

  it('rejects whitespace-only methods as missing instead of method-not-found', () => {
    for (const method of ['', '   ', '\t\n', '\u00a0', '\u2003']) {
      const res = expectError(send({ jsonrpc: '2.0', id: 51, method }));
      expect(res.error.code, JSON.stringify(method)).toBe(-32600);
      expect(res.error.message, JSON.stringify(method)).toContain('missing method');
    }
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

  it('rejects non-finite numeric ids (JSON 1e400 overflows to Infinity) with a null id', () => {
    for (const literal of ['1e400', '-1e400']) {
      const res = expectError(send(`{"jsonrpc":"2.0","id":${literal},"method":"ping"}`));
      expect(res.id).toBeNull();
      expect(res.error.code).toBe(-32600);
      expect(JSON.stringify(res)).toContain('"id":null');
    }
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

describe('wiring policy pack resolution', () => {
  it('rejects unknown and prototype-chain policy names with RangeError', () => {
    for (const bad of ['constructor', '__proto__', 'toString', 'unknown']) {
      expect(() => auditWithPolicy(PASSING_SPEC, bad as never)).toThrow(RangeError);
      expect(() =>
        verifyWithPolicy({}, { publicKeyPem: 'not a key', policy: bad as never }),
      ).toThrow(RangeError);
    }
  });
});

describe('handleMcpLine: hostile server deps descriptors', () => {
  it('returns internal JSON-RPC error for accessor-backed deps without invoking getters', () => {
    let reads = 0;
    const deps: Record<string, unknown> = { ...stubDeps };
    Object.defineProperty(deps, 'serverName', {
      enumerable: true,
      get() {
        reads += 1;
        return 'hostile';
      },
    });
    const init = expectError(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 31, method: 'initialize', params: {} },
        deps as unknown as McpServerDeps,
      ),
    );
    expect(init.id).toBe(31);
    expect(init.error.code).toBe(-32603);
    const call = expectError(
      handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: '[]' } },
        },
        deps as unknown as McpServerDeps,
      ),
    );
    expect(call.error.code).toBe(-32603);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const ping = expectOk(
      handleMcpMessage({ jsonrpc: '2.0', id: 33, method: 'ping' }, revoked as unknown as McpServerDeps),
    );
    expect(ping.id).toBe(33);
    const revokedCall = expectError(
      handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 34,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: '[]' } },
        },
        revoked as unknown as McpServerDeps,
      ),
    );
    expect(revokedCall.error.code).toBe(-32603);
    expect(reads).toBe(0);

    const ok = expectOk(
      handleMcpMessage(
        { jsonrpc: '2.0', id: 35, method: 'initialize', params: {} },
        stubDeps,
      ),
    );
    expect(ok.id).toBe(35);
  });
});

describe('handleMcpLine: maxSpecBytes deps validation', () => {
  const bigSpec = '"' + 'x'.repeat(64) + '"';

  it('rejects non-positive or non-integer maxSpecBytes instead of disabling the size guard', () => {
    // 1e21 makes `bytes > maxSpecBytes` always false (limit inert); 0/negative
    // reject every call with a misleading "over the 0 byte limit" message.
    for (const bad of [0, -1, 0.5, 1e21, Number.POSITIVE_INFINITY, Number.NaN]) {
      const deps: McpServerDeps = { ...realDeps, maxSpecBytes: bad };
      const response = expectError(
        send(
          {
            jsonrpc: '2.0',
            id: 60,
            method: 'tools/call',
            params: { name: TOOL_NAME, arguments: { spec: bigSpec } },
          },
          deps,
        ),
      );
      expect(response.error.code).toBe(-32603);
    }
  });

  it('still enforces a valid tiny limit with -32602', () => {
    const deps: McpServerDeps = { ...realDeps, maxSpecBytes: 8 };
    const response = expectError(
      send(
        {
          jsonrpc: '2.0',
          id: 61,
          method: 'tools/call',
          params: { name: TOOL_NAME, arguments: { spec: bigSpec } },
        },
        deps,
      ),
    );
    expect(response.error.code).toBe(-32602);
    expect(response.error.message).toContain('over the 8 byte limit');
  });

  it('rejects empty or whitespace-only serverName/serverVersion deps instead of announcing a blank server', () => {
    // initialize echoes serverInfo verbatim: a blank name/version is not a
    // usable MCP identity and usually means an unset env var was passed through.
    for (const bad of [
      { serverName: '' },
      { serverVersion: '' },
      { serverName: '   ' },
      { serverVersion: '\t\n' },
    ] as const) {
      const deps: McpServerDeps = { ...realDeps, ...bad };
      const res = expectError(send({ jsonrpc: '2.0', id: 62, method: 'initialize', params: {} }, deps));
      expect(res.error.code).toBe(-32603);
    }
  });

  it('rejects non-plain deps for initialize and tools/call while keeping null-prototype deps', () => {
    class Deps {
      serverName = 'class-server';
      serverVersion = '1.0.0';
      maxSpecBytes = MAX_SPEC_BYTES;
      auditSpec = realDeps.auditSpec;
      inspectLedger = realDeps.inspectLedger;
      verifyBundle = realDeps.verifyBundle;
    }
    const nonPlain: unknown[] = [
      Object.assign(new Date(0), realDeps),
      new Deps(),
      Object.assign([], realDeps),
    ];
    for (const deps of nonPlain) {
      const init = expectError(send({ jsonrpc: '2.0', id: 63, method: 'initialize', params: {} }, deps as McpServerDeps));
      expect(init.error.code).toBe(-32603);
      const call = expectError(
        send(
          {
            jsonrpc: '2.0',
            id: 64,
            method: 'tools/call',
            params: { name: TOOL_NAME, arguments: { spec: '[]' } },
          },
          deps as McpServerDeps,
        ),
      );
      expect(call.error.code).toBe(-32603);
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, realDeps);
    const ok = expectOk(send({ jsonrpc: '2.0', id: 65, method: 'initialize', params: {} }, nullProto as unknown as McpServerDeps));
    expect(ok.id).toBe(65);
  });

  it('rejects deps carrying unknown string or symbol keys (KAN-669)', () => {
    const extraString = { ...stubDeps, auditSpce: stubDeps.auditSpec } as unknown as McpServerDeps;
    const extraSymbol: Record<PropertyKey, unknown> = { ...stubDeps };
    extraSymbol[Symbol('extra')] = true;
    for (const deps of [extraString, extraSymbol as unknown as McpServerDeps]) {
      const init = expectError(send({ jsonrpc: '2.0', id: 66, method: 'initialize', params: {} }, deps));
      expect(init.error.code).toBe(-32603);
      const call = expectError(
        send(
          {
            jsonrpc: '2.0',
            id: 67,
            method: 'tools/call',
            params: { name: TOOL_NAME, arguments: { spec: '[]' } },
          },
          deps,
        ),
      );
      expect(call.error.code).toBe(-32603);
    }
    const ok = expectOk(send({ jsonrpc: '2.0', id: 68, method: 'initialize', params: {} }, stubDeps));
    expect(ok.id).toBe(68);
  });
});

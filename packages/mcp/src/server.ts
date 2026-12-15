import type { AuditReport } from '../../audit/src/types';
import type { LedgerInspection } from '../../tx/src/ledger';
import type {
  JsonRpcErrorResponse,
  JsonRpcId,
  JsonRpcResponse,
  JsonRpcSuccessResponse,
  McpInitializeResult,
  McpResult,
  McpToolDescriptor,
  McpToolsCallResult,
  McpToolsListResult,
  PingResult,
} from './types';

/** Protocol versions we can speak. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
];

/** Answered when the client requests an unknown version. */
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

/** Spec size cap; matches the genui-audit CLI's MAX_INPUT_BYTES. */
export const MAX_SPEC_BYTES = 16 * 1024 * 1024;

export const TOOL_NAME = 'audit_a2ui_spec';

export const TOOL_DESCRIPTION =
  'Run the GenUI Gate audit on an A2UI spec: parse, adapt to IR, deterministic rule checks, and ' +
  'accessibility coverage. Returns a JSON report with per-surface verdicts (pass/warn/block), rule ' +
  'violations with node paths, adapter issues, and a11y stats. A blocked verdict is not a tool ' +
  'error: read the ruleHits, fix the spec, and call again. Optional policy: "a11y" (baseline ' +
  'accessibility), "security" (prompt injection + cloaked text), or "dark-pattern" (fake urgency / ' +
  'fake scarcity / confirmshaming, DSA/FTC) — all record shadow hits ' +
  '(ruleHits with shadow/shadowAction) without blocking.';

/** Builtin policy pack names accepted by the tool's optional `policy` argument. */
export type PolicyPackName = 'a11y' | 'security' | 'dark-pattern';

export const LEDGER_TOOL_NAME = 'tx_ledger_inspect';

export const LEDGER_TOOL_DESCRIPTION =
  'Forensically inspect a @genui/tx action ledger (hash-chained agent action journal): verify the chain, ' +
  'count entries per kind, and report the tip hash. Pass the ledger entries as JSON text (the array produced ' +
  'by TxLedger.getEntries / fromEntries round-trip). Shape problems and a broken chain are RESULTS, not tool ' +
  'errors: status is "ok" (entryCount / tipHash / kindCounts), "shape-error" (entryIndex), or "chain-broken" ' +
  '(firstBrokenIndex). Optional expectedTipHash: compare against an externally witnessed tip to detect ' +
  'rewrites after the fact (tipMatches).';

type JsonObject = Record<string, unknown>;

/**
 * Real UTF-8 byte length (the CLI measures file size on disk; a JS string's
 * `.length` counts UTF-16 code units — 16 MiB of CJK code units is 48 MiB of
 * real bytes, 3x over the limit, probe-verified). TextEncoder keeps the core
 * pure (no node:crypto) while measuring the same unit the CLI does.
 */
const utf8 = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8.encode(text).length;
}

/** Injected dependencies for the MCP server core (pure, no I/O). */
export interface McpServerDeps {
  serverName: string;
  serverVersion: string;
  maxSpecBytes: number;
  auditSpec: (raw: string, policy: PolicyPackName | undefined) => AuditReport;
  /** tx 取证检查（切片 6）：不可信输入 → 判别联合结果（永不抛——tx inspectLedger 契约） */
  inspectLedger: (input: unknown) => LedgerInspection;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function okResponse(id: JsonRpcId, result: McpResult): JsonRpcSuccessResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcErrorResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/**
 * Handle one line of newline-delimited JSON-RPC input. Returns the response
 * to write back, or undefined for notifications, blank lines, and other
 * messages that never get a reply. Pure and synchronous.
 */
export function handleMcpLine(line: string, deps: McpServerDeps): JsonRpcResponse | undefined {
  const trimmed = (line.startsWith('\uFEFF') ? line.slice(1) : line).trim();
  if (trimmed === '') return undefined;
  let message: unknown;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return errorResponse(null, PARSE_ERROR, 'Parse error');
  }
  return handleMcpMessage(message, deps);
}

export function handleMcpMessage(message: unknown, deps: McpServerDeps): JsonRpcResponse | undefined {
  if (!isJsonObject(message)) {
    return errorResponse(null, INVALID_REQUEST, 'Invalid Request: expected a JSON-RPC 2.0 object');
  }
  // Notifications (no id member) never get a reply, even when malformed.
  if (!('id' in message)) return undefined;
  const rawId: unknown = message['id'];
  if (rawId !== null && typeof rawId !== 'string' && typeof rawId !== 'number') {
    return errorResponse(null, INVALID_REQUEST, 'Invalid Request: id must be a string, number, or null');
  }
  const id: JsonRpcId = rawId;
  if (message['jsonrpc'] !== '2.0') {
    return errorResponse(id, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
  }
  const method: unknown = message['method'];
  if (typeof method !== 'string' || method === '') {
    return errorResponse(id, INVALID_REQUEST, 'Invalid Request: missing method');
  }
  const rawParams: unknown = message['params'];
  let params: JsonObject | undefined;
  if (rawParams === undefined || rawParams === null) {
    params = undefined;
  } else if (isJsonObject(rawParams)) {
    params = rawParams;
  } else {
    return errorResponse(id, INVALID_REQUEST, 'Invalid Request: params must be an object');
  }
  return dispatchRequest(method, params, id, deps);
}

function dispatchRequest(
  method: string,
  params: JsonObject | undefined,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  switch (method) {
    case 'initialize':
      return handleInitialize(params, id, deps);
    case 'ping': {
      const result: PingResult = {};
      return okResponse(id, result);
    }
    case 'tools/list': {
      const result: McpToolsListResult = { tools: [auditToolDescriptor(), ledgerToolDescriptor()] };
      return okResponse(id, result);
    }
    case 'tools/call':
      return handleToolsCall(params, id, deps);
    default:
      return errorResponse(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

function handleInitialize(
  params: JsonObject | undefined,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  const requested: unknown = params?.['protocolVersion'];
  const protocolVersion =
    typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
  const result: McpInitializeResult = {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: deps.serverName, version: deps.serverVersion },
  };
  return okResponse(id, result);
}

function handleToolsCall(
  params: JsonObject | undefined,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  if (params === undefined) {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: expected { name, arguments }');
  }
  const name: unknown = params['name'];
  if (name === TOOL_NAME) return handleAuditCall(params, id, deps);
  if (name === LEDGER_TOOL_NAME) return handleLedgerCall(params, id, deps);
  return errorResponse(id, INVALID_PARAMS, 'Invalid params: unknown tool');
}

function handleAuditCall(
  params: JsonObject,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  const args: unknown = params['arguments'];
  let argsObj: JsonObject | undefined;
  if (args === undefined || args === null) {
    argsObj = undefined;
  } else if (isJsonObject(args)) {
    argsObj = args;
  } else {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments must be an object');
  }
  const spec: unknown = argsObj?.['spec'];
  if (typeof spec !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.spec must be a string containing the A2UI spec text');
  }
  const specBytes = utf8ByteLength(spec);
  if (specBytes > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: spec is ${specBytes} bytes, over the ${deps.maxSpecBytes} byte limit`);
  }
  const rawPolicy: unknown = argsObj?.['policy'];
  let policy: PolicyPackName | undefined;
  if (rawPolicy === undefined) {
    policy = undefined;
  } else if (rawPolicy === 'a11y' || rawPolicy === 'security' || rawPolicy === 'dark-pattern') {
    policy = rawPolicy;
  } else {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.policy must be "a11y", "security", or "dark-pattern"');
  }
  const report = deps.auditSpec(spec, policy);
  const result: McpToolsCallResult = {
    content: [{ type: 'text', text: JSON.stringify(report) }],
  };
  return okResponse(id, result);
}

/**
 * tx_ledger_inspect（切片 6a：MCP 链取证）。与 audit 工具同哲学：
 * 垃圾输入是带内结果（parse-error / shape-error / chain-broken），
 * JSON-RPC 错误只留给协议级违规（参数类型错 / 超限 / 未知工具）。
 * expectedTipHash 见证比对在 MCP 层做：ok 链时结果附 tipMatches。
 */
function handleLedgerCall(
  params: JsonObject,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  const args: unknown = params['arguments'];
  let argsObj: JsonObject | undefined;
  if (args === undefined || args === null) {
    argsObj = undefined;
  } else if (isJsonObject(args)) {
    argsObj = args;
  } else {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments must be an object');
  }
  const entries: unknown = argsObj?.['entries'];
  if (typeof entries !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.entries must be a string containing the ledger entries JSON');
  }
  const entriesBytes = utf8ByteLength(entries);
  if (entriesBytes > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: entries is ${entriesBytes} bytes, over the ${deps.maxSpecBytes} byte limit`);
  }
  const rawExpectedTip: unknown = argsObj?.['expectedTipHash'];
  let expectedTipHash: string | undefined;
  if (rawExpectedTip === undefined) {
    expectedTipHash = undefined;
  } else if (typeof rawExpectedTip === 'string') {
    expectedTipHash = rawExpectedTip;
  } else {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.expectedTipHash must be a string');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(entries);
  } catch {
    const result: McpToolsCallResult = {
      content: [{ type: 'text', text: JSON.stringify({ status: 'parse-error', message: 'entries is not valid JSON' }) }],
    };
    return okResponse(id, result);
  }
  const inspection = deps.inspectLedger(parsed);
  let text: string;
  if (inspection.status === 'ok' && expectedTipHash !== undefined) {
    text = JSON.stringify({ ...inspection, tipMatches: inspection.tipHash === expectedTipHash });
  } else {
    text = JSON.stringify(inspection);
  }
  const result: McpToolsCallResult = {
    content: [{ type: 'text', text }],
  };
  return okResponse(id, result);
}

function auditToolDescriptor(): McpToolDescriptor {
  return {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        spec: {
          type: 'string',
          description:
            'A2UI spec text: a single message object, an array of messages, or newline-delimited JSONL — the same formats the genui-audit CLI accepts.',
        },
        policy: {
          type: 'string',
          description:
            'Optional policy pack evaluated against every surface: "a11y" (baseline accessibility), "security" (prompt injection + cloaked text), or "dark-pattern" (fake urgency / fake scarcity / confirmshaming, DSA/FTC). Shadow hits are recorded into ruleHits without blocking.',
        },
      },
      required: ['spec'],
    },
  };
}

function ledgerToolDescriptor(): McpToolDescriptor {
  return {
    name: LEDGER_TOOL_NAME,
    description: LEDGER_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        entries: {
          type: 'string',
          description:
            'Ledger entries as JSON text: the array produced by TxLedger.getEntries() (one {seq, kind, payload, prevHash, hash} object per entry), read from wherever the host persisted it.',
        },
        expectedTipHash: {
          type: 'string',
          description:
            'Optional tip hash witnessed earlier (e.g. recorded at session end or published). With an ok chain the result carries tipMatches: whether the inspected tip still equals it — false means the ledger was rewritten, truncated, or extended after the witness.',
        },
      },
      required: ['entries'],
    },
  };
}

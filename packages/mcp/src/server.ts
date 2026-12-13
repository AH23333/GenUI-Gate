import type { AuditReport } from '../../audit/src/types';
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

type JsonObject = Record<string, unknown>;

/** Injected dependencies for the MCP server core (pure, no I/O). */
export interface McpServerDeps {
  serverName: string;
  serverVersion: string;
  maxSpecBytes: number;
  auditSpec: (raw: string, policy: PolicyPackName | undefined) => AuditReport;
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
      const result: McpToolsListResult = { tools: [toolDescriptor()] };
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
  if (params['name'] !== TOOL_NAME) {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: unknown tool');
  }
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
  if (spec.length > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: spec is ${spec.length} bytes, over the ${deps.maxSpecBytes} byte limit`);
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

function toolDescriptor(): McpToolDescriptor {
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

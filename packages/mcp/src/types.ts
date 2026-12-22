import type { AuditReport } from '../../audit/src/types';

/** JSON-RPC 2.0 id: string, number, or null (null only when the id is undetectable). */
export type JsonRpcId = string | number | null;

/** Closed GANP v0.1 protocol error vocabulary carried in JSON-RPC error.data. */
export type GanpProtocolErrorCode =
  | 'unsupported-version'
  | 'not-negotiated'
  | 'unsupported-capability'
  | 'unsupported-policy'
  | 'oversize'
  | 'invalid-params';

/** JSON-RPC 2.0 error object. */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: { ganpCode: GanpProtocolErrorCode };
}

export interface McpServerInfo {
  name: string;
  version: string;
}

/** Result of the `initialize` method. */
export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: { tools: Record<string, never> };
  serverInfo: McpServerInfo;
}

export interface McpToolPropertySchema {
  type: 'string' | 'object' | 'array' | readonly ('string' | 'object')[];
  description: string;
  /** Present iff type is 'array': the schema of each item. */
  items?: { type: 'string' };
}

/** JSON Schema (subset) describing a tool's arguments. */
export interface McpToolInputSchema {
  type: 'object';
  properties: Record<string, McpToolPropertySchema>;
  required: string[];
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: McpToolInputSchema;
}

/** Result of the `tools/list` method. */
export interface McpToolsListResult {
  tools: McpToolDescriptor[];
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

/** Result of the `tools/call` method. A blocked audit is a valid result, not an error. */
export interface McpToolsCallResult {
  content: McpTextContent[];
}

/** Result of `ping` — always an empty object. */
export interface PingResult {}

export type McpResult =
  | McpInitializeResult
  | McpToolsListResult
  | McpToolsCallResult
  | PingResult;

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: McpResult;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

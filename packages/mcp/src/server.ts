import type { AuditBundleCheck } from '../../audit/src/attest';
import type { AuditReport } from '../../audit/src/types';
import type { LedgerInspection } from '../../tx/src/ledger';
import type {
  JsonRpcErrorResponse,
  JsonRpcId,
  JsonRpcResponse,
  JsonRpcSuccessResponse,
  GanpProtocolErrorCode,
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
  'fake scarcity / confirmshaming, DSA/FTC) — annotation-dependent hits are recorded in shadow mode ' +
  '(ruleHits with shadow/shadowAction); the a11y pack also enforces four structural contradictions that block.';

/** Builtin policy pack names accepted by the tool's optional `policy` argument. */
export type PolicyPackName = 'a11y' | 'security' | 'dark-pattern';

export const LEDGER_TOOL_NAME = 'tx_ledger_inspect';

/** GANP protocol versions this server can speak (Gate-Agent Negotiation Protocol, docs/ganp/). */
export const GANP_PROTOCOL_VERSIONS: readonly string[] = ['0.1'];

export const HELLO_TOOL_NAME = 'genui_hello';

export const HELLO_TOOL_DESCRIPTION =
  'GANP hello: negotiate the Gate-Agent protocol version (fail-closed — no overlap, no conversation) ' +
  'and exchange capabilities and limits. The result declares which policy packs the audit tool accepts, ' +
  'whether this gate vouches for a component catalog (it does not: it judges structure, catalog: false), ' +
  'and the byte limits enforced before deep processing.';

export const CATALOG_TOOL_NAME = 'genui_catalog';

export const CATALOG_TOOL_DESCRIPTION =
  'GANP catalog: refused by this deployment. This gate declares catalog: false in genui_hello — it judges ' +
  'structure and has no component catalog to vouch for (the renderer owns the catalog; this gate audits ' +
  'whatever component vocabulary the spec carries). Calling this tool returns unsupported-capability.';

export const VERIFY_TOOL_NAME = 'genui_verify';

export const VERIFY_TOOL_DESCRIPTION =
  'GANP verify: verify a signed audit attestation bundle (ed25519, from genui-audit --attest) against a public ' +
  'key, in-band — an unverifiable bundle is a normal result with a stable reason code (bad-format / ' +
  'bad-signature / input-mismatch / missing-surface / extra-attestation / verdict-mismatch / policy-required / ' +
  'policy-mismatch), never a tool error. Pass the bundle as a JSON object or JSON text plus the verification ' +
  'public key (PEM). Optionally pass the original spec (and the policy pack name it was audited with) to re-run ' +
  'the audit and check verdict reproducibility — a policy-signed bundle fails closed without it (policy-required).';

/** Options for the injected GANP verify capability (policy pack resolved by the wiring layer). */
export interface VerifyToolOptions {
  publicKeyPem: string;
  rawSpec?: string;
  policy?: PolicyPackName;
}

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
  /**
   * GANP verify（genui_verify）：签名 bundle 验证 → in-band 判别联合结果。
   * 不可解析公钥是调用方问题（fail-loud，@genui/attest 契约）——由 handler 捕获映射为 JSON-RPC 错误。
   */
  verifyBundle: (bundle: unknown, options: VerifyToolOptions) => AuditBundleCheck;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

function snapshotDeps(deps: unknown): McpServerDeps | null {
  if (deps === null || typeof deps !== 'object') return null;
  let depsProto: object | null;
  try {
    depsProto = Object.getPrototypeOf(deps);
  } catch {
    return null;
  }
  if (depsProto !== Object.prototype && depsProto !== null) return null;
  const target = deps;
  let depKeys: (string | symbol)[];
  try {
    depKeys = Reflect.ownKeys(target);
  } catch {
    return null;
  }
  const allowedDepKeys: ReadonlySet<string> = new Set([
    'serverName',
    'serverVersion',
    'maxSpecBytes',
    'auditSpec',
    'inspectLedger',
    'verifyBundle',
  ]);
  for (const key of depKeys) {
    // JSON config cannot carry symbol keys, and a misspelled dependency name
    // must fail closed instead of being silently ignored alongside valid ones.
    if (typeof key !== 'string' || !allowedDepKeys.has(key)) return null;
  }
  const read = (key: string): { ok: true; value: unknown } | { ok: false } => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(target, key);
    } catch {
      return { ok: false };
    }
    if (descriptor === undefined || !('value' in descriptor)) return { ok: false };
    return { ok: true, value: descriptor.value };
  };
  const serverName = read('serverName');
  if (!serverName.ok || typeof serverName.value !== 'string' || serverName.value.trim() === '') return null;
  const serverVersion = read('serverVersion');
  if (!serverVersion.ok || typeof serverVersion.value !== 'string' || serverVersion.value.trim() === '') {
    return null;
  }
  const maxSpecBytes = read('maxSpecBytes');
  // A non-positive or non-integer limit either rejects every call ("over the 0
  // byte limit") or, at 1e21, makes `bytes > maxSpecBytes` always false and
  // silently disables the size guard — fail closed on the deps instead.
  if (
    !maxSpecBytes.ok ||
    typeof maxSpecBytes.value !== 'number' ||
    !Number.isSafeInteger(maxSpecBytes.value) ||
    maxSpecBytes.value <= 0
  ) {
    return null;
  }
  const auditSpec = read('auditSpec');
  if (!auditSpec.ok || typeof auditSpec.value !== 'function') return null;
  const inspectLedger = read('inspectLedger');
  if (!inspectLedger.ok || typeof inspectLedger.value !== 'function') return null;
  const verifyBundle = read('verifyBundle');
  if (!verifyBundle.ok || typeof verifyBundle.value !== 'function') return null;
  return {
    serverName: serverName.value,
    serverVersion: serverVersion.value,
    maxSpecBytes: maxSpecBytes.value,
    auditSpec: auditSpec.value as McpServerDeps['auditSpec'],
    inspectLedger: inspectLedger.value as McpServerDeps['inspectLedger'],
    verifyBundle: verifyBundle.value as McpServerDeps['verifyBundle'],
  };
}

const ACCESSOR_FIELD = Symbol('accessor-field');

interface MessageSnapshot {
  keys: Set<string>;
  values: JsonObject;
}

function snapshotMessage(value: unknown): MessageSnapshot | null {
  if (typeof value !== 'object' || value === null) return null;
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return null;
  }
  if (isArray) return null;
  let names: (string | symbol)[];
  try {
    names = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  const keys = new Set<string>();
  const values = Object.create(null) as JsonObject;
  for (const key of names) {
    // JSON-RPC envelopes are JSON objects: symbol members cannot cross the
    // wire, so accepting one here would silently change the direct API input.
    if (typeof key !== 'string') return null;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return null;
    }
    if (descriptor === undefined) return null;
    keys.add(key);
    Object.defineProperty(values, key, {
      value: 'value' in descriptor ? descriptor.value : ACCESSOR_FIELD,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return { keys, values };
}

function isJsonObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    // JSON objects are plain data (or null-prototype maps); a custom prototype could
    // smuggle inherited params/arguments fields past explicit JSON shape checks.
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function snapshotJsonRecord(value: unknown): JsonObject | null {
  if (!isJsonObject(value)) return null;
  let names: (string | symbol)[];
  try {
    names = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  const record: JsonObject = {};
  for (const key of names) {
    // JSON object keys are strings: symbol-keyed params/arguments cannot be
    // serialized and must fail closed instead of being silently dropped.
    if (typeof key !== 'string') return null;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return null;
    }
    if (descriptor === undefined || !('value' in descriptor)) return null;
    Object.defineProperty(record, key, {
      value: descriptor.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return record;
}

function snapshotStringArray(value: unknown): string[] | null {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return null;
  }
  if (!isArray) return null;
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(value as object, 'length');
  } catch {
    return null;
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value <= 0
  ) {
    return null;
  }
  const values: string[] = [];
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    return null;
  }
  let indexCount = 0;
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (
        Number.isSafeInteger(index) &&
        index >= 0 &&
        index < lengthDescriptor.value &&
        String(index) === key
      ) {
        indexCount += 1;
        continue;
      }
    }
    return null;
  }
  // Sparse arrays/proxies must be rejected before scanning length descriptors.
  if (indexCount !== lengthDescriptor.value) return null;
  for (let i = 0; i < lengthDescriptor.value; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value as object, String(i));
    } catch {
      return null;
    }
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'string' ||
      descriptor.value.trim() === ''
    ) {
      return null;
    }
    values.push(descriptor.value);
  }
  return values;
}

function okResponse(id: JsonRpcId, result: McpResult): JsonRpcSuccessResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  ganpCode?: GanpProtocolErrorCode,
): JsonRpcErrorResponse {
  const causeCode = ganpCode ?? (code === INVALID_PARAMS ? 'invalid-params' : undefined);
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(causeCode !== undefined ? { data: { ganpCode: causeCode } } : {}) },
  };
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
  const snapshot = snapshotMessage(message);
  if (snapshot === null) {
    return errorResponse(null, INVALID_REQUEST, 'Invalid Request: expected a JSON-RPC 2.0 object');
  }
  // Notifications (no own id member) never get a reply, even when malformed.
  // JSON is prototype-free, so inherited members must not be treated as request fields.
  if (!snapshot.keys.has('id')) return undefined;
  const rawId: unknown = snapshot.values['id'];
  if (
    rawId !== null &&
    typeof rawId !== 'string' &&
    !(typeof rawId === 'number' && Number.isFinite(rawId))
  ) {
    return errorResponse(null, INVALID_REQUEST, 'Invalid Request: id must be a string, finite number, or null');
  }
  const id: JsonRpcId = rawId;
  const jsonrpc = snapshot.keys.has('jsonrpc') ? snapshot.values['jsonrpc'] : undefined;
  if (jsonrpc !== '2.0') {
    return errorResponse(id, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
  }
  const method: unknown = snapshot.keys.has('method') ? snapshot.values['method'] : undefined;
  if (typeof method !== 'string' || method.trim() === '') {
    return errorResponse(id, INVALID_REQUEST, 'Invalid Request: missing method');
  }
  const rawParams: unknown = snapshot.keys.has('params') ? snapshot.values['params'] : undefined;
  let params: JsonObject | undefined;
  if (rawParams === undefined || rawParams === null) {
    params = undefined;
  } else {
    const paramsSnapshot = snapshotJsonRecord(rawParams);
    if (paramsSnapshot === null) {
      return errorResponse(id, INVALID_REQUEST, 'Invalid Request: params must be an object');
    }
    params = paramsSnapshot;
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
    case 'initialize': {
      const safeDeps = snapshotDeps(deps);
      if (safeDeps === null) {
        return errorResponse(id, INTERNAL_ERROR, 'Internal error: server dependencies are not readable');
      }
      return handleInitialize(params, id, safeDeps);
    }
    case 'ping': {
      const result: PingResult = {};
      return okResponse(id, result);
    }
    case 'tools/list': {
      const result: McpToolsListResult = {
        tools: [
          auditToolDescriptor(),
          ledgerToolDescriptor(),
          helloToolDescriptor(),
          catalogToolDescriptor(),
          verifyToolDescriptor(),
        ],
      };
      return okResponse(id, result);
    }
    case 'tools/call': {
      const safeDeps = snapshotDeps(deps);
      if (safeDeps === null) {
        return errorResponse(id, INTERNAL_ERROR, 'Internal error: server dependencies are not readable');
      }
      return handleToolsCall(params, id, safeDeps);
    }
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
  if (name === HELLO_TOOL_NAME) return handleHelloCall(params, id, deps);
  if (name === CATALOG_TOOL_NAME) return handleCatalogCall(id);
  if (name === VERIFY_TOOL_NAME) return handleVerifyCall(params, id, deps);
  return errorResponse(id, INVALID_PARAMS, 'Invalid params: unknown tool');
}

/** Strip a leading UTF-8 BOM so Windows-saved JSON text arguments parse (parity with the line reader). */
function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function findUnknownArgumentKey(argsObj: JsonObject | undefined, known: readonly string[]): string | null {
  if (argsObj === undefined) return null;
  let keys: string[];
  try {
    keys = Object.keys(argsObj);
  } catch {
    return '<unreadable>';
  }
  for (const key of keys) {
    // A misspelled argument key ("polciy", "expectedTip") used to be ignored:
    // the tool ran without the policy pack or tip witness the caller requested.
    if (!known.includes(key)) return key;
  }
  return null;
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
  } else {
    const argsSnapshot = snapshotJsonRecord(args);
    if (argsSnapshot === null) {
      return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    argsObj = argsSnapshot;
  }
  const unknownKey = findUnknownArgumentKey(argsObj, ['spec', 'policy']);
  if (unknownKey !== null) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: arguments has unknown key "${unknownKey}" (known: spec, policy)`);
  }
  const spec: unknown = argsObj?.['spec'];
  if (typeof spec !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.spec must be a string containing the A2UI spec text');
  }
  const specBytes = utf8ByteLength(spec);
  if (specBytes > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: spec is ${specBytes} bytes, over the ${deps.maxSpecBytes} byte limit`, 'oversize');
  }
  const rawPolicy: unknown = argsObj?.['policy'];
  let policy: PolicyPackName | undefined;
  if (rawPolicy === undefined) {
    policy = undefined;
  } else if (rawPolicy === 'a11y' || rawPolicy === 'security' || rawPolicy === 'dark-pattern') {
    policy = rawPolicy;
  } else if (typeof rawPolicy !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.policy must be a string');
  } else {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.policy must be "a11y", "security", or "dark-pattern"', 'unsupported-policy');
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
  } else {
    const argsSnapshot = snapshotJsonRecord(args);
    if (argsSnapshot === null) {
      return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    argsObj = argsSnapshot;
  }
  const unknownLedgerKey = findUnknownArgumentKey(argsObj, ['entries', 'expectedTipHash']);
  if (unknownLedgerKey !== null) {
    return errorResponse(
      id,
      INVALID_PARAMS,
      `Invalid params: arguments has unknown key "${unknownLedgerKey}" (known: entries, expectedTipHash)`,
    );
  }
  const entries: unknown = argsObj?.['entries'];
  if (typeof entries !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.entries must be a string containing the ledger entries JSON');
  }
  const entriesBytes = utf8ByteLength(entries);
  if (entriesBytes > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: entries is ${entriesBytes} bytes, over the ${deps.maxSpecBytes} byte limit`, 'oversize');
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
    parsed = JSON.parse(stripBom(entries));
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

/**
 * genui_hello（GANP hello）：版本协商 fail-closed（无交集即拒，无静默回退——GANP-F1），
 * 能力与限额作为数据交换。协议错误走 JSON-RPC 错误（MCP 绑定纪律：域结果是工具结果，
 * 协议违规是 JSON-RPC 错误）。
 */
function handleHelloCall(
  params: JsonObject | undefined,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  const args: unknown = params?.['arguments'];
  let argsObj: JsonObject | undefined;
  if (args === undefined || args === null) {
    argsObj = undefined;
  } else {
    const argsSnapshot = snapshotJsonRecord(args);
    if (argsSnapshot === null) {
      return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    argsObj = argsSnapshot;
  }
  const unknownHelloKey = findUnknownArgumentKey(argsObj, ['protocolVersions', 'agent']);
  if (unknownHelloKey !== null) {
    return errorResponse(
      id,
      INVALID_PARAMS,
      `Invalid params: arguments has unknown key "${unknownHelloKey}" (known: protocolVersions, agent)`,
    );
  }
  const rawVersions: unknown = argsObj?.['protocolVersions'];
  const offered = snapshotStringArray(rawVersions);
  if (offered === null) {
    return errorResponse(
      id,
      INVALID_PARAMS,
      'Invalid params: arguments.protocolVersions must be a non-empty array of protocol version strings',
    );
  }
  const rawAgent: unknown = argsObj?.['agent'];
  if (rawAgent !== undefined && !isJsonObject(rawAgent)) {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.agent must be an object');
  }
  const selected = GANP_PROTOCOL_VERSIONS.find((version) => offered.includes(version));
  if (selected === undefined) {
    return errorResponse(
      id,
      INVALID_PARAMS,
      `Invalid params: unsupported-version: none of the offered protocol versions are supported (supported: ${GANP_PROTOCOL_VERSIONS.join(', ')})`,
      'unsupported-version',
    );
  }
  const payload = {
    protocolVersion: selected,
    gate: { name: deps.serverName, version: deps.serverVersion },
    capabilities: {
      catalog: false,
      policies: ['a11y', 'security', 'dark-pattern'],
      verify: true,
      ledger: true,
    },
    limits: { maxSpecBytes: deps.maxSpecBytes, maxLedgerBytes: deps.maxSpecBytes },
  };
  const result: McpToolsCallResult = {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
  return okResponse(id, result);
}

/**
 * genui_catalog（GANP catalog）：本部署声明 catalog: false（审计门判定结构，
 * 无可担保的组件目录——目录属于 renderer），调用被拒（GANP-F2：未声明能力
 * 的消息必须拒绝，绝不降级服务）。工具仍注册保持五消息可发现性。
 */
function handleCatalogCall(id: JsonRpcId): JsonRpcResponse {
  return errorResponse(
    id,
    INVALID_PARAMS,
    'Invalid params: unsupported-capability: this gate declares catalog: false in genui_hello — it judges structure and has no component catalog to vouch for',
    'unsupported-capability',
  );
}

function verifyErrorDetail(error: unknown): string {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return '';
  }
  if (!isError) return '';
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(error as object, 'message');
  } catch {
    return '';
  }
  if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') return '';
  return `: ${descriptor.value}`;
}

class BundleBudgetExceeded extends Error {}

function encodeBundleJson(
  value: unknown,
  stack: Set<object>,
  depth: number,
  maxChars: number,
): string | null | undefined {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    if (value.length > maxChars) throw new BundleBudgetExceeded();
    const encoded = JSON.stringify(value);
    if (encoded.length > maxChars) throw new BundleBudgetExceeded();
    return encoded;
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'bigint') return null;
  if (typeof value !== 'object') return undefined;
  if (depth > 256 || stack.has(value)) return null;
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return null;
  }
  stack.add(value);
  try {
    if (isArray) {
      let lengthDescriptor: PropertyDescriptor | undefined;
      try {
        lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      } catch {
        return null;
      }
      if (
        lengthDescriptor === undefined ||
        !('value' in lengthDescriptor) ||
        typeof lengthDescriptor.value !== 'number' ||
        !Number.isSafeInteger(lengthDescriptor.value) ||
        lengthDescriptor.value < 0
      ) {
        return null;
      }
      let ownKeys: (string | symbol)[];
      try {
        ownKeys = Reflect.ownKeys(value);
      } catch {
        return null;
      }
      let indexCount = 0;
      for (const key of ownKeys) {
        if (key === 'length' || typeof key !== 'string') continue;
        const index = Number(key);
        if (
          Number.isSafeInteger(index) &&
          index >= 0 &&
          index < lengthDescriptor.value &&
          String(index) === key
        ) {
          indexCount += 1;
        }
      }
      if (indexCount !== lengthDescriptor.value) return null;
      const parts: string[] = [];
      let outLength = 2;
      for (let i = 0; i < lengthDescriptor.value; i++) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        } catch {
          return null;
        }
        if (descriptor === undefined) return null;
        if (!('value' in descriptor)) return null;
        const encoded = encodeBundleJson(descriptor.value, stack, depth + 1, maxChars);
        if (encoded === null) return null;
        const part = encoded === undefined ? 'null' : encoded;
        outLength += part.length + (parts.length > 0 ? 1 : 0);
        if (outLength > maxChars) throw new BundleBudgetExceeded();
        parts.push(part);
      }
      return `[${parts.join(',')}]`;
    }
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(value);
    } catch {
      return null;
    }
    // Read each enumerable string key's descriptor once so a stateful Proxy
    // cannot change enumerability or hide a value between Object.keys and the
    // serialization read.
    const entries: { key: string; value: unknown }[] = [];
    for (const key of ownKeys) {
      if (typeof key !== 'string') continue;
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        return null;
      }
      if (descriptor === undefined) return null;
      if (!descriptor.enumerable) continue;
      if (!('value' in descriptor)) return null;
      entries.push({ key, value: descriptor.value });
    }
    const parts: string[] = [];
    let outLength = 2;
    for (const entry of entries) {
      const encoded = encodeBundleJson(entry.value, stack, depth + 1, maxChars);
      if (encoded === null) return null;
      if (encoded === undefined) continue;
      const key = entry.key;
      if (key.length > maxChars) throw new BundleBudgetExceeded();
      const encodedKey = JSON.stringify(key);
      if (encodedKey.length > maxChars) throw new BundleBudgetExceeded();
      outLength += encodedKey.length + 1 + encoded.length + (parts.length > 0 ? 1 : 0);
      if (outLength > maxChars) throw new BundleBudgetExceeded();
      parts.push(`${encodedKey}:${encoded}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    stack.delete(value);
  }
}

/**
 * JSON.stringify for object bundles without invoking caller-controlled hooks:
 * only own enumerable data properties are serialized, so hidden non-enumerable
 * `toJSON` getters are ignored and nested accessors are rejected unrun.
 */
function serializeBundleObject(value: object, maxChars: number): string | null {
  const encoded = encodeBundleJson(value, new Set<object>(), 0, maxChars);
  return typeof encoded === 'string' ? encoded : null;
}

/**
 * genui_verify（GANP verify）：签名 bundle 的 in-band 验证——不可验证是带
 * 稳定 reason 码的正常结果，永不抛。不可解析公钥是调用方问题（@genui/attest
 * fail-loud 契约）：捕获后映射为 JSON-RPC 错误。
 */
function handleVerifyCall(
  params: JsonObject | undefined,
  id: JsonRpcId,
  deps: McpServerDeps,
): JsonRpcResponse {
  const args: unknown = params?.['arguments'];
  let argsObj: JsonObject | undefined;
  if (args === undefined || args === null) {
    argsObj = undefined;
  } else {
    const argsSnapshot = snapshotJsonRecord(args);
    if (argsSnapshot === null) {
      return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    argsObj = argsSnapshot;
  }
  const unknownVerifyKey = findUnknownArgumentKey(argsObj, ['bundle', 'publicKey', 'spec', 'policy']);
  if (unknownVerifyKey !== null) {
    return errorResponse(
      id,
      INVALID_PARAMS,
      `Invalid params: arguments has unknown key "${unknownVerifyKey}" (known: bundle, publicKey, spec, policy)`,
    );
  }
  const rawBundle: unknown = argsObj?.['bundle'];
  if (typeof rawBundle !== 'string' && !isJsonObject(rawBundle)) {
    return errorResponse(
      id,
      INVALID_PARAMS,
      'Invalid params: arguments.bundle must be the attestation bundle as a JSON object or as JSON text',
    );
  }
  const rawPublicKey: unknown = argsObj?.['publicKey'];
  if (typeof rawPublicKey !== 'string' || rawPublicKey.trim() === '') {
    return errorResponse(
      id,
      INVALID_PARAMS,
      'Invalid params: arguments.publicKey must be a string containing the verification public key (PEM)',
    );
  }
  const publicKeyBytes = utf8ByteLength(rawPublicKey);
  if (publicKeyBytes > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: publicKey is ${publicKeyBytes} bytes, over the ${deps.maxSpecBytes} byte limit`, 'oversize');
  }
  const rawSpec: unknown = argsObj?.['spec'];
  if (rawSpec !== undefined && typeof rawSpec !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.spec must be a string');
  }
  const rawPolicy: unknown = argsObj?.['policy'];
  let policy: PolicyPackName | undefined;
  if (rawPolicy === undefined) {
    policy = undefined;
  } else if (rawPolicy === 'a11y' || rawPolicy === 'security' || rawPolicy === 'dark-pattern') {
    policy = rawPolicy;
  } else if (typeof rawPolicy !== 'string') {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.policy must be a string');
  } else {
    return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.policy must be "a11y", "security", or "dark-pattern"', 'unsupported-policy');
  }
  let bundleText: string;
  if (typeof rawBundle === 'string') {
    bundleText = rawBundle;
  } else {
    let serialized: string | null = null;
    try {
      serialized = serializeBundleObject(rawBundle, deps.maxSpecBytes);
    } catch (error) {
      if (error instanceof BundleBudgetExceeded) {
        return errorResponse(
          id,
          INVALID_PARAMS,
          `Invalid params: bundle is over the ${deps.maxSpecBytes} byte limit`,
          'oversize',
        );
      }
    }
    if (serialized === null) {
      return errorResponse(id, INVALID_PARAMS, 'Invalid params: arguments.bundle could not be serialized as JSON');
    }
    bundleText = serialized;
  }
  const bundleBytes = utf8ByteLength(bundleText);
  if (bundleBytes > deps.maxSpecBytes) {
    return errorResponse(id, INVALID_PARAMS, `Invalid params: bundle is ${bundleBytes} bytes, over the ${deps.maxSpecBytes} byte limit`, 'oversize');
  }
  if (rawSpec !== undefined) {
    const specBytes = utf8ByteLength(rawSpec);
    if (specBytes > deps.maxSpecBytes) {
      return errorResponse(id, INVALID_PARAMS, `Invalid params: spec is ${specBytes} bytes, over the ${deps.maxSpecBytes} byte limit`, 'oversize');
    }
  }
  let bundleValue: unknown;
  if (typeof rawBundle === 'string') {
    try {
      bundleValue = JSON.parse(stripBom(rawBundle));
    } catch {
      const result: McpToolsCallResult = {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'bad-format', message: 'bundle is not valid JSON' }) }],
      };
      return okResponse(id, result);
    }
  } else {
    // Verify the exact JSON snapshot whose byte length was checked above: reusing
    // the caller's object lets a stateful Proxy change between the size check and
    // verification (bypassing maxSpecBytes / TOCTOU).
    bundleValue = JSON.parse(bundleText);
  }
  let check: AuditBundleCheck;
  try {
    check = deps.verifyBundle(bundleValue, {
      publicKeyPem: rawPublicKey,
      ...(rawSpec !== undefined ? { rawSpec } : {}),
      ...(policy !== undefined ? { policy } : {}),
    });
  } catch (error) {
    const detail = verifyErrorDetail(error);
    return errorResponse(id, INVALID_PARAMS, `Invalid params: cannot verify with the provided public key${detail}`);
  }
  const result: McpToolsCallResult = {
    content: [{ type: 'text', text: JSON.stringify(check) }],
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
            'Optional policy pack evaluated against every surface: "a11y" (baseline accessibility), "security" (prompt injection + cloaked text), or "dark-pattern" (fake urgency / fake scarcity / confirmshaming, DSA/FTC). Annotation-dependent hits are recorded in shadow mode; the a11y pack also enforces four structural contradictions that block.',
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

function helloToolDescriptor(): McpToolDescriptor {
  return {
    name: HELLO_TOOL_NAME,
    description: HELLO_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        protocolVersions: {
          type: 'array',
          items: { type: 'string' },
          description:
            'GANP protocol versions the agent can speak, e.g. ["0.1"]. The gate picks one it also speaks; an empty intersection refuses the conversation (fail-closed, no fallback).',
        },
        agent: {
          type: 'object',
          description:
            'Optional agent identity { name, version } for logs and negotiation records. Not required: the conversation works without it.',
        },
      },
      required: ['protocolVersions'],
    },
  };
}

function catalogToolDescriptor(): McpToolDescriptor {
  return {
    name: CATALOG_TOOL_NAME,
    description: CATALOG_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  };
}

function verifyToolDescriptor(): McpToolDescriptor {
  return {
    name: VERIFY_TOOL_NAME,
    description: VERIFY_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        bundle: {
          type: ['string', 'object'],
          description:
            'The signed audit attestation bundle from genui-audit --attest: { formatVersion, gateVersion, inputSha256, policyHash, attestations[] }. Pass it as a JSON object (or as JSON text in a string) — an unverifiable bundle is an in-band result, never a tool error.',
        },
        publicKey: {
          type: 'string',
          description:
            'The verification public key (SPKI PEM) the ed25519 signatures must verify against. An unparseable key is a caller problem (JSON-RPC error), not an in-band reason.',
        },
        spec: {
          type: 'string',
          description:
            'Optional original spec text: re-runs the audit, checks input binding (inputSha256), per-surface coverage, and verdict reproducibility (verdict-mismatch when the same IR no longer yields the attested verdict).',
        },
        policy: {
          type: 'string',
          description:
            'Optional policy pack name the spec was audited with: "a11y", "security", or "dark-pattern". With a policy-signed bundle plus spec, verification is fail-closed without it (policy-required).',
        },
      },
      required: ['bundle', 'publicKey'],
    },
  };
}

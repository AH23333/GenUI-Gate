import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateAttestationKeyPair } from '../../attest/src/index';
import { buildAuditBundle } from '../../audit/src/attest';
import { runAudit } from '../../audit/src/analyze';
import type { AuditReport } from '../../audit/src/types';
import { evaluatePolicy } from '../../policy/src/index';
import { inspectLedger } from '../../tx/src/index';
import {
  CATALOG_TOOL_NAME,
  GANP_PROTOCOL_VERSIONS,
  HELLO_TOOL_NAME,
  MAX_SPEC_BYTES,
  TOOL_NAME,
  VERIFY_TOOL_NAME,
  handleMcpLine,
  handleMcpMessage,
  type McpServerDeps,
} from '../src/server';
import { POLICY_PACKS, auditWithPolicy, verifyWithPolicy } from '../src/wiring';
import type { JsonRpcErrorResponse, JsonRpcResponse, JsonRpcSuccessResponse, McpToolsCallResult, McpToolsListResult } from '../src/types';

/**
 * GANP v0.1 reference-binding tests: genui_hello / genui_catalog / genui_verify
 * against docs/ganp/GANP-v0.1.md — the conformance matrix of the MCP binding
 * (fail-closed negotiation F1, capability gating F2, limits F3, in-band verify
 * results B1, hash pinning E1, stateless repair-loop prerequisite R2).
 */

const here = dirname(fileURLToPath(import.meta.url));
const ganpSurface = JSON.parse(
  readFileSync(join(here, '..', '..', '..', 'docs', 'ganp', 'messages.json'), 'utf8'),
) as {
  closedSets: { verifyReasons: readonly string[] };
  messages: readonly { id: string; errors: readonly string[] }[];
};
const PASSING_SPEC = readFileSync(
  join(here, '..', '..', 'adapter-a2ui', 'test', 'fixtures', 'official', 'basic-v1', '00_simple-text.json'),
  'utf8',
);

const keyPair = generateAttestationKeyPair();
const otherKeyPair = generateAttestationKeyPair();

const GATE_VERSION = 'test-gate-0.1';

const signingRun = runAudit(PASSING_SPEC);
const bundle = buildAuditBundle(signingRun, {
  gateVersion: GATE_VERSION,
  privateKeyPem: keyPair.privateKeyPem,
});

const compiledA11y = POLICY_PACKS['a11y'];
const policyRun = runAudit(PASSING_SPEC, {
  policy: (ir) => evaluatePolicy(compiledA11y, ir),
  policyMeta: { policyHash: compiledA11y.policyHash, ruleCount: compiledA11y.rules.length },
});
const policyBundle = buildAuditBundle(policyRun, {
  gateVersion: GATE_VERSION,
  privateKeyPem: keyPair.privateKeyPem,
  policyHash: compiledA11y.policyHash,
});

const deps: McpServerDeps = {
  serverName: 'ganp-test-server',
  serverVersion: '0.0.1-test',
  maxSpecBytes: MAX_SPEC_BYTES,
  auditSpec: auditWithPolicy,
  inspectLedger,
  verifyBundle: verifyWithPolicy,
};

function send(payload: unknown): JsonRpcResponse | undefined {
  return handleMcpLine(JSON.stringify(payload), deps);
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

function callTool(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const ok = expectOk(
    send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  );
  if (!('content' in ok.result)) {
    throw new Error(`expected a tools/call result, got ${JSON.stringify(ok.result)}`);
  }
  const call = ok.result as McpToolsCallResult;
  const text = call.content[0];
  if (text === undefined || text.type !== 'text') {
    throw new Error(`expected text content, got ${JSON.stringify(call.content)}`);
  }
  return JSON.parse(text.text) as Record<string, unknown>;
}

function callToolError(name: string, args: Record<string, unknown>): JsonRpcErrorResponse {
  return expectError(
    send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  );
}

function declaredErrors(messageId: string): readonly string[] {
  const message = ganpSurface.messages.find((entry) => entry.id === messageId);
  if (message === undefined) throw new Error(`GANP surface is missing message ${messageId}`);
  return message.errors;
}

describe('GANP hello (genui_hello)', () => {
  it('negotiates 0.1 and returns capabilities and limits (GANP-A hello contract)', () => {
    const payload = callTool(HELLO_TOOL_NAME, { protocolVersions: ['9.9', '0.1'] });
    expect(payload).toEqual({
      protocolVersion: '0.1',
      gate: { name: 'ganp-test-server', version: '0.0.1-test' },
      capabilities: {
        catalog: false,
        policies: ['a11y', 'security', 'dark-pattern'],
        verify: true,
        ledger: true,
      },
      limits: { maxSpecBytes: MAX_SPEC_BYTES, maxLedgerBytes: MAX_SPEC_BYTES },
    });
  });

  it('is deterministic: identical calls yield identical responses (GANP-D1)', () => {
    const first = send({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: HELLO_TOOL_NAME, arguments: { protocolVersions: GANP_PROTOCOL_VERSIONS } } });
    const second = send({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: HELLO_TOOL_NAME, arguments: { protocolVersions: GANP_PROTOCOL_VERSIONS } } });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('fails closed on an empty version intersection with unsupported-version (GANP-F1)', () => {
    const res = callToolError(HELLO_TOOL_NAME, { protocolVersions: ['9.9', '0.2'] });
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'unsupported-version' });
    expect(declaredErrors('hello')).toContain(res.error.data?.ganpCode);
    expect(res.error.message).toContain('unsupported-version');
    expect(res.error.message).toContain('0.1');
  });

  it('rejects a missing, empty, or non-string protocolVersions array with -32602', () => {
    for (const bad of [
      undefined,
      [],
      ['0.1', 1],
      [''],
      ['   '],
      ['\t\n'],
      ['\u00a0'],
      ['0.1', '   '],
      ['   ', '0.1'],
      '0.1',
    ]) {
      const res = callToolError(HELLO_TOOL_NAME, { protocolVersions: bad });
      expect(res.error.code).toBe(-32602);
      expect(res.error.data).toEqual({ ganpCode: 'invalid-params' });
      expect(declaredErrors('hello')).toContain(res.error.data?.ganpCode);
      expect(res.error.message).toContain('protocolVersions');
    }
  });

  it('accepts an optional agent identity object', () => {
    const payload = callTool(HELLO_TOOL_NAME, {
      protocolVersions: ['0.1'],
      agent: { name: 'test-agent', version: '1.2.3' },
    });
    expect(payload['protocolVersion']).toBe('0.1');
  });

  it('rejects a non-object agent with -32602', () => {
    const res = callToolError(HELLO_TOOL_NAME, { protocolVersions: ['0.1'], agent: 'test-agent' });
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'invalid-params' });
    expect(declaredErrors('hello')).toContain(res.error.data?.ganpCode);
    expect(res.error.message).toContain('agent');
  });

  it('reports a policy with the wrong JSON type as invalid-params', () => {
    const res = callToolError(TOOL_NAME, { spec: PASSING_SPEC, policy: 42 });
    expect(res.error.data).toEqual({ ganpCode: 'invalid-params' });
    expect(declaredErrors('audit')).toContain(res.error.data?.ganpCode);
  });

  it('declares unsupported audit policies and oversize specs', () => {
    const unsupported = callToolError(TOOL_NAME, { spec: PASSING_SPEC, policy: 'not-a-pack' });
    expect(unsupported.error.data).toEqual({ ganpCode: 'unsupported-policy' });
    expect(declaredErrors('audit')).toContain(unsupported.error.data?.ganpCode);

    const hello = callTool(HELLO_TOOL_NAME, { protocolVersions: ['0.1'] });
    const limits = hello['limits'] as { maxSpecBytes: number };
    const oversize = callToolError(TOOL_NAME, { spec: ' '.repeat(limits.maxSpecBytes + 1) });
    expect(oversize.error.data).toEqual({ ganpCode: 'oversize' });
    expect(declaredErrors('audit')).toContain(oversize.error.data?.ganpCode);
  });
});

describe('GANP ledger error declarations', () => {
  it('pins MAX_SPEC_BYTES to the documented 16 MiB per-call cap', () => {
    expect(MAX_SPEC_BYTES).toBe(16 * 1024 * 1024);
  });

  it('declares and enforces oversize entries in the v0.1 per-message error contract', () => {
    const hello = callTool(HELLO_TOOL_NAME, { protocolVersions: ['0.1'] });
    const limits = hello['limits'] as { maxLedgerBytes: number };
    const atLimit = callTool('tx_ledger_inspect', { entries: ' '.repeat(limits.maxLedgerBytes) });
    expect(atLimit['status']).toBe('parse-error');
    const response = callToolError('tx_ledger_inspect', { entries: ' '.repeat(limits.maxLedgerBytes + 1) });
    expect(response.error.code).toBe(-32602);
    expect(response.error.data).toEqual({ ganpCode: 'oversize' });
    expect(declaredErrors('ledger')).toContain(response.error.data?.ganpCode);
  });

  it('inspects a BOM-prefixed entries string instead of reporting parse-error', () => {
    const payload = callTool('tx_ledger_inspect', { entries: '\uFEFF[]' });
    expect(payload['status']).toBe('ok');
    expect(payload['entryCount']).toBe(0);
  });

  it('declares malformed ledger arguments as invalid-params', () => {
    const response = callToolError('tx_ledger_inspect', { entries: 42 });
    expect(response.error.code).toBe(-32602);
    expect(response.error.data).toEqual({ ganpCode: 'invalid-params' });
    expect(declaredErrors('ledger')).toContain(response.error.data?.ganpCode);
  });
});

describe('GANP audit policy semantics', () => {
  it('reports structural a11y contradictions as blocking rule hits', () => {
    const spec = JSON.stringify([{
      version: '1.0',
      createSurface: {
        surfaceId: 'slider',
        components: [{ id: 'root', component: 'Slider', min: 10, max: 0 }],
      },
    }]);
    const report = callTool(TOOL_NAME, { spec, policy: 'a11y' });
    expect(report['blockedSurfaceCount']).toBe(1);
    const surfaces = report['surfaces'] as Array<{ ruleHits: Array<{ ruleId: string; action: string; shadow?: boolean }> }>;
    expect(surfaces[0]!.ruleHits).toContainEqual(expect.objectContaining({
      ruleId: 'a11y-slider-range',
      action: 'block',
    }));
  });
});

describe('GANP catalog (genui_catalog)', () => {
  it('refuses the message per the declared catalog: false capability (GANP-F2)', () => {
    const res = callToolError(CATALOG_TOOL_NAME, {});
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'unsupported-capability' });
    expect(declaredErrors('catalog')).toContain(res.error.data?.ganpCode);
    expect(res.error.message).toContain('unsupported-capability');
    expect(res.error.message).toContain('catalog: false');
  });

  it('keeps the hello capability declaration and the refusal consistent', () => {
    const payload = callTool(HELLO_TOOL_NAME, { protocolVersions: ['0.1'] });
    const capabilities = payload['capabilities'] as Record<string, unknown>;
    expect(capabilities['catalog']).toBe(false);
    const res = callToolError(CATALOG_TOOL_NAME, {});
    expect(res.error.message).toContain('unsupported-capability');
  });
});

describe('GANP verify (genui_verify)', () => {
  it('verifies a bundle signature-only: in-band ok, verdict not re-checked', () => {
    const payload = callTool(VERIFY_TOOL_NAME, { bundle, publicKey: keyPair.publicKeyPem });
    expect(payload).toEqual({
      ok: true,
      verifiedCount: bundle.attestations.length,
      gateVersion: GATE_VERSION,
      inputSha256: null,
      verdictChecked: false,
    });
    expect(bundle.attestations.length).toBeGreaterThan(0);
  });

  it('accepts the bundle as JSON text and matches the object form exactly', () => {
    const asText = callTool(VERIFY_TOOL_NAME, {
      bundle: JSON.stringify(bundle),
      publicKey: keyPair.publicKeyPem,
    });
    const asObject = callTool(VERIFY_TOOL_NAME, { bundle, publicKey: keyPair.publicKeyPem });
    expect(asText).toEqual(asObject);
  });

  it('reports non-JSON bundle text in-band as bad-format (GANP-B1)', () => {
    const payload = callTool(VERIFY_TOOL_NAME, { bundle: '{not json', publicKey: keyPair.publicKeyPem });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('bad-format');
    expect(typeof payload['message']).toBe('string');
  });

  it('parses a BOM-prefixed bundle text instead of reporting invalid JSON', () => {
    const payload = callTool(VERIFY_TOOL_NAME, { bundle: '\uFEFF{}', publicKey: keyPair.publicKeyPem });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('bad-format');
    expect(payload['message']).not.toBe('bundle is not valid JSON');
  });

  it('keeps verification results for an invalid spec inside the GANP reason closed set', () => {
    const rawSpec = '{';
    const boundBundle = { ...bundle, inputSha256: runAudit(rawSpec).report.inputSha256 };
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle: boundBundle,
      publicKey: keyPair.publicKeyPem,
      spec: rawSpec,
    });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('bad-format');
    expect(ganpSurface.closedSets.verifyReasons).toContain(payload['reason']);
  });

  it('keeps verification results for a live surface without canonical IR inside the GANP reason closed set', () => {
    let value: unknown = { leaf: true };
    for (let index = 0; index < 254; index += 1) value = { a: value };
    const rawSpec = JSON.stringify([{
      version: '1.0',
      createSurface: { surfaceId: 'deep', components: [{ id: 'root', component: 'Text', value }] },
    }]);
    const boundBundle = { ...bundle, inputSha256: runAudit(rawSpec).report.inputSha256 };
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle: boundBundle,
      publicKey: keyPair.publicKeyPem,
      spec: rawSpec,
    });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('missing-surface');
    expect(ganpSurface.closedSets.verifyReasons).toContain(payload['reason']);
  });

  it('reports a wrong key in-band as bad-signature', () => {
    const payload = callTool(VERIFY_TOOL_NAME, { bundle, publicKey: otherKeyPair.publicKeyPem });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('bad-signature');
  });

  it('re-runs the audit with spec: verdict checked, input hash pinned (GANP-E1)', () => {
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle,
      publicKey: keyPair.publicKeyPem,
      spec: PASSING_SPEC,
    });
    expect(payload['ok']).toBe(true);
    expect(payload['verdictChecked']).toBe(true);
    expect(payload['inputSha256']).toBe(signingRun.report.inputSha256);
    expect(signingRun.report.inputSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a zero-surface spec during full verification', () => {
    const emptyBundle = {
      formatVersion: 1,
      gateVersion: GATE_VERSION,
      inputSha256: runAudit('[]').report.inputSha256,
      policyHash: null,
      attestations: [],
    };
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle: emptyBundle,
      publicKey: keyPair.publicKeyPem,
      spec: '[]',
    });
    expect(payload).toMatchObject({ ok: false, reason: 'missing-surface' });
  });

  it('reports a different spec in-band as input-mismatch', () => {
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle,
      publicKey: keyPair.publicKeyPem,
      spec: `${PASSING_SPEC}\n`,
    });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('input-mismatch');
  });

  it('verifies a policy-signed bundle with spec and the policy pack name', () => {
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle: policyBundle,
      publicKey: keyPair.publicKeyPem,
      spec: PASSING_SPEC,
      policy: 'a11y',
    });
    expect(payload['ok']).toBe(true);
    expect(payload['verdictChecked']).toBe(true);
    expect(payload['inputSha256']).toBe(policyRun.report.inputSha256);
  });

  it('fails closed on a policy-signed bundle with spec but no policy: policy-required', () => {
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle: policyBundle,
      publicKey: keyPair.publicKeyPem,
      spec: PASSING_SPEC,
    });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('policy-required');
  });

  it('reports a policy argument on an unsigned bundle as policy-mismatch', () => {
    const payload = callTool(VERIFY_TOOL_NAME, {
      bundle,
      publicKey: keyPair.publicKeyPem,
      spec: PASSING_SPEC,
      policy: 'a11y',
    });
    expect(payload['ok']).toBe(false);
    expect(payload['reason']).toBe('policy-mismatch');
  });

  it('rejects an oversize bundle text with -32602 before deep processing (GANP-F3)', () => {
    const oversize = `{"pad":"${'x'.repeat(MAX_SPEC_BYTES)}"}`;
    const res = callToolError(VERIFY_TOOL_NAME, { bundle: oversize, publicKey: keyPair.publicKeyPem });
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'oversize' });
    expect(declaredErrors('verify')).toContain(res.error.data?.ganpCode);
    expect(res.error.message).toContain('over the');
  });

  it('aborts object-bundle serialization as soon as a shared DAG exceeds the byte budget', () => {
    let leafVisits = 0;
    const leaf = new Proxy({}, {
      ownKeys() {
        leafVisits += 1;
        return [];
      },
    });
    let root: Record<string, unknown> = { leaf };
    for (let i = 0; i < 16; i += 1) root = { a: root, b: root };
    const res = expectError(
      handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: VERIFY_TOOL_NAME, arguments: { bundle: root, publicKey: keyPair.publicKeyPem } },
        },
        { ...deps, maxSpecBytes: 500 },
      ),
    );
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'oversize' });
    expect(leafVisits).toBeLessThan(100);
  });

  it('rejects an oversize publicKey with -32602 before key parsing', () => {
    const oversizeKey = `-----BEGIN PUBLIC KEY-----\n${'A'.repeat(MAX_SPEC_BYTES)}\n-----END PUBLIC KEY-----\n`;
    const res = callToolError(VERIFY_TOOL_NAME, { bundle, publicKey: oversizeKey });
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'oversize' });
    expect(declaredErrors('verify')).toContain(res.error.data?.ganpCode);
    expect(res.error.message).toContain('publicKey is');
    expect(res.error.message).toContain('over the');
  });

  it('rejects a missing publicKey, a bad policy name, and a non-object bundle with -32602', () => {
    const missingKey = callToolError(VERIFY_TOOL_NAME, { bundle });
    expect(missingKey.error.code).toBe(-32602);
    expect(missingKey.error.message).toContain('publicKey');

    const badPolicy = callToolError(VERIFY_TOOL_NAME, {
      bundle,
      publicKey: keyPair.publicKeyPem,
      policy: 'not-a-pack',
    });
    expect(badPolicy.error.code).toBe(-32602);
    expect(badPolicy.error.data).toEqual({ ganpCode: 'unsupported-policy' });
    expect(declaredErrors('verify')).toContain(badPolicy.error.data?.ganpCode);
    expect(badPolicy.error.message).toContain('policy');

    const wrongPolicyType = callToolError(VERIFY_TOOL_NAME, {
      bundle,
      publicKey: keyPair.publicKeyPem,
      policy: 42,
    });
    expect(wrongPolicyType.error.data).toEqual({ ganpCode: 'invalid-params' });
    expect(declaredErrors('verify')).toContain(wrongPolicyType.error.data?.ganpCode);

    const badBundle = callToolError(VERIFY_TOOL_NAME, { bundle: 42, publicKey: keyPair.publicKeyPem });
    expect(badBundle.error.code).toBe(-32602);
    expect(badBundle.error.data).toEqual({ ganpCode: 'invalid-params' });
    expect(declaredErrors('verify')).toContain(badBundle.error.data?.ganpCode);
    expect(badBundle.error.message).toContain('bundle');
  });

  it('maps an unparseable public key (caller problem, fail-loud in @genui/attest) to -32602', () => {
    const res = callToolError(VERIFY_TOOL_NAME, { bundle, publicKey: 'not a pem' });
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ ganpCode: 'invalid-params' });
    expect(declaredErrors('verify')).toContain(res.error.data?.ganpCode);
    expect(res.error.message).toContain('cannot verify');
  });

  it('formats verifyBundle failures without invoking forged message getters', () => {
    const callLine = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: VERIFY_TOOL_NAME, arguments: { bundle: {}, publicKey: 'pem' } },
    });
    let getterCalls = 0;
    const forged = Object.create(Error.prototype) as Error;
    Object.defineProperty(forged, 'message', {
      get() {
        getterCalls += 1;
        return 'FORGED_VERIFY';
      },
    });
    const response = handleMcpLine(callLine, {
      ...deps,
      verifyBundle: () => {
        throw forged;
      },
    });
    const error = expectError(response);
    expect(error.error.code).toBe(-32602);
    expect(error.error.message).toContain('cannot verify');
    expect(error.error.message).not.toContain('FORGED_VERIFY');
    expect(getterCalls).toBe(0);

    let throwingGetterCalls = 0;
    const throwingForged = Object.create(Error.prototype) as Error;
    Object.defineProperty(throwingForged, 'message', {
      get() {
        throwingGetterCalls += 1;
        throw new Error('GETTER_BOOM');
      },
    });
    const second = handleMcpLine(callLine, {
      ...deps,
      verifyBundle: () => {
        throw throwingForged;
      },
    });
    const secondError = expectError(second);
    expect(secondError.error.code).toBe(-32602);
    expect(secondError.error.message).toContain('cannot verify');
    expect(secondError.error.message).not.toContain('GETTER_BOOM');
    expect(throwingGetterCalls).toBe(0);
  });

  it('maps an unserializable bundle object to -32602 instead of throwing', () => {
    const cyclic: Record<string, unknown> = { formatVersion: 1 };
    cyclic['self'] = cyclic;
    for (const badBundle of [cyclic, { formatVersion: 1n }]) {
      const res = handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: VERIFY_TOOL_NAME,
            arguments: { bundle: badBundle as Record<string, unknown>, publicKey: keyPair.publicKeyPem },
          },
        },
        deps,
      );
      const error = expectError(res);
      expect(error.error.code).toBe(-32602);
      expect(error.error.message).toContain('bundle could not be serialized as JSON');
    }
  });

  it('rejects sparse bundle arrays without scanning or materializing their declared length', () => {
    const target = new Array(1_000_000);
    let descriptorCalls = 0;
    const sparse = new Proxy(target, {
      ownKeys() {
        return ['length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, prop);
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorCalls += 1;
          return undefined;
        }
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
    });
    const res = handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: VERIFY_TOOL_NAME,
          arguments: { bundle: { x: sparse }, publicKey: keyPair.publicKeyPem },
        },
      },
      deps,
    );
    const error = expectError(res);
    expect(error.error.code).toBe(-32602);
    expect(error.error.message).toContain('bundle could not be serialized as JSON');
    expect(descriptorCalls).toBe(0);
  });

  it('verifies the byte-checked JSON snapshot of an object bundle, not a stateful Proxy re-read', () => {
    const small = { formatVersion: 1 };
    const large = { formatVersion: 1, pad: 'x'.repeat(10_000) };
    let phase = 0;
    const stateful = new Proxy(small, {
      ownKeys(target) {
        phase += 1;
        return Reflect.ownKeys(phase === 1 ? target : large);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(phase === 1 ? target : large, key);
      },
    });
    let observedKeys: string[] = [];
    const res = handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: VERIFY_TOOL_NAME,
          arguments: { bundle: stateful, publicKey: keyPair.publicKeyPem },
        },
      },
      {
        ...deps,
        maxSpecBytes: 500,
        verifyBundle: (bundle) => {
          observedKeys = Reflect.ownKeys(bundle as object) as string[];
          return { ok: true, verifiedCount: 0, gateVersion: GATE_VERSION, inputSha256: null, verdictChecked: false };
        },
      },
    );
    expectOk(res);
    expect(observedKeys).toEqual(['formatVersion']);
  });

  it('reads each bundle object descriptor once instead of dropping keys on a second view', () => {
    const target = { formatVersion: 1, secret: 'keep-me' };
    let descriptorReads = 0;
    const stateful = new Proxy(target, {
      ownKeys(t) {
        return Reflect.ownKeys(t);
      },
      getOwnPropertyDescriptor(t, key) {
        descriptorReads += 1;
        if (descriptorReads > 2) return undefined;
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
    });
    let observed: unknown = null;
    const res = handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: VERIFY_TOOL_NAME,
          arguments: { bundle: stateful, publicKey: keyPair.publicKeyPem },
        },
      },
      {
        ...deps,
        verifyBundle: (bundle) => {
          observed = bundle;
          return { ok: true, verifiedCount: 0, gateVersion: GATE_VERSION, inputSha256: null, verdictChecked: false };
        },
      },
    );
    expectOk(res);
    expect(descriptorReads).toBe(2);
    expect(observed).toEqual(target);
  });

  it('rejects a listed bundle object key whose descriptor vanishes instead of dropping it from serialization', () => {
    const target = { formatVersion: 1, attestations: ['signed'], hidden: 'keep-me' };
    const vanished = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'hidden' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    let verifyCalls = 0;
    const res = handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: VERIFY_TOOL_NAME,
          arguments: { bundle: vanished, publicKey: keyPair.publicKeyPem },
        },
      },
      {
        ...deps,
        verifyBundle: () => {
          verifyCalls += 1;
          return { ok: true, verifiedCount: 0, gateVersion: GATE_VERSION, inputSha256: null, verdictChecked: false };
        },
      },
    );
    const error = expectError(res);
    expect(error.error.code).toBe(-32602);
    expect(error.error.message).toContain('bundle could not be serialized as JSON');
    expect(verifyCalls).toBe(0);
    expect((vanished as { hidden?: string }).hidden).toBe('keep-me');
  });

  it('ignores hidden non-enumerable toJSON getters on object bundles', () => {
    const invoke = (bundleArg: Record<string, unknown>): Record<string, unknown> => {
      const response = handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: VERIFY_TOOL_NAME,
            arguments: { bundle: bundleArg, publicKey: keyPair.publicKeyPem },
          },
        },
        deps,
      );
      const ok = expectOk(response);
      const call = ok.result as McpToolsCallResult;
      return JSON.parse(call.content[0]!.text) as Record<string, unknown>;
    };
    let reads = 0;
    const topLevel = { ...bundle } as Record<string, unknown>;
    Object.defineProperty(topLevel, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        throw new Error('hidden toJSON getter must not run');
      },
    });
    const topPayload = invoke(topLevel);
    expect(reads).toBe(0);
    expect(topPayload).toMatchObject({ ok: true, verifiedCount: bundle.attestations.length });

    const nested = {
      ...bundle,
      attestations: bundle.attestations.map((attestation) => {
        const copy = { ...attestation } as Record<string, unknown>;
        Object.defineProperty(copy, 'toJSON', {
          enumerable: false,
          get() {
            reads += 1;
            throw new Error('nested hidden toJSON getter must not run');
          },
        });
        return copy;
      }),
    } as Record<string, unknown>;
    const nestedPayload = invoke(nested);
    expect(reads).toBe(0);
    expect(nestedPayload).toMatchObject({ ok: true, verifiedCount: bundle.attestations.length });
  });
});

describe('GANP statelessness (GANP-R2 prerequisite)', () => {
  it('serves audit, verify, and hello in any order without a prior hello (not-negotiated never fires)', () => {
    const verified = callTool(VERIFY_TOOL_NAME, { bundle, publicKey: keyPair.publicKeyPem });
    expect(verified['ok']).toBe(true);

    const ok = expectOk(
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: TOOL_NAME, arguments: { spec: PASSING_SPEC } } }),
    );
    const call = ok.result as McpToolsCallResult;
    const report = JSON.parse(call.content[0]!.text) as AuditReport;
    expect(report.parseError).toBe(false);

    const hello = callTool(HELLO_TOOL_NAME, { protocolVersions: ['0.1'] });
    expect(hello['protocolVersion']).toBe('0.1');
  });
});

describe('GANP tools/list binding surface', () => {
  it('exposes the three new tools with JSON Schemas alongside the existing two', () => {
    const ok = expectOk(send({ jsonrpc: '2.0', id: 'l', method: 'tools/list' }));
    const list = ok.result as McpToolsListResult;
    const byName = new Map(list.tools.map((tool) => [tool.name, tool]));

    const hello = byName.get(HELLO_TOOL_NAME);
    expect(hello).toBeDefined();
    expect(hello!.description.length).toBeGreaterThan(20);
    expect(hello!.inputSchema).toEqual({
      type: 'object',
      properties: {
        protocolVersions: { type: 'array', items: { type: 'string' }, description: expect.any(String) },
        agent: { type: 'object', description: expect.any(String) },
      },
      required: ['protocolVersions'],
    });

    const catalog = byName.get(CATALOG_TOOL_NAME);
    expect(catalog).toBeDefined();
    expect(catalog!.inputSchema).toEqual({ type: 'object', properties: {}, required: [] });

    const verify = byName.get(VERIFY_TOOL_NAME);
    expect(verify).toBeDefined();
    expect(verify!.inputSchema).toEqual({
      type: 'object',
      properties: {
        bundle: { type: ['string', 'object'], description: expect.any(String) },
        publicKey: { type: 'string', description: expect.any(String) },
        spec: { type: 'string', description: expect.any(String) },
        policy: { type: 'string', description: expect.any(String) },
      },
      required: ['bundle', 'publicKey'],
    });
    const audit = byName.get(TOOL_NAME);
    expect(audit?.description).toContain('the a11y pack also enforces four structural contradictions that block');
  });
});

describe('KAN-210 audit depth boundary over MCP', () => {
  it('returns a blocked audit report for a spec whose IR would exceed the canonical depth ceiling', () => {
    let value: unknown = { leaf: true };
    for (let index = 0; index < 254; index += 1) value = { a: value };
    const spec = JSON.stringify([{
      version: '1.0',
      createSurface: { surfaceId: 'deep', components: [{ id: 'root', component: 'Text', value }] },
    }]);
    const report = callTool(TOOL_NAME, { spec });
    expect(report['blockedSurfaceCount']).toBe(1);
    expect(report['surfaceCount']).toBe(1);
  });
});

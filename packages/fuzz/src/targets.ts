/**
 * Fuzz targets: the hostile input surfaces of every public entry point.
 *
 * Each target asserts its surface's contract invariants (InvariantViolation
 * on breach) and lists the declared fail-loud error constructors that may
 * legitimately escape (e.g. TxLedger.fromEntries RangeError). Anything else
 * escaping — TypeError, RangeError from the wrong layer, string throws — is
 * a finding.
 */

import type { IRNode, JsonObject, JsonValue } from '@genui/ir';
import { canonicalHash, canonicalize, isJsonValue } from '@genui/ir';
import { gate } from '@genui/gate';
import { adaptA2UI, A2UISession, type A2UIMessage } from '@genui/adapter-a2ui';
import { compilePolicy, PolicyCompileError, type PolicyDocument } from '@genui/policy';
import { PendingFrameQueue } from '@genui/session';
import { inspectLedger, TxLedger, TxSession, verifyChain, type TxLedgerEntry } from '@genui/tx';
import { audit, auditExitCode } from '../../audit/src/analyze';
import { verifyAuditBundle } from '../../audit/src/attest';
import { renderJson } from '../../audit/src/report';
import { generateAttestationKeyPair } from '../../attest/src/index';
import { handleMcpLine, MAX_SPEC_BYTES, type McpServerDeps } from '../../mcp/src/server';
import { InvariantViolation, type FuzzInput, type FuzzTarget } from './runner';

function fail(message: string): never {
  throw new InvariantViolation(message);
}

/**
 * Value-mode inputs are generated structured JSON, but a JSON string atom is
 * itself a JsonValue, so typeof cannot distinguish it from a raw-text input
 * here — mode purity is the harness's contract (covered by the purity test),
 * not something a target can guard at runtime. Every FuzzInput member is a
 * JsonValue; this helper just documents and widens the type.
 */
function requireValue(input: FuzzInput): JsonValue {
  return input;
}

function requireText(input: FuzzInput): string {
  if (typeof input !== 'string') fail('text-mode target received a value input');
  return input;
}

function isJsonObjectValue(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON round-trip snapshot: surfaces non-serializable gate output as an invariant breach. */
function jsonSnapshot(value: object): JsonValue {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown as JsonValue;
  } catch {
    return fail('value is not JSON-serializable');
  }
}

/** Coerce a generated JSON value into a shallow-valid IRNode tree (depth-bounded). */
export function coerceIrNode(value: unknown, depth: number, id: string): IRNode {
  const source: JsonObject = isJsonObjectValue(value) ? value : {};
  const type = typeof source.type === 'string' ? source.type : 'Text';
  const props: JsonObject = isJsonObjectValue(source.props) ? source.props : {};
  const slots: Record<string, IRNode[]> = {};
  if (depth > 0 && isJsonObjectValue(source.slots)) {
    const slotObject: JsonObject = source.slots;
    let slotIndex = 0;
    for (const name of Object.keys(slotObject)) {
      const child: unknown = slotObject[name];
      let children: IRNode[];
      if (Array.isArray(child)) {
        children = child.map((entry, i) =>
          coerceIrNode(entry, depth - 1, `${id}-${slotIndex}-${i}`),
        );
      } else {
        children = [coerceIrNode(child, depth - 1, `${id}-${slotIndex}`)];
      }
      Object.defineProperty(slots, name, {
        value: children,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      slotIndex++;
    }
  }
  return { id, type, props, slots };
}

/** Verify-side fuzz key: the only never-throws requirement is a parseable constant PEM. */
const VERIFY_KEY_PAIR = generateAttestationKeyPair();

const MCP_DEPS: McpServerDeps = {
  serverName: 'genui-fuzz',
  serverVersion: '0.0.0',
  maxSpecBytes: MAX_SPEC_BYTES,
  auditSpec: (raw) => audit(raw),
  inspectLedger,
  verifyBundle: (bundle) => verifyAuditBundle(bundle, { publicKeyPem: VERIFY_KEY_PAIR.publicKeyPem }),
};

/** Every fuzz target, in stable registry order. */
export const FUZZ_TARGETS: readonly FuzzTarget[] = [
  {
    name: 'ir-canonical',
    description: 'canonicalize/canonicalHash on generated JSON values: idempotence through a JSON round-trip',
    input: 'value',
    allowedErrors: [],
    run(input) {
      const value = requireValue(input);
      const first = canonicalize(value);
      if (typeof first !== 'string') fail('canonicalize returned non-string');
      const parsed = JSON.parse(first) as JsonValue;
      if (canonicalize(parsed) !== first) fail('canonicalize not stable through JSON round-trip');
      if (canonicalHash(value) !== canonicalHash(parsed)) {
        fail('canonicalHash differs across JSON round-trip');
      }
    },
  },
  {
    name: 'gate',
    description: 'gate() on coerced IR trees: verdict in the 4-action set, trace JSON-serializable, deterministic',
    input: 'value',
    allowedErrors: [],
    run(input, ctx) {
      const node = coerceIrNode(requireValue(input), 4, 'root');
      const result = gate(node);
      if (
        result.verdict !== 'pass' &&
        result.verdict !== 'transform' &&
        result.verdict !== 'requireApproval' &&
        result.verdict !== 'block'
      ) {
        fail(`verdict outside the action set: ${String(result.verdict)}`);
      }
      if (!isJsonValue({ verdict: result.verdict, trace: result.trace })) {
        fail('gate result (verdict + trace) is not a JSON value');
      }
      if (ctx.index % 8 === 0) {
        const again = gate(node);
        if (
          canonicalHash(jsonSnapshot({ verdict: result.verdict, trace: result.trace })) !==
          canonicalHash(jsonSnapshot({ verdict: again.verdict, trace: again.trace }))
        ) {
          fail('gate not deterministic on identical input');
        }
      }
    },
  },
  {
    name: 'adapter-raw',
    description: 'adaptA2UI(raw text) on mutated official corpus + synthetic text: never throws, arrays out',
    input: 'text',
    allowedErrors: [],
    run(input) {
      const result = adaptA2UI(requireText(input));
      if (!Array.isArray(result.surfaces)) fail('surfaces not an array');
      if (!Array.isArray(result.issues)) fail('issues not an array');
    },
  },
  {
    name: 'adapter-session',
    description: 'A2UISession.apply(generated message) + snapshot: never throws on arbitrary message shapes',
    input: 'value',
    allowedErrors: [],
    run(input) {
      const value = requireValue(input);
      const message: A2UIMessage = {
        ...(isJsonObjectValue(value) ? value : {}),
      } as unknown as A2UIMessage;
      const session = new A2UISession();
      session.apply(message);
      const snapshot = session.snapshot();
      if (!Array.isArray(snapshot.surfaces)) fail('snapshot surfaces not an array');
      if (!Array.isArray(snapshot.issues)) fail('snapshot issues not an array');
    },
  },
  {
    name: 'audit-raw',
    description: 'audit(raw text): never throws, exit code in {0,2}; sampled renderJson must not throw',
    input: 'text',
    allowedErrors: [],
    run(input, ctx) {
      const report = audit(requireText(input));
      const exit = auditExitCode(report);
      if (exit !== 0 && exit !== 2) fail(`auditExitCode outside {0,2}: ${String(exit)}`);
      if (ctx.index % 16 === 0) {
        const rendered = renderJson(report);
        if (typeof rendered !== 'string') fail('renderJson returned non-string');
      }
    },
  },
  {
    name: 'mcp-line',
    description: 'handleMcpLine(arbitrary line) with real audit/inspect deps: never throws, response object or undefined',
    input: 'text',
    allowedErrors: [],
    run(input) {
      const response = handleMcpLine(requireText(input), MCP_DEPS);
      if (response !== undefined && (typeof response !== 'object' || response === null)) {
        fail('handleMcpLine returned non-object non-undefined');
      }
    },
  },
  {
    name: 'policy-compile',
    description: 'compilePolicy(generated document): PolicyCompileError declared; success must yield a 64-hex policyHash, deterministically',
    input: 'value',
    allowedErrors: [PolicyCompileError],
    run(input, ctx) {
      const value = requireValue(input);
      const doc = (isJsonObjectValue(value) ? value : {}) as PolicyDocument;
      const compiled = compilePolicy(doc);
      if (typeof compiled.policyHash !== 'string' || !/^[0-9a-f]{64}$/.test(compiled.policyHash)) {
        fail('policyHash not a 64-char lowercase hex string');
      }
      if (ctx.index % 8 === 0) {
        if (compilePolicy(doc).policyHash !== compiled.policyHash) {
          fail('compilePolicy not deterministic on identical document');
        }
      }
    },
  },
  {
    name: 'tx-ledger',
    description: 'TxLedger.fromEntries(generated arrays) + verifyChain + inspectLedger + rebuild: RangeError declared; restore-ok implies inspect-ok (cross-path), chain verifies',
    input: 'value',
    allowedErrors: [RangeError],
    run(input) {
      const raw: unknown = requireValue(input);
      const entries = (Array.isArray(raw) ? raw : [raw]) as unknown as readonly TxLedgerEntry[];
      const ledger = TxLedger.fromEntries(entries);
      const adopted = ledger.getEntries();
      if (adopted.length !== entries.length) {
        fail(`fromEntries adopted ${adopted.length} of ${entries.length} entries`);
      }
      const chain = verifyChain(adopted);
      if (!chain.ok) fail('restored chain fails verifyChain');
      const inspection = inspectLedger(entries);
      if (inspection.status !== 'ok') {
        fail(`cross-path: fromEntries accepted but inspectLedger reports ${inspection.status}`);
      }
      // rebuild must tolerate a resolver that resolves nothing (unresolved is a report, not a crash)
      const { report } = TxSession.rebuild(ledger, () => {
        throw new Error('unresolved-by-fuzz-resolver');
      });
      if (report.replayedEntries !== adopted.length) {
        fail(`rebuild replayed ${report.replayedEntries} of ${adopted.length} entries`);
      }
    },
  },
  {
    name: 'session-queue',
    description: 'PendingFrameQueue.ingest(generated value): never throws, status in the 4-value set, numeric byte accounting',
    input: 'value',
    allowedErrors: [],
    run(input) {
      const queue = new PendingFrameQueue();
      const result = queue.ingest(requireValue(input));
      if (
        result.status !== 'queued' &&
        result.status !== 'dropped-invalid' &&
        result.status !== 'dropped-oversized' &&
        result.status !== 'overflow'
      ) {
        fail(`ingest status outside the set: ${String(result.status)}`);
      }
      if (typeof result.frameBytes !== 'number' || !Number.isFinite(result.frameBytes)) {
        fail('frameBytes not a finite number');
      }
      if (typeof result.queueFrames !== 'number' || !Number.isInteger(result.queueFrames)) {
        fail('queueFrames not an integer');
      }
    },
  },
];

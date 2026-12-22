# Gate–Agent Negotiation Protocol (GANP) v0.1

**Status**: Draft — open for comment
**Editor**: GenUI-Gate project
**License**: Apache-2.0 (this document); message ids, requirement ids, and cause-code sets are stable across versions (an id may be tightened, split, or deprecated, never silently renumbered)
**Source material**: distilled from the GenUI-Gate reference implementation (the `genui-audit` CLI, the `genui-audit-mcp` server, the `@genui/gate` pipeline, the `@genui/attest` proof formats) with the implementation-specific parts removed.

---

## 1. Introduction

### 1.1 Problem

Generative UI agents and UI gates integrate ad hoc today. An agent that wants its output checked must know, per gate: how to submit (CLI? HTTP? MCP tool?), what a verdict looks like (exit code? stdout prose? JSON?), what exactly is wrong when blocked (guess? re-read logs?), and how to prove the outcome later (screenshot? trust me?). Every agent × gate pairing is a bespoke integration — so in practice agents ship without gates, and gates wait for users.

The Language Server Protocol solved this shape of problem for editors and language tooling: define the protocol once, and every editor gains every language server. GANP does the same for agents and gates: define the conversation once — *what may I generate, judge this, what exactly is wrong, prove it* — so any agent can talk to any gate.

### 1.2 What GANP is

GANP is a transport-agnostic message protocol between a **UI-producing agent** (the client) and a **UI gate** (the server): capability exchange, catalog negotiation, structured audit, a bounded repair loop, and portable proof verification. It standardizes the *conversation*, not the rules: which checks a gate enforces remains the gate's (or its host's) decision, declared as data during the conversation.

Three commitments distinguish GANP from an integration guide:

1. **Every message is data.** Requests and results are JSON; the protocol's entire v0.1 surface is published as a machine-readable document (`messages.json`, §9) alongside this text, so bindings and validators can be generated and checked instead of hand-copied.
2. **Every verdict is structured.** A gate never answers "blocked" in prose. Rule violations carry stable rule ids, severities, actions, and node paths — the actionable unit of a repair loop.
3. **Every audit is reproducible.** Results carry the hashes that pin them (input, IR, policy); identical input yields identical results, and proofs bind to those hashes.

### 1.3 Scope

In scope: the message surface and semantics of the agent↔gate conversation (`hello`, `catalog`, `audit`, `verify`, `ledger`), the repair-loop discipline, conformance levels, and transport bindings.

Out of scope: rule content (which checks a gate runs), model or agent internals, renderer behavior, key custody (who holds signing keys is a deployment decision GANP deliberately does not make), and transport security below TLS / process boundaries.

---

## 2. Terminology

| Term | Definition |
|---|---|
| **agent** | The protocol client: software that produces UI specs and submits them for judgment. |
| **gate** | The protocol server: software that ingests specs, evaluates them deterministically, and returns structured verdicts. |
| **spec** | A serialized interface description produced by an agent. Untrusted input throughout. |
| **catalog** | The data description of components a deployment can render: component names plus a JSON-schema subset per component. |
| **verdict** | The terminal disposition of a surface: one of `pass`, `transform`, `requireApproval`, `block` (closed set, GANP-V1). |
| **rule hit** | A reported rule violation: stable rule id, severity, action, count, and sample node paths. |
| **repair loop** | The agent-side iteration: audit → address rule hits → resubmit, until a terminal verdict or budget. |
| **proof** | A portable, cryptographically verifiable artifact binding a verdict (attestation bundle) or an action history (ledger anchor) to a key. |
| **in-band result** | A domain outcome (blocked, unparseable, unverifiable, tampered) reported as a normal result value with a stable code — never as a protocol error. |

---

## 3. Conformance

### 3.1 Levels

Conformance is claimed at one of three levels. Each level includes all requirements of the levels below it.

- **GANP-A (Audit loop)** — the core conversation: `hello`, `audit`, and the repair loop, with deterministic structured results, in-band failures, declared limits, and fail-closed negotiation.
- **GANP-B (Negotiated generation)** — the catalog negotiation: generation bounded by a data catalog the gate vouches for.
- **GANP-C (Accountable loop)** — proofs: hash-bound attestation verification and ledger forensics.

### 3.2 Claiming conformance

A conformance claim MUST name the level, the version of this document, and the exact revision (commit hash or release) of the implementation under test. The claim is substantiated by executing the verification method of every requirement at the claimed level and below, on the claimed platform matrix. Any requirement whose verification cannot be executed counts as failed.

---

## 4. Protocol overview

### 4.1 Conversation shape

```
agent                                          gate
  │ ── hello {protocolVersions, agent?} ──────▶ │  phase 1: HELLO
  │ ◀── helloResult {protocolVersion, gate,    │
  │                   capabilities, limits}    │
  │                                             │
  │ ── catalog {} ────────────────────────────▶ │  phase 2: CATALOG        (level B)
  │ ◀── catalogResult {catalogHash, components} │
  │                                             │
  │ ── audit {spec, policy?} ─────────────────▶ │  phase 3: AUDIT + REPAIR LOOP
  │ ◀── auditResult (structured report)         │
  │        ... fix rule hits, resubmit ...      │
  │                                             │
  │ ── verify {bundle, publicKey} ────────────▶ │  phase 4: PROVE           (level C)
  │ ◀── verifyResult {ok, reason?}              │
  │ ── ledger {entries, expectedTipHash?} ─────▶ │
  │ ◀── ledgerResult {status, tipHash, ...}     │
```

### 4.2 Messages, not bytes

GANP defines messages; a binding maps each message onto a transport (§7). The reference binding is MCP tools (§7.1). A binding MUST preserve the semantics of §5 and the cause-code sets of §6.6, and MAY add transport-level framing (envelopes, ids, content types) on top.

### 4.3 Versioning

`hello` negotiates the protocol version: the agent offers a list, the gate selects one, and refuses the conversation if the intersection is empty. There is no implicit fallback version (GANP-F1). Cause codes and field names are versioned with the protocol: adding a cause code to a closed set requires a protocol version bump (GANP-V2).

---

## 5. Messages

The normative field lists live in the machine-readable surface (`messages.json`, §9); this section fixes the semantics. The key words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as described in RFC 2119.

### 5.1 hello

- **Request**: `protocolVersions` (array of strings, at least one), `agent` (object `{name, version}`, optional).
- **Result**: `protocolVersion` (the selected version), `gate` (`{name, version}`), `capabilities` (`{catalog: boolean, policies: array of pack names, verify: boolean, ledger: boolean}`), `limits` (`{maxSpecBytes: integer, maxLedgerBytes: integer}`).
- **Errors**: `unsupported-version` (no intersection — fail-closed, no fallback), `invalid-params` (malformed request fields).

An implementation MAY require a successful `hello` before serving other messages; if it does, earlier messages fail with `not-negotiated`. Declared capabilities gate the messages of §5.2 and §5.5–5.6 (GANP-F2); declared limits are enforced before deep processing of any request (GANP-F3).

### 5.2 catalog

- **Request**: empty.
- **Result**: `catalogHash` (canonical hash of the catalog content), `catalogId` (optional), `components` (array of `{name, propsSchema}`).
- **Errors**: `unsupported-capability`, `not-negotiated`.

The catalog is data: identical catalog content MUST yield an identical `catalogHash`, and the components array MUST be stably ordered (lexicographic by name is RECOMMENDED) — GANP-D2. An agent that negotiated a catalog SHOULD generate within it; components outside the catalog are handled by the gate's normal audit semantics, not by the catalog message itself.

### 5.3 audit

- **Request**: `spec` (string), `policy` (optional; a pack name the gate declared in `hello`, or a binding-defined inline policy reference).
- **Result**: the structured report. A conforming result MUST carry: `inputSha256`; per-surface `verdict` from the closed set of §2; per-surface `ruleHits`, each `{ruleId, severity, action, count, samples: [{nodePath, message}]}`; and `parseError` as an in-band boolean flag. Where a renderable tree was built the result carries a per-surface IR hash; where a policy was applied it carries the policy hash (GANP-E1).
- **Errors**: `oversize` (over `limits.maxSpecBytes`), `unsupported-policy`, `not-negotiated`, `invalid-params`.

**A blocked verdict is a result, not an error** (GANP-B2). An unparseable spec is a result with `parseError: true` (GANP-B1). Byte-identical `(spec, policy)` inputs produce byte-identical results (GANP-D1).

### 5.4 The repair loop

The repair loop is a pattern over `audit`, not a separate message:

- The agent iterates on **rule hits** — fix the reported node paths — rather than re-rolling generation blindly (GANP-R3, agent-side discipline).
- Every audit stands alone: the gate MUST NOT require loop state, and resubmitting an unchanged spec is always valid and returns an unchanged report (GANP-R2).
- Termination is the agent's responsibility: stop at the first terminal verdict (pass, host-mediated `requireApproval`, or accepted block) or the agent's own budget. The gate does not track loop state.

### 5.5 verify

- **Request**: `bundle` (the portable attestation artifact, as JSON text or object per binding), `publicKey` (PEM text), optionally the original `spec` and `policy` for full verification.
- **Result**: in-band: `{ok: true, ...checks}` or `{ok: false, reason: <code>, message}`.
- **Errors**: `oversize` (over `limits.maxSpecBytes` for bundle, key, or spec text), `unsupported-policy` (unknown policy name), `not-negotiated`, `invalid-params`.

The v0.1 reason closed set: `bad-format`, `bad-signature`, `input-mismatch`, `missing-surface`, `extra-attestation`, `verdict-mismatch`, `policy-required`, `policy-mismatch`. Verification never throws: an unverifiable bundle is an in-band result (GANP-B1). When the original spec is supplied, the verifier MUST re-run the audit and re-derive every surface verdict — a divergent verdict is `verdict-mismatch` (the determinism commitment, checked rather than assumed). With a policy-signed bundle, full verification is fail-closed: missing policy context is `policy-required`.

### 5.6 ledger

- **Request**: `entries` (JSON text of the hash-chained entry array), `expectedTipHash` (optional, a tip witnessed earlier).
- **Result**: `{status, entryCount, tipHash, kindCounts, firstBrokenIndex?, entryIndex?, tipMatches?}` with `status` from the closed set `ok` | `parse-error` | `shape-error` | `chain-broken`; `tipMatches` is present iff `expectedTipHash` was provided and the status is `ok`.
- **Errors**: `oversize` (over `limits.maxLedgerBytes`), `not-negotiated`, `invalid-params`.

Chain-shape problems and tamper evidence are in-band results; the witnessed-tip comparison detects rewrites, truncation, or extension after the witness (GANP-B1, GANP-E2).

---

## 6. Requirements

Requirement identifiers are stable (`GANP-<category><number>`). Each requirement carries a stated verification method; a conformance claim is substantiated by executing it.

### 6.1 Determinism (D)

**GANP-D1** (level A) — `audit` MUST be a pure function of `(spec, policy)`: byte-identical inputs produce byte-identical structured results.
*Verification*: double-invocation property test; cross-binding hash equality on a shared corpus.

**GANP-D2** (level B) — `catalog` results MUST be deterministic and stably ordered; identical catalog content yields an identical `catalogHash`.
*Verification*: double-invocation test plus key-order permutation test.

### 6.2 In-band results (B)

**GANP-B1** (level A) — domain failures (blocked verdicts, parse errors, unverifiable proofs, broken chains) MUST be reported as normal results carrying stable machine-readable codes, never as protocol or transport errors.
*Verification*: golden tests over the full failure matrix.

**GANP-B2** (level A) — a blocked verdict MUST be distinguishable from a protocol error in the result structure itself; exit-code-only or prose-only signaling does not conform.
*Verification*: structural assertions on blocked and error fixtures.

### 6.3 Fail-closed (F)

**GANP-F1** (level A) — version negotiation MUST fail closed: an empty version intersection refuses the conversation with `unsupported-version`; no silent fallback.
*Verification*: negotiation goldens (empty intersection, unknown versions, valid overlap).

**GANP-F2** (level A) — messages exercising a capability the gate did not declare MUST be refused with `unsupported-capability`, never degraded or partially served.
*Verification*: capability-matrix tests across all messages × declared-capability combinations.

**GANP-F3** (level A) — every limit declared in `hello` MUST be enforced before deep processing of the corresponding request.
*Verification*: oversize boundary tests (at limit, limit + 1).

### 6.4 Evidence (E)

**GANP-E1** (level A) — every audit result MUST carry the hashes that pin it: `inputSha256`; a per-surface IR hash where a tree was built; the policy hash where a policy was applied.
*Verification*: schema assertions over the reference corpus.

**GANP-E2** (level C) — proofs MUST bind cryptographically to the hashes of GANP-E1: attestations sign them; ledger anchors sign the chain tip.
*Verification*: tamper matrix — each bound field independently mutated produces an in-band verification failure.

### 6.5 Repair loop (R)

**GANP-R1** (level A) — rule hits MUST carry `{ruleId, nodePath, message}`: the minimal actionable unit for an agent repair step.
*Verification*: schema assertions over blocked fixtures.

**GANP-R2** (level A) — the gate MUST NOT require repair-loop state: every audit is independent, and resubmission of identical input is always valid.
*Verification*: stateless double-audit test (interleaved audits of distinct specs produce no cross-talk).

**GANP-R3** (level A, agent-side) — the agent SHOULD iterate on rule hits rather than re-rolling generation; the loop terminates on a terminal verdict or the agent's budget. (Discipline on the client side; not gate-verifiable.)

### 6.6 Vocabulary (V)

**GANP-V1** (level A) — the verdict vocabulary is the closed set `{pass, transform, requireApproval, block}`; a result carrying any other verdict does not conform.
*Verification*: type-level closure plus golden tests.

**GANP-V2** (level A) — in-band cause codes (§5.5 reasons, §5.6 statuses) are closed sets versioned with the protocol; adding a code requires a protocol version bump.
*Verification*: schema drift test against the machine-readable surface.

---

## 7. Transport bindings

### 7.1 MCP (reference binding)

Each GANP message maps to one MCP tool. Tool names are binding-level:

| GANP message | MCP tool | Reference server |
|---|---|---|
| `audit` | `audit_a2ui_spec` | implemented |
| `ledger` | `tx_ledger_inspect` | implemented |
| `hello` | `genui_hello` | implemented |
| `catalog` | `genui_catalog` | implemented (refused: this gate declares `catalog: false` — GANP-F2) |
| `verify` | `genui_verify` | implemented |

MCP carries its own `initialize`; GANP `hello` rides as a tool so capabilities and limits stay protocol-visible regardless of transport. In-band results are tool results (a blocked report is a normal tool result); protocol violations surface as JSON-RPC errors — matching the reference server's existing discipline. The reference binding keeps the JSON-RPC numeric `error.code` and carries the closed GANP cause code in `error.data.ganpCode`. A stateless server MAY omit `not-negotiated` because it does not require a prior `hello`.

### 7.2 JSON-RPC 2.0 over stdio (informative)

A separate direct-method JSON-RPC binding could map method names to message ids (`hello`, `catalog`, `audit`, `verify`, `ledger`). This is informative and is not exposed by the reference MCP server, which serves GANP messages through MCP tools.

### 7.3 HTTP (informative, future)

`POST /v0.1/<message>`: HTTP 200 for in-band results — including blocked verdicts — with the result as the JSON body; 4xx/5xx reserved for transport and protocol-level failures only.

---

## 8. Security considerations

- **Specs are untrusted input.** Limits are enforced before deep parsing (GANP-F3); deterministic evaluation means a hostile spec cannot probe environment-dependent state — the result leaks nothing about the gate's environment.
- **Key custody stays off-protocol.** `verify` takes a public key. Signing never rides the protocol: the party holding a private key produces proofs off-protocol and submits them for verification. A GANP endpoint never needs to hold a private key to conform.
- **Proofs and ledgers arrive as untrusted text.** Shape validation and cryptographic checks precede any trust decision; failures are in-band and never fatal to the endpoint.
- **Determinism is a privacy posture.** No wall clock, no randomness, no environment reads — the same property that makes verdicts reproducible makes the gate unprobeable.

---

## 9. Machine-readable surface

`messages.json` (adjacent to this document) publishes the full v0.1 surface as data: per message — id, phase, level, request and result fields, error codes, and the reference MCP tool name — plus the protocol's closed vocabulary sets and the requirement index. Bindings and validators should be generated from it, not hand-copied from this text. The GenUI-Gate test suite validates its internal consistency on every run.

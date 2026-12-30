# GenUI Gate — Architecture and Design

**Status**: v0.x — the M1 runtime gate is implemented; the standards and ecosystem surfaces ship incrementally.
**Audience**: contributors, integrators, and reviewers who want the engineering picture without reading the Chinese working documents.

This document describes GenUI Gate *as built*: the layers, the invariants each layer holds, and the reasons behind them. The normative engineering specification is the internal v2 design document (Chinese, [`docs/产品设计v2-修订.md`](../产品设计v2-修订.md)); the open-source scope is defined by [`docs/产品设计v3-开源版.md`](../产品设计v3-开源版.md). For scope questions those documents govern; for behaviour questions the code and its tests govern.

---

## 1. The problem

Agents increasingly emit UI declarations (A2UI and similar protocols) that hosts render directly. Nothing in that default pipeline answers the questions a host must answer before rendering:

- Is this structure sound? (parse, references, depth, size)
- Can it hurt the host? (DoS shapes, dangling references, unbounded sizes)
- Is it accessible? (headings, landmarks, labels, focus order)
- Can it be manipulated? (prompt injection in text or actions, dark patterns)
- What happened — and can it be undone? (verdict, evidence, rollback)

GenUI Gate is a deterministic quality and accessibility gate that answers these questions **before** the UI is rendered: ESLint for agent UI, Lighthouse-style shareable reports, and a runtime gate with pending-inert preview, confirmation, and rollback. It is protocol-agnostic (A2UI is the first adapter), Apache-2.0, with no telemetry and no accounts.

**Non-goals**: GenUI Gate is not another renderer and does not score models or UI aesthetics. It is the quality layer of a protocol ecosystem, not a replacement for one.

---

## 2. Design principles

1. **Determinism is the product.** Evaluation of a spec is a pure function of `(spec, policy, catalog)`: the same inputs produce the same `(IR′, verdict, trace)` on any platform. No wall clock, no randomness, no locale-sensitive comparison; stable iteration order everywhere; explicit stacks for tree traversal so a deep tree cannot overflow the call stack.
2. **Budgets before features.** Every stage has a stated hard limit (DoS) or performance budget (latency), and budgets are measured in CI rather than asserted in prose.
3. **Explicit trust boundaries.** The agent's spec is untrusted input. Catalog and policy are trusted (data-only, closed-schema). User actions and the host are trusted. Renderers accept only gate output.
4. **Degrade, don't fail dead.** A gate failure is caught and fails closed into a fallback path; the failure matrix pins the exact behaviour of every failure row with golden tests. Residual risks (OOM, event-loop starvation) are declared out of scope instead of quietly promised.
5. **Privacy by default: nothing leaves the process.** No telemetry egress, no phone-home, no accounts. Metrics are local, the HTML report is a self-contained file, and the playground runs with zero network after page load.
6. **Rules are data, not code.** Policy documents are closed-schema JSON with named built-in predicates and fixers — no executable expressions, no regex in rules. A policy is something you can hash, sign, and diff.
7. **Evidence over assertion.** Every guarantee carries a verification method (property test, golden vector, cross-platform CI, chaos/fuzz injection, e2e). Conformance is a passing test run — the same commitment GQF demands of any governance system.

---

## 3. System map

### 3.1 Layers

```
Host application (React / Vue / native)
  └─ @genui/gate-react           thin integration: pending-inert, fallback, two-phase apply
Session layer (@genui/session)   ingest → arbitrate → stage/commit → snapshot/revert → local metrics
  ├─ @genui/tx                   agent action transactions: hash-chained evidence ledger
  ├─ @genui/timetravel           tamper-evident timeline, fresh diffs, step replay
  └─ @genui/attest               ed25519 verdict attestations + ledger anchors
Gate core (@genui/gate)          limits → schema/whitelist → policy → budget → fix   (pure, no I/O)
  └─ @genui/policy               data-only rule compiler + evaluator (shadow / enforce)
       └─ @genui/ir              IR model, canonical JSON (JCS subset), pure-TS sha256
Adapters (@genui/adapter-a2ui)   A2UI message streams → IR, resync, 17 issue codes
Tooling (outside the runtime path)
  genui-audit CLI · genui-audit-mcp · @genui/playground · @genui/cdn
  @genui/bench · @genui/corpus · @genui/catalog · @genui/fuzz · @genui/e2e
```

### 3.2 Packages

| Package | Role | Runtime dependencies |
|---|---|---|
| `@genui/ir` | IR node model, canonical JSON, deterministic sha256 | — |
| `@genui/gate` | Gate pipeline: limits, schema subset, whitelist, budget, fix, verdict aggregation | `@genui/ir` |
| `@genui/policy` | Data-only rule compiler/evaluator; baseline a11y / security / dark-pattern packs | `@genui/ir`, `@genui/gate` |
| `@genui/session` | Frame queue, proposal state machine, arbitration, rollback, local metrics | `@genui/ir`, `@genui/gate`, `@genui/tx` |
| `@genui/tx` | Action transactions: hash-chained ledger, `TxSession`, all-or-nothing batches, restore-and-resume, in-flight cancellation | `@genui/ir` |
| `@genui/timetravel` | Time-travel debugger core over session history | `@genui/ir`, `@genui/gate`, `@genui/session` |
| `@genui/attest` | ed25519-signed verdict attestations and ledger anchors | — (`node:crypto`) |
| `@genui/adapter-a2ui` | A2UI v0.9.x / v1.0 message streams → IR; the official corpus as goldens | `@genui/ir` |
| `@genui/gate-react` | React pending-inert layer, `GateSurface`, two-phase apply, fallback rendering | `@genui/gate`, `@genui/ir`, `@genui/session` |
| `@genui/proposer-example` | Rule-based proposer + closed-loop measurement rig (no LLM) | `@genui/ir`, `@genui/gate`, `@genui/session`, `@genui/adapter-a2ui` |
| `@genui/demo-app` | Closed-loop demo: propose → gate → inert preview → confirm → revert | `@genui/gate-react`, `@genui/ir`, `@genui/proposer-example`, `@genui/session` |
| `@genui/catalog` | Derives a gate catalog (`propsSchema` subset) from TypeScript `Props` types via ts-morph | — |
| `@genui/bench` | GenUI-Bench repair-track benchmark and scorer | — |
| `@genui/corpus` | Open corpus CLI: 53 official specimens + sidecar-provenanced community specimens, manifest, report pages | — |
| `@genui/fuzz` | Continuous fuzzing harness for the hostile input surfaces | — |
| `@genui/playground` | Static in-browser audit page (zero network, esbuild bundle) | `@genui/policy` |
| `@genui/cdn` | Single-file IIFE bundle of the audit pipeline (global `GenUIGate`) | `@genui/ir`, `@genui/gate`, `@genui/policy`, `@genui/adapter-a2ui` |
| `genui-audit` | Headless audit CLI: text / JSON / single-file HTML / CI annotations / attest / ledger | — (bundled with esbuild) |
| `genui-audit-mcp` | MCP server: `audit_a2ui_spec`, `tx_ledger_inspect`, `genui_hello`, `genui_catalog`, `genui_verify` | — (hand-written JSON-RPC) |
| `@genui/e2e` | Playwright/Chromium specs: pending-inert + closed loop | — |

### 3.3 Dependency rules

- Core packages are pure, synchronous, and have **zero third-party runtime dependencies**. They use no DOM APIs and no Node APIs — that is what lets the same code run in a browser, in Node (server-side re-computation), in the CDN bundle, and in the playground.
- `gate` imports only `@genui/ir`; `policy` builds on `ir` + `gate`; `session` builds on `ir` + `gate` plus `tx`; adapters depend only on `ir`; `gate-react` touches only the session API. Framework integrations never reach into core internals.
- `axe-core`, Playwright, and other test tooling stay **devDependencies** — they never enter the runtime dependency graph.
- Platform differences enter only through injected values (e.g. evaluation time, keys), never through ambient clock or randomness.

---

## 4. IR: normalization, streaming, hashing

### 4.1 Node model

```ts
interface IRNode {
  id: NodeId;                        // adapter-assigned, stable within a session
  type: ComponentId;                 // catalog component id; unknown = outside the whitelist → block
  props: JsonObject;                 // normalized JSON values
  slots: Record<string, IRNode[]>;   // named child slots
  bindings?: BindingRef[];           // data bindings; only host-registered sources
}
type IR = IRNode;
```

- Specs are untrusted JSON. Adapters parse them with explicit constructors and explicit stacks — no deep merge, no prototype pollution, no recursion on untrusted depth.
- Unknown fields are preserved but ignored by the gate (forward compatibility); unknown component types are blocked by the whitelist (security before compatibility).
- The IR has no layout coordinates: spatial composition belongs to host templates and catalogs, not to agent output.

### 4.2 Streaming: commit frames and pending-inert

- The A2UI adapter translates a message stream into operations (create surface, upsert component, update props, delete) addressed by JSON Pointer, with 17 issue codes: missing/duplicate component ids, dangling child references, reference cycles, invalid envelopes, bad JSON pointers, and so on.
- Operations group into **commit frames**. The gate runs the full pipeline at frame boundaries only; inside a frame a fast `limits` check protects the host from streaming DoS.
- **Pending frames are forced inert.** Nodes belonging to an uncommitted frame render inside an `inert` boundary: not focusable, not clickable (`pointer-events: none`), excluded from the focus order and accessibility tree, visually marked "pending review". At the commit boundary a `pass`/`transform` verdict lifts the boundary; a `block`/`requireApproval` verdict removes the whole pending subtree and renders the fallback. This closes the streaming TOCTOU window in which a malicious agent could put a fake form on screen before `block` lands. The promise is verified in a real browser (Playwright/Chromium), not jsdom alone: during pending, `focus()`/`click()` on pending nodes must not move `document.activeElement` into the subtree and must dispatch zero events.
- **Backpressure**: the pending-frame queue is bounded at **100 frames or 4 MB accumulated, whichever comes first**; a single frame is capped at **256 KB**. Overflow drops the oldest unprocessed frame and raises a resync flag — the adapter replays surface state (`createSurface`). Invalid frames (non-JSON values, cycles, depth > 255, non-plain objects) are isolated at the door and never reach the gate.

### 4.3 Canonical JSON and hashing

- Canonical JSON is a strict subset of JCS (RFC 8785): lexicographic key order, UTF-8, no whitespace, normalized numbers. Hashes are computed over the canonical form, never over raw bytes.
- sha256 is a pure-TypeScript implementation, cross-checked against NIST vectors and `node:crypto` on random inputs; core packages never import Node APIs.
- Determinism is enforced by tests and CI: the same fixture must produce the same hashes on every platform, and CI runs the pipeline goldens on ubuntu and windows with the whole official corpus digest-pinned.
- Every verdict has a reproducible identity: `specHash` (input), `irPrimeHash` (output), `verdictDigest` (verdict + trace rule-id sequence), `policyHash`, `catalogHash`, `engineVersion`.

---

## 5. Gate core

### 5.1 Pipeline (fixed order)

1. **limits** — hard DoS caps, fail-closed (violation → `block` with an explainable trace: rule id, node path, reason).
2. **schema** — props validated against the catalog manifest's JSON Schema subset: `type`, `required`, `enum`, `const`, numeric/length bounds, `maxItems`, nested objects up to depth 8, `additionalProperties: false`; no `$ref`, no `format`, no `pattern` (no regex — same ReDoS stance as policy rules).
3. **whitelist** — component whitelist against the catalog; unknown components block.
4. **policy** — a pluggable evaluator (`GateOptions.policy`, typically `evaluatePolicy(compiledPolicy, ir)`). Shadow hits are recorded as `pass` with a `shadowAction`; enforce hits carry their action; `transform` requests carry named fixers.
5. **budget** — content budgets: max text length 10 000 code points, max list length 100 per prop, recursive scan with bounded work.
6. **fix** — named fixers applied in deterministic order, bounded chain (≤ 50 requests); any fixer that does not actually resolve its rule is degraded to `requireApproval` and its change is not kept.

`gate(ir, options)` returns `{ ir, verdict, trace }` — the (possibly fixed) IR′, the strictest aggregated action, and an ordered trace of every rule evaluation and fix (`ruleId`, `severity`, `action`, `nodePath`, `message`, optional `before`/`after`). The gate performs no telemetry and takes no snapshots: it is a pure function. `aggregate()` takes the strictest action (`pass < transform < requireApproval < block`); `isValidVerdictCombo()` encodes which severity × action pairs are legal.

### 5.2 Verdict model

| severity \ action | pass | transform | requireApproval | block |
|---|---|---|---|---|
| info | yes | — | — | — |
| warn | yes (recorded) | auto-fix + light UI note | optional | — |
| error | — | auto-fix (reversible) | yes | yes + fallback |
| critical | — | — | — | yes + fallback + quarantine |

Illegal combinations (e.g. critical + transform) are rejected at policy compile time. The verdict is the maximum action in the trace.

### 5.3 Hard limits

| Limit | Default |
|---|---|
| Tree depth | 32 |
| Total nodes | 2 000 |
| Children per node | 64 |
| Single prop size | 16 KB |
| Single frame | 256 KB |
| Pending queue | 100 frames / 4 MB (whichever trips first) |
| Fix chain applications | 50 per evaluation |

Defaults live in `DEFAULT_LIMITS`, `DEFAULT_BUDGETS`, and `DEFAULT_SESSION_LIMITS`; hosts can override them per call.

### 5.4 Fixer completeness contract

A rule that offers a fixer must guarantee: **after the fix is applied, the rule no longer fires on the resulting IR′**. A fixer that cannot guarantee this may not register a transform path — only `requireApproval` or `block`. The gate re-evaluates the rule after fixing and degrades incomplete fixes at runtime; property tests verify that re-gating a gated result leaves the tree unchanged (see §11.1).

### 5.5 Performance budgets

- `gate()` full pipeline p99 ≤ 5 ms at 500 nodes / depth 12. Reference-host measurement: **p99 0.81 ms** (Windows / Node 24, 2026-11-04) — no memoization needed; p99 is host-dependent.
- Session frame ingest p99 ≤ 10 ms.
- Both budgets run in CI with a calibrated `--max-p99-ms 50` tolerance for shared-runner jitter: `pnpm bench` and `pnpm bench:session` exit 0 inside tolerance, 2 outside.

---

## 6. Policy system

### 6.1 Rules are data, not code

A policy document is JSON. Each rule has `id`, `match` (component/props data predicates), `check` (name of a built-in predicate), optional `fixer` (name of a built-in fixer), `severity`, `action`, `mode`, and `message`. The rule schema is a closed field set — there is no `code` or `expression` field, and the fuzz suite asserts that policy documents with code-shaped fields are rejected 100% at compile time. Rules contain no regex; built-in pattern predicates use bounded matching.

- `compilePolicy(doc, options)` validates and compiles to an indexed predicate table; the hash of the compiled artifact is `policyHash`.
- `evaluatePolicy(compiled, ir)` returns `{ entries, fixRequests }`.
- Three baseline packs ship with the package: `BASELINE_A11Y`, `BASELINE_SECURITY`, `BASELINE_DARKPATTERN`.

### 6.2 Modes: off / shadow / enforce

- **shadow** — evaluate and record only: a trace entry with `action: 'pass'` and a `shadowAction`; never affects the verdict. New rules start in shadow so their hit rate can be measured before anyone turns them on.
- **enforce** — contributes its action to the verdict.
- **off** — not evaluated.

### 6.3 Baseline packs

- **a11y** (15 rules): 11 shadow rules — heading order, landmarks, focus order, image alt, interactive name, field label, document lang, multiple main, media description, empty text, autofocus — plus 4 enforce rules that block structural contradictions: positive tabindex hijacking sequential focus, contradictory slider range, empty choice control, empty tabs control.
- **security** (3 rules, shadow): prompt injection in text payloads, prompt injection in action payloads, cloaked hidden text.
- **dark-pattern** (3 rules, shadow): fake urgency, fake scarcity, confirmshaming (DSA/FTC-named manipulation copy).

Shadow hits appear in reports and CI annotations as warnings but never block; an enforce rule that fires blocks the surface.

---

## 7. Runtime session

### 7.1 Frame intake and backpressure

`PendingFrameQueue` validates every incoming frame at the door: `isJsonValue` rejects cycles, excessive depth, non-plain objects, `undefined`, and functions as a whole frame (fail-closed — quarantined, never queued). It enforces the per-frame byte cap and the queue's dual bound (frames or bytes, whichever trips first). Overflow drops the oldest unprocessed frame and raises a resync flag; the queue never drops a frame silently.

### 7.2 Proposals, arbitration, two-phase apply

`ProposalSession` is a per-zone state machine with single-writer semantics:

```
stage ──► staged (preview) ──commit──► applied ──► reverted | locked | superseded
  ▲                 │ abort
  └─────────────────┘
```

- A zone has at most one staged proposal at a time; a new proposal supersedes the staged one (`abortedPreviousId` in the stage result). Property tests assert that no proposal sequence leaves two concurrently staged proposals in one zone.
- `stage(zone, gateResult, request)` runs arbitration and produces a structural diff. Preview and commit consume the **same IR′** (same `irPrimeHash`), so "preview shows one thing, commit applies another" is structurally excluded and asserted by e2e.
- Arbitration is a fixed, deterministic priority order: **user lock (zone hard stop) > user preference > platform policy (zones/budget) > agent proposal**. The result, including its reason, is rendered from the trace — never generated by an LLM.
- Confirmation policy: `user-confirm` (default for operator-facing flows), `auto` (low-risk whitelisted changes, with a "restore default" path), `never`. A `requireApproval` verdict forces confirmation; an `auto` flow cannot bypass it.
- `diffTrees(before, after)` produces a path-keyed structural diff.

### 7.3 Rollback

- Snapshots exist only at commit boundaries: `{ irPrimeHash, root reference (structurally shared), focusHint, inflight: AbortToken[] }`, held in a ring (default 20).
- `revert(zone)` order: cancel in-flight (registered AbortTokens) → pause ingestion → restore IR′ → restore focus (best-effort) → resume ingestion.
- Anti-poisoning: a snapshot whose `irPrimeHash` no longer matches its tree is discarded with a degrade event.
- Component state (form input, scroll position) is **not** restored; the revert path surfaces an explicit "layout restored, some input not preserved" notice (golden-tested). State serialization/rehydration is deliberately out of scope for now.

### 7.4 Local metrics

`SessionMetrics` records interaction classes per zone: `acceptAsIs`, `acceptAfterEdit`, `rollback`, `ignore`, `lock` (split into `activeLock` vs `dormantLock` by prior interaction). Health is a combined reading, not a single rate: the interaction rate must clear the engagement gate before "low rollback" means anything — low rollback with zero interaction is a false green. Everything is local; there is no network egress.

---

## 8. Evidence and forensics

### 8.1 RenderSource binding

`@genui/gate-react` renders only IR′ issued by the same session's gate. Anything else — a raw spec or IR, a cross-session IR′, a forged object — is refused and emits an audit event. Preview and commit share the same IR′ identity.

### 8.2 Signed verdict attestations

`@genui/attest` signs the four elements of a verdict — gate version, policy hash, IR hash, verdict — with ed25519 (deterministic, RFC 8032; zero npm dependencies, `node:crypto` is available in Node and consumers verify offline). A `VerdictAttestation` is JSON-only, offline-verifiable, and storable inside a ledger entry.

- `verifyAttestation` never throws: `bad-format`, `bad-signature`, and `binding-mismatch` are in-band results. Only a caller-supplied unparsable public key is a contract violation.
- The signing payload is a positional array (`[formatVersion, gateVersion, irHash, verdict, policyHash]`), so key order can never change the signed bytes.
- Trace is not signed: the verdict is the commitment; the trace is diagnostic material.
- CLI: `genui-audit keygen`, `--attest` / `--attest-out`, and `genui-audit verify`.

### 8.3 Action transactions and the hash-chained ledger (`@genui/tx`)

- Every state transition of an agent action transaction is appended to an append-only hash chain (`prevHash` → entry hash). Any rewrite, truncation, or reordering breaks the chain.
- `TxSession` is the transaction state machine: **batch transactions are all-or-nothing**, **restore-and-resume** rebuilds a session from a persisted ledger, **in-flight cancellation** aborts pending work, and a session can be rebuilt from a ledger alone.
- `inspectLedger(entries)` is forensic and never throws: status `ok` / `shape-error` / `chain-broken` (plus `parse-error` for non-JSON input via MCP), per-kind counts, and the `tipHash`. Given an `expectedTipHash` witnessed earlier, `tipMatches: false` means the ledger was rewritten, truncated, or extended after the witness.

### 8.4 Ledger anchors

`@genui/attest` signs a ledger tip (`tipHash`, `entryCount`, gate version) into a `LedgerAnchor`. Because every entry commits to its predecessor, one signature over the tip covers the whole history and proves both "this exact history" and "issued by this key". An empty chain (`''`, 0 entries) can be anchored too — "nothing happened", signed.

CLI: `genui-audit ledger <file> --sign … --anchor-out …`, verify with `--key … --anchor …`.

### 8.5 Time travel (`@genui/timetravel`)

`buildTimeline(history)` re-verifies every snapshot's canonical hash (`specHash(irPrime) === irPrimeHash`) and flags tampered entries per entry — still shown, because a debugger must expose what was touched. `diffAt` / `diffBetween(from, to)` recompute fresh diffs at debug time; `stepDiffs(from, to)` replays step by step forward or backward. Pure functions, JSON-serializable output.

### 8.6 What the evidence proves — and what it does not

- **Proves**: the evaluation function's determinism and correctness (same input, same verdict, same hash); the integrity of the recorded history (hash chain); the producer's identity over the tip (ed25519 anchor).
- **Does not prove**: that a fully compromised client did not forge the whole chain. The guarantee is **tamper-evident**, not tamper-proof. Claims like "cannot be bypassed" are out of scope by design.

---

## 9. Threat model

| # | Threat | Mitigation |
|---|---|---|
| T1 | UI phishing / impersonation (prompt injection yields a fake login or payment form) | Sensitive components only in build-time-registered zones; catalog whitelist; critical block + event; pending-inert (T7) stops streaming preemption |
| T2 | Data exfiltration via bindings or URLs | `BindingRef` only references host-registered, session-level sources; no URL-shaped props outside the manifest; e2e egress capture |
| T3 | Spec-flooding DoS | Hard limits (§5.3) + quarantine + dual-bound frame queue + resync |
| T4 | Gate itself as attack surface | Rules are data (closed schema + fuzz rejection tests); named built-in fixers; bounded matching; explicit-stack traversal |
| T5 | Parser differentials / prototype pollution | Explicit constructors, field-by-field copy, no deep merge, canonical hash, cross-platform matrix |
| T6 | Snapshot poisoning / rollback abuse | `irPrimeHash` check on restore; locked zones ignore proposals |
| T7 | Streaming TOCTOU: a fake form becomes interactive before `block` lands | Pending frames forced inert; e2e asserts zero interactive path before the verdict |
| T8 | Client bypasses the gate | RenderSource binding + receipt chain + attestation (tamper-evident, not tamper-proof) |

---

## 10. Failure behavior

Fail-closed, never fail-dead. Each row is pinned by golden tests:

| Module | Failure | Behavior |
|---|---|---|
| adapter | malformed / truncated stream | Isolate the frame + fallback + resync; quarantine count |
| gate | any exception | GateGuard catches → fail-closed fallback; quarantined dump stays local by default |
| policy compile | error or attempted loosening | Refuse session creation (fail-closed) |
| catalog | missing component / version mismatch | Block with an explicit missing list |
| snapshot | `irPrimeHash` mismatch on restore | Discard the snapshot + degrade event |
| renderer | receives a non-RenderSource input | Refuse rendering + audit event |
| pending frame | verdict is block / requireApproval | Remove the whole subtree + fallback |
| ledger | malformed entries | `shape-error` / `chain-broken`, in-band, never throws |

`@genui/fuzz` continuously attacks the hostile input surfaces (9 targets across ir / gate / adapter / audit / mcp / tx / session): deterministic seeds, corpus mutation, findings written as artifacts. CI runs it (1 000 iterations / 60 s) and a scheduled workflow keeps it running.

---

## 11. Determinism and verification

### 11.1 Idempotency

`gate(gate(x).ir) ≡ gate(x)` is defined on the `(IR′, verdict)` pair, not on the trace:

```
let (ir1, v1) = gate(x)
let (ir2, v2) = gate(ir1)
assert canonicalHash(ir2) === canonicalHash(ir1)   // IR fixed point
assert v2 === project(v1)                          // pass→pass, transform→pass, requireApproval→requireApproval, block→block
```

`transform → pass` relies on the fixer completeness contract (§5.4).

### 11.2 Test layers

- **Unit** — every public function: happy path, boundary, rejection paths.
- **Property (fast-check)** — determinism, idempotency, round-trip properties; ≥ 100 random cases per property in CI; failures carry a reproducible seed.
- **Golden vectors** — NIST vectors for sha256, hand-written canonical-JSON goldens (nesting, escapes, `-0`), and the whole official A2UI fixture corpus (53 examples, v0.9.1 + v1.0) as end-to-end pipeline goldens.
- **Cross-validation** — pure-TS sha256 against `node:crypto` on ≥ 1 000 random inputs (test files only).
- **Cross-platform** — CI runs the suite on ubuntu and windows; corpus digests are pinned.
- **Failure-matrix goldens** — five packages (gate / session / policy / proposer / demo) pin the exact outcome of every failure row.
- **Fuzz** — 9 targets, deterministic seeds; CI 1 000 iterations / 60 s.
- **E2E** — Playwright/Chromium: the pending-inert core promise and the full closed loop (propose → gate → inert preview → confirm → revert).
- **Bench** — `pnpm bench`, `pnpm bench:session` compared against budgets.
- **Coverage** — thresholds 90 / 90 / 85 / 90 (statements / branches / functions / lines).

That is what "determinism is the product" means operationally: every property above is a test, not a promise.

---

## 12. Standards and ecosystem surfaces

- **GQF — Generated UI Quality Framework**, [`docs/gqf/GQF-v0.1.md`](../gqf/GQF-v0.1.md): a conformance standard for GenUI governance systems. Three levels — GQF-A (Safe), GQF-AA (Governed), GQF-AAA (Accountable) — and 28 requirements, each with a stated machine-verifiable test method. Machine-readable index: [`requirements.json`](../gqf/requirements.json). GenUI Gate is the reference implementation.
- **GANP — Gate–Agent Negotiation Protocol**, [`docs/ganp/GANP-v0.1.md`](../ganp/GANP-v0.1.md): the transport-agnostic agent ↔ gate conversation. Five messages — `hello`, `catalog`, `audit`, `verify`, `ledger`; three levels (A / B / C); 14 requirements; the whole surface is published as data in [`messages.json`](../ganp/messages.json) and validated on every test run. The MCP server is the reference binding.
- **MCP server** (`genui-audit-mcp`): zero-dependency JSON-RPC 2.0 + MCP subset over stdio. `audit_a2ui_spec`, `tx_ledger_inspect`, and the GANP tools `genui_hello`, `genui_catalog`, `genui_verify`. Bad input is an in-band result, never a protocol error.
- **GenUI-Bench** (`@genui/bench`, `pnpm genui-bench`): deterministic repair-track benchmark. 21 tasks (a11y 14, security 2, dark-pattern 2, structural 3), each with a prompt, a seed spec, expected rule ids, and a reference repair. Scored by rule-set delta — `fixed` / `remaining` / `introduced` against a merged 21-rule policy — with no LLM judge. Multi-round repair is evaluated per task (`<taskId>.r1.json`, `.r2.json`, …); the report aggregates first-round passes and median rounds-to-pass.
- **Open corpus** (`@genui/corpus`, `pnpm corpus`): 53 official A2UI specimens referenced in place (verbatim, never modified, upstream Apache-2.0) plus community specimens with mandatory `<file>.meta.json` provenance sidecars. `manifest.json` is drift-locked byte-for-byte; per-specimen report pages and an index are published to GitHub Pages at `/corpus/`. `pnpm corpus capture <file> --name <n> --license <l>` files raw output verbatim — validation is fail-loud before anything is written, overwrites and id collisions are refused, and failures are corpus data too (the verdict is printed, the specimen is kept).
- **CLI** (`genui-audit`, published to npm): text report, `--json`, single-file `--html`, `--github` CI annotations, `--policy` packs or a custom JSON policy, `--attest` / `verify`, and `ledger` inspection and anchoring. Exit codes: `0` pass · `1` usage or read error · `2` blocked.
- **Playground** (`@genui/playground`) and **CDN bundle** (`@genui/cdn`): the same pipeline in the browser — a static page (paste a spec, pick a pack, get a report byte-identical to the CLI) and a single-file IIFE exposing `GenUIGate.auditWithPreset`, `renderText`, `auditExitCode`, the primitives and the policy layer. Both run with zero network.

---

## 13. Document map

English:

| Document | Content |
|---|---|
| [`README.md`](../../README.md) | Overview, CLI / MCP / playground usage, repo layout |
| [`docs/en/ARCHITECTURE.md`](ARCHITECTURE.md) | This document — architecture as built |
| [`docs/en/DEVELOPMENT.md`](DEVELOPMENT.md) | Toolchain, tests, conventions, contribution workflow |
| [`docs/gqf/GQF-v0.1.md`](../gqf/GQF-v0.1.md) | GQF standard (v0.1 draft) |
| [`docs/ganp/GANP-v0.1.md`](../ganp/GANP-v0.1.md) | GANP protocol (v0.1 draft) |

Chinese (internal working documents; the engineering specification is authoritative there):

| Document | Content |
|---|---|
| [`docs/产品设计v2-修订.md`](../产品设计v2-修订.md) | Engineering specification (normative) |
| [`docs/产品设计v3-开源版.md`](../产品设计v3-开源版.md) | Open-source scope and milestones |
| [`docs/开发指南.md`](../开发指南.md) | Development guide (mirrored in English by `DEVELOPMENT.md`) |
| [`docs/进度.md`](../进度.md) | Execution log |
| [`docs/交接文档.md`](../交接文档.md) | Handover state and decision ledger |
| [`docs/踩坑记录.md`](../踩坑记录.md) | Pitfalls |

---

*Apache-2.0.*
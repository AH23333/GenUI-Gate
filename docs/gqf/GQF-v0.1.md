# Generated UI Quality Framework (GQF) v0.1

**Status**: Draft — open for comment
**Editor**: GenUI-Gate project
**License**: Apache-2.0 (this document); requirement IDs are stable across versions (a requirement may be tightened, split, or deprecated, never silently renumbered)
**Source material**: distilled from the GenUI-Gate internal v2 specification (severity×action model, arbitration ordering, failure matrix, idempotency definition) and its reference implementation, with the implementation-specific parts removed.

---

## 1. Introduction

### 1.1 Problem

Generative UI (GenUI) systems render interface trees produced by autonomous agents. The rendered output reaches end users without a human review step in the default path. This creates a class of risks that neither UI content standards (they assume a human author) nor agent evaluation benchmarks (they score a model, not a deployment) address:

- a malformed or hostile agent output can break the host application;
- an unsafe or manipulative interface can reach a consumer;
- when something goes wrong, no one can prove what was rendered, who approved it, or what it was rolled back from.

### 1.2 What GQF is

GQF is a conformance standard for **GenUI governance systems** — the layer between an agent and a renderer. It does not score UI content and it does not evaluate models. It defines what a system MUST guarantee about *how* agent-generated UI is validated, arbitrated, applied, and — when necessary — reverted, such that the guarantees are **deterministic and machine-verifiable**.

Two commitments distinguish GQF from guideline documents:

1. **Every requirement is testable.** Each requirement below carries a stated verification method (property test, golden test, chaos injection, or network capture). A system claiming GQF conformance must be able to run these tests and pass them — conformance is demonstrated by a passing test run, not by self-assertion.
2. **Every guarantee is deterministic.** Where a guarantee depends on evaluation (what verdict a spec receives), the evaluation MUST be reproducible: same input, same output, on any conforming platform, at any time.

### 1.3 Scope

In scope: requirements on the pipeline that ingests agent output, validates it, arbitrates and applies it, renders it, evidences it, and reverts it.

Out of scope: UI content quality (contrast, copywriting), model capability, host-application business logic, and runtime environments below the ECMAScript/DOM level.

---

## 2. Terminology

| Term | Definition |
|---|---|
| **spec** | A serialized interface description produced by an agent. Treated as untrusted input throughout. |
| **IR** (intermediate representation) | The normalized tree a conforming system derives from a spec. |
| **IR′** ("IR prime") | The IR after automatic fixes; the form actually rendered. |
| **verdict** | The terminal disposition of a spec: one of `pass`, `transform`, `requireApproval`, `block` (§4.2). |
| **policy** | Declarative, data-form rules (no executable code) consulted during validation. |
| **trace** | The ordered record of every rule evaluation and fix applied to reach a verdict. |
| **canonical hash** | A byte-stable hash of a normalized IR: equal trees hash equally, independent of key order or platform. |
| **governance system** | The software claiming GQF conformance. |
| **host** | The application embedding the governance system. |

---

## 3. Conformance

### 3.1 Levels

Conformance is claimed at one of three levels. Each level includes all requirements of the levels below it.

- **GQF-A (Safe)** — the minimum bar for letting agent output reach a renderer at all: deterministic verdicts, a block path that cannot be bypassed, fail-closed behavior, and input limits.
- **GQF-AA (Governed)** — the bar for production deployment to end users: fixed arbitration ordering, idempotent fixing, evidence-producing rollback, and performance budgets.
- **GQF-AAA (Accountable)** — the bar for regulated or high-stakes deployments: signed verdict attestations, a tamper-evident action ledger, and replayable history.

### 3.2 Claiming conformance

A conformance claim MUST name the level, the version of this document, and the exact revision (commit hash or release) of the system under test. The claim is substantiated by a test run executing the verification methods of every requirement at the claimed level and below, on the claimed platform matrix. Any requirement whose test cannot be executed counts as failed.

---

## 4. Requirements

Requirement identifiers are stable (`GQF-<category><number>`). The key words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as described in RFC 2119.

### 4.1 Determinism (category D)

**GQF-D1** (level A) — Evaluation of a given spec MUST be a pure function of `(spec, policy, catalog)`: the same inputs produce the same `(IR′, verdict, trace)` on any conforming platform.
*Verification*: cross-platform property test — the same fixtures evaluated in at least two JavaScript runtimes (Node + a browser engine) yield identical canonical hashes of IR′ and identical verdict digests.

**GQF-D2** (level A) — Evaluation MUST NOT read the wall clock, a random source, or any locale-dependent comparison. Where a rule is time-sensitive, the evaluation time MUST be injected as an explicit input.
*Verification*: static audit of the evaluation code path (banned-identifier scan) plus a double-evaluation test on identical inputs.

**GQF-D3** (level A) — IRs MUST have a canonical form: a canonicalization whose output is byte-identical for trees differing only in key order or equivalent number formatting, and a canonical hash defined over that form.
*Verification*: property test over generated trees — `canonicalize(canonicalize(x)) === canonicalize(x)` and key-order permutations hash equally.

**GQF-D4** (level AA) — Set iteration inside evaluation MUST follow a stable order (insertion order or ID order).
*Verification*: double-evaluation test; audit of iteration sites.

### 4.2 Verdict vocabulary (category V)

**GQF-V1** (level A) — Every spec receives exactly one terminal verdict from the closed set `pass` | `transform` | `requireApproval` | `block`. The set is closed: a conforming system MUST NOT introduce additional verdicts.
*Verification*: type-level closure (static) + golden tests asserting the verdict field over the reference corpus.

**GQF-V2** (level A) — Verdicts compose by severity with the following matrix (the most severe applicable action wins):

| severity \ action | pass | transform | requireApproval | block |
|---|---|---|---|---|
| info | ✓ | — | — | — |
| warn | ✓ | ✓ (auto-fix + marker) | optional | — |
| error | — | ✓ (auto-fix, revertible) | ✓ | ✓ + fallback |
| critical | — | — | — | ✓ + fallback + isolation |

Illegal combinations (e.g. critical+transform) MUST be rejected at policy compile time, never silently coerced.
*Verification*: policy compile golden tests (illegal combos rejected) + evaluation goldens over the corpus.

**GQF-V3** (level A) — `block` and `requireApproval` MUST remove the pending subtree from the interactive surface until resolved: not merely visually marked, but non-interactive (no pointer events, excluded from focus order, programmatic focus is rejected or bounced).
*Verification*: real-browser test — dispatched events inside the pending subtree never reach handlers; focus traversal skips the subtree; a positive control outside the subtree fires.

**GQF-V4** (level A) — There MUST be no code path that applies agent output to the interactive surface without a verdict having been reached (a bypass around evaluation is a conformance failure by construction).
*Verification*: architectural audit — the renderer consumes only a typed "post-verdict" IR′ handle that evaluation alone can produce; chaos tests confirm garbage injected at every pipeline boundary never renders.

### 4.3 Input containment (category C)

**GQF-C1** (level A) — The system MUST enforce hard limits on agent input before deep processing: tree depth, node count, per-property size, and frame size. Exceeding a limit MUST yield `block` (or quarantine of the frame), never an unhandled exception, hang, or stack overflow.
*Verification*: adversarial corpus (10k-deep chains, cyclic structures, oversized values) — no crash, no hang, deterministic rejection; budget termination is observable.

**GQF-C2** (level A) — Prototype-pollution-shaped keys (`__proto__`, `constructor`, `prototype`) arriving in specs MUST be treated as ordinary own-properties (JSON semantics), MUST NOT mutate the system's prototypes, and MUST survive hashing canonically.
*Verification*: adversarial fixtures with hostile keys; prototype integrity assertions before/after.

**GQF-C3** (level AA) — Fix chains MUST be bounded (e.g. at most N fix applications per frame); exceeding the bound MUST degrade to `block`, not oscillate.
*Verification*: property test with adversarial oscillating fix inputs.

### 4.4 Arbitration (category A)

**GQF-A1** (level AA) — When multiple authorities express intent for the same surface (user lock, user preference, platform policy, agent proposal), the system MUST resolve them by a fixed, documented precedence order, and the outcome MUST be recorded in the trace. The precedence order itself is implementation-defined but MUST NOT depend on evaluation order or timing.
*Verification*: property test over all orderings of authority assertions — the winner is a pure function of the assertion set; trace contains the reasoning.

**GQF-A2** (level AA) — A zone under user lock MUST hard-stop all agent proposals for that zone; the lock can only be lifted by the user-side action that owns it.
*Verification*: golden tests — proposals during lock are rejected and recorded; no path unbinds the lock implicitly.

**GQF-A3** (level AA) — At most one pending proposal per zone: a new proposal MUST either replace (and record the abort of) the previous one or be rejected per documented policy. Two coexisting pending proposals in one zone is a conformance failure.
*Verification*: property test over arbitrary proposal sequences — the single-writer invariant holds.

### 4.5 Idempotency and fix safety (category I)

**GQF-I1** (level AA) — Evaluation MUST be idempotent on its own output in the `(IR′, verdict-projection)` sense:

```
(ir1, v1) = evaluate(x)
(ir2, v2) = evaluate(ir1)
assert canonicalHash(ir2) == canonicalHash(ir1)     // IR fixed point
assert v2 == project(v1)
  where project: pass→pass, transform→pass, requireApproval→requireApproval, block→block
```

The trace is explicitly excluded from this equivalence (a second run's trace legitimately differs).
*Verification*: property test over the corpus and generated inputs.

**GQF-I2** (level AA) — Every auto-fix MUST satisfy the fixer completeness contract: after the fix is applied, the triggering rule no longer fires on the fixed tree. A fix that cannot guarantee completeness MUST NOT be registered on the transform path (it must degrade to requireApproval or block).
*Verification*: per-fixer property test on the corpus.

### 4.6 Failure behavior (category F)

**GQF-F1** (level A) — **Fail-closed**: any internal exception during evaluation MUST result in the frame being quarantined and a fallback rendered — never a blank screen, host crash, or silent pass-through of the unvalidated spec.
*Verification*: chaos injection at every pipeline boundary — zero uncaught host exceptions, fallback render rate 100%, quarantine events emitted.

**GQF-F2** (level A) — A policy that fails to compile MUST prevent session creation (fail-closed at development time), and a policy that attempts to *loosen* an existing restriction MUST be treated as a compile-time change requiring fresh review, not a silent runtime relaxation.
*Verification*: compile golden tests (malformed and loosening policies rejected).

**GQF-F3** (level A) — The failure matrix (the enumeration of "module × failure → behavior → observability") MUST be explicit, and every row MUST have a golden test exercising it.
*Verification*: existence check — each matrix row maps to a named test.

**GQF-F4** (level AA) — Snapshot restore MUST verify the snapshot's IR hash before restoring; a mismatch MUST discard the snapshot (a tampered or stale snapshot never renders).
*Verification*: tampering goldens — corrupted snapshots are dropped, observed, and never applied.

### 4.7 Evidence and rollback (category E)

**GQF-E1** (level AA) — Every applied proposal MUST be revertible to its pre-application state. Reversion MUST produce evidence: what was reverted, from which snapshot, and with what outcome.
*Verification*: golden tests over multi-step revert sequences.

**GQF-E2** (level AA) — In-flight side effects initiated by a proposal MUST be cancellable, and cancellation MUST be attempted before compensating state restoration (a proposal's pending work is stopped before its past work is undone).
*Verification*: golden tests asserting the abort-before-compensate ordering.

**GQF-E3** (level AAA) — The system MUST be able to emit a **signed verdict attestation**: a cryptographic signature over, at minimum, `(framework version, policy hash, IR hash, verdict)`. The trace is deliberately not signed — the verdict is the commitment, the trace is diagnostic material.
*Verification*: signature verification with an independent public key; tamper matrix (each signed field mutated → verification fails in-band, never throws).

**GQF-E4** (level AAA) — Agent-initiated state changes MUST be recorded in a **tamper-evident ledger**: an append-only sequence where each entry hash-chains to its predecessor, and full-chain verification is a pure function with a first-mismatch index. Restoration (rebuilding live state from a ledger) MUST reject a broken chain; forensic inspection MUST NOT throw on one — it reports the break instead (fail-closed ≠ fail-dead).
*Verification*: ledger goldens (tamper/sequencing/truncation located precisely), round-trip persistence, forensic-vs-restore divergence tests.

**GQF-E5** (level AAA) — History MUST be replayable: the committed sequence can be re-derived from evidence (snapshots + ledger), and a replayed state equals the recorded state byte-for-byte under canonical hashing.
*Verification*: replay property tests across restart boundaries.

### 4.8 Observability and privacy (category O)

**GQF-O1** (level AA) — Telemetry MUST NOT carry content-level data (spec/IR field values) in the default configuration. Verdict counts, rule IDs, and shapes are permitted; values are not.
*Verification*: schema assertion on default-config telemetry payloads (a value-bearing field fails the build) + e2e network capture with an egress allowlist.

**GQF-O2** (level AA) — Every degradation (quarantine, dropped snapshot, blocked frame) MUST be locally observable by the host, even when remote reporting is disabled.
*Verification*: golden tests assert events/counters for each degradation path.

**GQF-O3** (level AA) — Engagement metrics MUST be gaming-resistant: agent self-assessment (e.g. auto-applied changes) MUST NOT count as user engagement, and single metrics that cannot distinguish satisfaction from distrust MUST NOT be used as pass/fail gates without a composite counter-check.
*Verification*: metric goldens — scripted agent-only activity never produces a "healthy engagement" verdict.

---

## 5. Conformance summary

| Level | Requirements |
|---|---|
| **GQF-A** | D1–D3, V1–V4, C1–C2, F1–F3 |
| **GQF-AA** | A (all of GQF-A) + D4, C3, A1–A3, I1–I2, F4, E1–E2, O1–O3 |
| **GQF-AAA** | AA (all of GQF-A and GQF-AA) + E3–E5 |

### 5.1 Machine-readable index

`requirements.json` (adjacent to this document) lists every requirement with its id, level, category, and verification method, so conformance tooling can be built against the standard itself — the standard is data, in the same spirit it demands of policies.

---

## 6. Reference implementation

GenUI-Gate (https://github.com/AH23333/GenUI-Gate) is the reference implementation of this document. Its test suite (949 tests incl. cross-platform determinism, adversarial corpora, chaos injection, and property tests at the ×50–×200 scale) maps requirement-by-requirement onto the verification methods above. The mapping is illustrative, not normative: any system passing the verification methods conforms, whether or not it uses GenUI-Gate code.

---

## 7. Versioning

- v0.x: drafts; requirements may be added or reworded; ids are never renumbered.
- v1.0: first stable revision; removal or tightening of a requirement requires a new major version and a deprecation note.

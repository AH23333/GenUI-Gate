# <img src="site/assets/favicon.svg" width="30" alt="GenUI Gate logo" /> GenUI Gate

[![CI](https://github.com/AH23333/GenUI-Gate/actions/workflows/ci.yml/badge.svg)](https://github.com/AH23333/GenUI-Gate/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/genui-audit)](https://www.npmjs.com/package/genui-audit)

**A deterministic quality and accessibility gate for agent-generated UI.** Protocol-agnostic, A2UI first. Apache-2.0, no telemetry, no accounts.

Agents increasingly emit UI declarations (A2UI and friends) that hosts render directly. Nothing in that pipeline answers: *is this structure sound? how big is it? can it hurt the host? is it accessible?* GenUI Gate answers those questions deterministically — think ESLint + Lighthouse for agent UI, plus a runtime gate: proposals are previewed inert, confirmed, and can be rolled back.

> Status: M2 (ecosystem integration in progress). English docs: [docs/en/](docs/en/README.md) — [architecture and design](docs/en/ARCHITECTURE.md), [development guide](docs/en/DEVELOPMENT.md), [accessibility field survey](docs/en/A11Y-FIELD-SURVEY.md).
>
> npm currently publishes `genui-audit` 0.1.0. The advanced CLI options in this repository belong to source version 0.2.0 and are not in the published package yet.

![GenUI Gate](site/assets/hero.png)

## The CLI in 30 seconds

Want to put the audit before your renderer? Follow the [5-minute A2UI quickstart](site/quickstart.html).
The corpus-backed accessibility measurements and their limits are in the [GenUI accessibility field survey](docs/en/A11Y-FIELD-SURVEY.md).

```bash
npm i -g genui-audit
```

```console
$ genui-audit official-samples/live-invitation-builder.json

GenUI Gate audit report
=======================

Input: 5705 bytes (sha256 7b662fb0de1d80a576d894b74d4b8aedfbb02d7a76db77f07833070cbfcbcc6a)

Surfaces: 1 (1 live), components: 20, nodes: 20
Adapter issues: 0

Surface "gallery-invitation-builder" (https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json)
  Components: 20, nodes: 20, max depth: 7
  IR hash: 2efbebdc3dd0976206b3ba1b431c5bf1c95a932c44b57ec1f99e2a87e1fb4c85
  Verdict: pass
  A11y baseline: 20 nodes, 0 with accessibility metadata, 0 with label, 0 with description, 0 live region, 0 hidden
  Rule violations: none

Overall: PASS
```

And when a spec goes wrong — a 33-deep card stack, exactly the DoS shape limits exist for:

```console
$ genui-audit too-deep.json

GenUI Gate audit report
=======================

Input: 1564 bytes (sha256 618f537998cb0a3d189bf4d1d7d07b0dc936aa61e6a5ceeb48ce759fec507451)

Surfaces: 1 (1 live), components: 33, nodes: 33
Adapter issues: 0

Surface "too-deep" [blocked]
  Components: 33, nodes: 33, max depth: 33
  IR hash: b77e502b1e76c3666343365493f09576b6b98750ad66ec259f31652134fca71b
  Verdict: block
  A11y baseline: 33 nodes, 0 with accessibility metadata, 0 with label, 0 with description, 0 live region, 0 hidden
  Rule: limits.tree-depth (critical/block) x1
    <root>/slots.child[0]/.../slots.child[0]: depth 33 exceeds limit 32

Overall: BLOCK (1 surface(s) blocked)

$ echo $?
2
```

Exit codes: `0` audit passed · `1` usage / file read error · `2` audit blocked (parse error, no surfaces, or a blocked surface).

Optional policy packs (annotation-dependent rules shadow — hits are recorded, never block; the a11y pack additionally enforces four structural contradictions that do block):

```bash
genui-audit --policy security spec.json   # prompt injection (text/action payloads) + cloaked hidden text
genui-audit --policy a11y spec.json       # headings, landmarks, document lang, focus, image-alt, media alt, names, labels (shadow) + focus hijack, broken slider/choice/tabs controls (enforce)
genui-audit --policy dark-pattern spec.json # fake urgency, fake scarcity, confirmshaming (DSA/FTC-named dark patterns)
genui-audit --policy my-policy.json spec.json   # custom policy document (JSON)
```

Single-file HTML report — self-contained (inline styles, zero scripts, zero external resources), deterministic bytes, attach it to an issue or host it anywhere:

```bash
genui-audit --html report.html spec.json   # composes with --json and --policy
```

CI annotations — blocked surfaces and blocking hits become `::error` / shadow hits `::warning` annotations, inline in PR diffs; a passing audit emits zero annotations:

```bash
genui-audit --github --policy security spec.json   # exit codes unchanged (2 fails the job)
```

Signed proofs — `--attest` signs each live surface's verdict (ed25519 over gate version + policy hash + IR hash + verdict); consumers verify offline with `genui-audit verify` and, given the spec, re-run the audit and check the verdicts reproduce ("Verified by GenUI-Gate"):

```bash
genui-audit keygen
genui-audit --attest genui-signing.pem --attest-out proof.json --policy a11y spec.json
genui-audit verify proof.json --key genui-verifying.pem --spec spec.json --policy a11y
```

Forensic ledgers — the runtime session (`@genui/session`, `forensic: true`) hash-chains every state transition (staged / committed / reverted / denied / locked…); `genui-audit ledger` inspects the exported chain offline, and one ed25519 anchor over the tip proves both *this exact history* and *signed by this key* — incident review stops depending on the agent's self-report:

```bash
genui-audit ledger session-ledger.json --sign genui-signing.pem --anchor-out anchor.json
genui-audit ledger session-ledger.json --key genui-verifying.pem --anchor anchor.json
```

## The MCP server

Any MCP client (Claude Code, Claude Desktop, Cursor, your own agents) can call the same audit as a tool and act on the structured report — generate UI, audit it, self-fix, re-audit:

```json
{
  "mcpServers": {
    "genui-audit": {
      "command": "node",
      "args": ["<path-to-this-repo>/packages/mcp/bin/genui-audit-mcp.mjs"]
    }
  }
}
```

(`npx -y genui-audit-mcp` once the package is published to npm.)

Two tools, same in-band philosophy — bad input is a *result* the agent can read and act on, never a protocol error:

- `audit_a2ui_spec(spec, policy?)` → the full JSON audit report (`policy`: optional `"a11y"` / `"security"` / `"dark-pattern"` pack, same shadow-first semantics as the CLI flag (the a11y pack's four structural checks enforce)). A blocked verdict is a *result*, not a tool error — the agent reads `ruleHits` (rule id, node path, message), fixes the spec, and calls again.
- `tx_ledger_inspect(entries, expectedTipHash?)` → forensic inspection of a `@genui/tx` action ledger: chain verification, per-kind counts, and the tip hash. `status` is `"ok"` / `"shape-error"` / `"chain-broken"` (and in-band `"parse-error"` for non-JSON text); with `expectedTipHash` set to an earlier witnessed tip, an ok chain carries `tipMatches` — `false` means the ledger was rewritten, truncated, or extended after the witness.

Zero runtime dependencies: a hand-written JSON-RPC 2.0 + MCP subset over stdio. See [packages/mcp](packages/mcp).

## The playground

Want to see it without installing anything? The repository ships a static in-browser playground — paste an A2UI spec, pick a policy pack, and get the exact same audit report the CLI prints, entirely client-side:

```bash
pnpm playground   # http://localhost:4175
```

Four built-in examples (a passing spec, a depth-limit block, a dark-pattern shadow hit, a prompt-injection shadow hit) load with one click; the audit runs in your browser with zero network after page load — no fetch, no XHR, no telemetry. The same input always produces the same report, on any machine. One click exports it as a single self-contained HTML file — byte-identical to `genui-audit --html`. The page is also CI-built and auto-deployed via GitHub Pages from `packages/playground` (https://ah23333.github.io/GenUI-Gate/playground/), behind a project landing page (`site/`, https://ah23333.github.io/GenUI-Gate/).

![GenUI Gate playground: a fake-urgency dark pattern hit recorded in shadow mode, verdict stays PASS](site/assets/playground-dark-pattern.png)

## CDN single-file bundle

The same pipeline ships as one minified IIFE — drop it on any page with a single `<script>` tag, no install, no build step, zero runtime dependencies:

```html
<script src="https://ah23333.github.io/GenUI-Gate/cdn/genui-gate.iife.js"></script>
<script>
  const report = GenUIGate.auditWithPreset(specText, 'a11y'); // 'none' | 'a11y' | 'security' | 'dark-pattern'
  console.log(GenUIGate.renderText(report));                  // the exact CLI report
  if (GenUIGate.auditExitCode(report) !== 0) { /* blocked or rejected */ }
</script>
```

- The global `GenUIGate` exposes the audit path (`audit`, `auditWithPreset`, `auditExitCode`, renderers `renderText`/`renderJson`/`renderHtml`), the primitives (`gate`, `adaptA2UI`, `canonicalHash`/`specHash`/`sha256Hex`), and the policy layer (`compilePolicy`, `evaluatePolicy`, the three baseline packs) — curate your own subset in-page.
- Determinism survives the bundle: same input, same report, any browser, any machine. The build is byte-reproducible (two builds of the same tree are identical, test-locked).
- Served from this repo's GitHub Pages (the URL above); build locally with `pnpm --filter @genui/cdn build` → `packages/cdn/dist/genui-gate.iife.js`. The shipped artifact is what CI tests — including a real-Chromium e2e that loads it via `<script>` and audits in-page.

## What it checks

| Layer | Checks |
|---|---|
| **Parse + adapt** | A2UI v0.9.x and v1.0 wire formats (JSONL, arrays, example wrappers); 17 adapter issue codes: missing/duplicate component ids, dangling child refs, reference cycles, invalid envelopes, bad JSON pointers... |
| **Limits (DoS hard caps)** | tree depth 32 · 2000 nodes · 64 children per node · 16 KB per prop — fail-closed, every violation carries an explainable trace (`ruleId` + node path + reason) |
| **Schema + whitelist** | catalog manifest validation (props schema subset), unknown components blocked — with `GateOptions.catalog` |
| **Budget** | max text length / list length per prop (recursive discovery, code-point counted) — always on, host-tunable |
| **Policy** | pluggable rule evaluator (`GateOptions.policy`); ships a baseline a11y pack — 11 shadow rules (heading order, landmarks, single main, document lang, focus, autofocus, image-alt, media description, empty text, interactive-name, field-label) + 4 enforce rules that block (focus hijack, contradictory slider range, empty choice/tabs controls) — a baseline security pack (prompt-injection text / action payloads, cloaked hidden text), and a baseline dark-pattern pack (fake urgency, fake scarcity, confirmshaming — DSA/FTC-named manipulation copy). Shadow rules measure first, never silently block; enforce rules are structural contradictions that always block |
| **Deterministic identity** | canonical JSON + sha256: same input, same IR hash, every platform — locked by cross-platform pipeline goldens in CI |
| **A11y baseline** | factual accessibility-metadata coverage per surface (label / description / live region / hidden) |

The whole official A2UI fixture corpus (53 examples, v0.9.1 + v1.0) is embedded as a golden test set — every one parses, adapts, and audits deterministically.

## The runtime gate (M1)

The CLI audits a spec offline; the runtime gate does the same job inside a host that renders agent UI live:

- **`@genui/session`** — a protocol-agnostic session layer: bounded frame queue with backpressure (overflow drops oldest + resync flag, oversized/invalid frames isolated at the door), a proposal state machine (`stage → confirm → revert`, single-writer, poisoned-snapshot detection), arbitration (user-lock outranks everything), path-keyed tree diff, and local metrics (interaction classes, rollback accounting, false-green risk) with zero network egress.
- **`@genui/timetravel`** — the time-travel debugger core: a tamper-evident commit timeline over session snapshots (per-entry hash re-verification), arbitrary two-point tree diffs, and step-by-step forward/backward replay. Pure functions, JSON-serializable output — ready for MCP tools and devtools panels.
- **`@genui/gate-react`** — pending-inert rendering: proposals render inside an `inert` boundary ("review before it goes live"), `GateSurface` composes applied / staged / denied states, confirmation happens outside the inert zone. Controller is React-free and testable headlessly.
- **`@genui/demo-app`** — a closed-loop demo: propose → gate → inert preview → confirm → revert, with a local devtools panel (`pnpm demo` → http://localhost:4173). Zero telemetry, verified.

![GenUI Gate closed-loop demo: a proposal previewed inside an inert boundary before it goes live](site/assets/demo-pending-inert.png)

Runtime packages currently run from the repo; they ship to npm once the API stabilizes.

## Determinism is the product

- Core packages (`ir`, `gate`, `policy`, `session`) are **zero-dependency, pure, synchronous** — no `Date.now()`, no `Math.random()`, no locale-sensitive comparison.
- Canonical JSON is a strict JCS (RFC 8785) subset; sha256 is a pure-TS implementation cross-checked against NIST vectors and `node:crypto`.
- All tree traversal uses explicit stacks — a 10k-deep tree cannot overflow the call stack.
- The full pipeline (parse → adapt → hash → gate) over the whole official corpus is digest-pinned; CI re-verifies identical hashes on ubuntu/windows.
- Bench (A6 budget, 500 nodes / depth 12): `gate()` p99 **0.81 ms** on the reference host (Windows / Node 24) against a **5 ms** budget, no memoization needed; p99 is host-dependent (CI runs with a calibrated `--max-p99-ms 50` tolerance).
- Failure behavior is goldens-tested: a five-package failure matrix (gate / session / policy / proposer / demo) pins exact outcomes for every failure row — fail-closed, never fail-dead.

## The GQF standard

The guarantees above are written down as an open conformance standard: the **Generated UI Quality Framework (GQF)**, see [`docs/gqf/GQF-v0.1.md`](docs/gqf/GQF-v0.1.md).

- Three conformance levels — **GQF-A (Safe) / GQF-AA (Governed) / GQF-AAA (Accountable)** — in the spirit of WCAG A/AA/AAA, but for GenUI *governance systems* (the layer between an agent and a renderer), not for UI content.
- 28 requirements across determinism, verdict vocabulary, input containment, arbitration, idempotency, failure behavior, evidence & rollback, observability & privacy — each with a stated **machine-verifiable** test method (property test / golden / chaos injection / network capture). Conformance is a passing test run, not a self-assertion.
- A machine-readable index ([`docs/gqf/requirements.json`](docs/gqf/requirements.json)) lists every requirement id, level, and verification method — the standard is data, in the same spirit it demands of policies.
- GenUI-Gate is the reference implementation; its test suite maps requirement-by-requirement onto the verification methods.

## The GANP protocol

The agent↔gate conversation is written down as a transport-agnostic protocol: the **Gate–Agent Negotiation Protocol (GANP)**, see [`docs/ganp/GANP-v0.1.md`](docs/ganp/GANP-v0.1.md). LSP for agents and gates — define the negotiation once, so any agent can talk to any gate.

- Five messages: `hello` (capability/limit exchange, fail-closed version negotiation), `catalog` (generation bounded by data), `audit` (structured verdict + the repair loop), `verify` (in-band proof verification), `ledger` (hash-chain forensics with witnessed-tip comparison).
- Three conformance levels — **GANP-A (Audit loop) / GANP-B (Negotiated generation) / GANP-C (Accountable loop)**; 14 stable requirements, each with a stated verification method.
- The entire v0.1 surface is published as data ([`docs/ganp/messages.json`](docs/ganp/messages.json)) — messages, closed cause-code sets, requirement index — and validated by the test suite on every run (the schema-drift test of GANP-V2).
- The MCP server is the reference binding and implements all five messages: `audit_a2ui_spec` (`audit`), `tx_ledger_inspect` (`ledger`), and the GANP tools `genui_hello` / `genui_catalog` / `genui_verify` — this gate honestly declares `catalog: false` and refuses `genui_catalog` per GANP-F2.

## GenUI-Bench

A deterministic repair-track benchmark for generated-UI fixing agents: [`packages/bench`](packages/bench) (`pnpm genui-bench`).

- **21-task corpus** across four categories — a11y (14), security (2), dark-pattern (2), structural (3). Each task ships a prompt, a seed spec, exact expected rule ids, and a known-good reference repair.
- **Deterministic scoring, no LLM judge**: a submission is re-audited against a merged 21-rule policy and scored by *rule-set delta* — `fixed` (expected violations gone) vs `remaining` (still there) vs `introduced` (regressions). Pass = no remaining, no introduced, verdict pass. Shell/wholesale-delete "repairs" get no free pass (zero surfaces or blocked surfaces score as block).
- **Multi-round repair evaluation**: agents iterate under gate-report feedback. Round files `<taskId>.r1.json`, `<taskId>.r2.json`, … (round 1 may be a plain `<taskId>.json`); the final round is the task's score, and the report additionally aggregates first-round passes and median rounds-to-pass.
- **Modes**: `--list` (corpus table), `--self-test` (corpus integrity — seed labels re-verified live, drift exits 1), `--dir <dir> [--json]` (score `<taskId>.json|.jsonl|.txt` submissions; missing tasks are counted separately, excluded from the score denominator).
- Same "determinism is the product" philosophy applied to the evaluation layer: identical submissions always produce identical scores.

## Open corpus

An open corpus of real agent-generated UI specs (A2UI protocol) — research asset and repair-benchmark fuel: [`packages/corpus`](packages/corpus) (`pnpm corpus`).

- **53 official A2UI specimens** (43 basic-v1 examples, 8 eval payloads, 2 spec test cases) referenced in place from `packages/adapter-a2ui/test/fixtures/official/` — upstream Apache-2.0, verbatim, never modified.
- **Per-specimen report pages**: every specimen is audited by the structural gate (parse + adapt + gate, no policy pack — the corpus documents, it does not gate) and published as a self-contained HTML page; an index page plus `manifest.json` make the whole corpus browsable at `/corpus/` on GitHub Pages.
- **Provenance discipline**: community specimens live in `packages/corpus/corpus/` and each requires a strict `<file>.meta.json` sidecar (`name` + `license` required, unknown keys rejected — no silent provenance loss); the committed `manifest.json` is drift-locked byte-for-byte by the test suite (`pnpm corpus validate`).
- **Contribution flow**: `pnpm corpus capture <file> --name <n> --license <l>` files raw agent output verbatim as a community specimen — provenance sidecar written for you, id collisions and overwrites refused, structural verdict printed (failures are corpus data too; capture them anyway). Afterwards `pnpm corpus build` and commit specimen + sidecar + refreshed `manifest.json` together.

## Repository layout

```
packages/
  ir/               IR model, canonical JSON, sync sha256
  gate/             limits → schema/whitelist → budget → policy → fix pipeline
  policy/           policy compilation + baseline a11y / security / dark-pattern packs (shadow-first; a11y has 4 enforce)
  session/          backpressure queue + proposal state machine + local metrics
  timetravel/       time-travel debugger core (timeline, snapshot diffs, step replay)
   tx/               @genui/tx agent action transactions (hash-chained ledger + TxSession, batch all-or-nothing, restore-and-resume, in-flight cancellation, session rebuild from a ledger)
  adapter-a2ui/     A2UI message streams -> IR (official corpus as goldens)
  gate-react/       pending-inert rendering layer (React)
  proposer-example/ example rule proposer + closed-loop measurement rig
  demo-app/         closed-loop demo app (propose -> gate -> preview -> confirm -> revert)
  audit/            genui-audit CLI (headless report, text + --json + single-file --html + CI annotations --github + signed proofs --attest/verify + forensic ledger inspect/anchor/verify; published as `genui-audit`)
  mcp/              genui-audit-mcp MCP server (audit_a2ui_spec + tx_ledger_inspect tools; zero-dep JSON-RPC over stdio)
   fuzz/             @genui/fuzz continuous fuzzing harness (9 targets, deterministic seeding, findings as artifacts)
    catalog/          @genui/catalog JSON Schema catalog generator (TS Props types -> gate-compatible Catalog via ts-morph)
     attest/           @genui/attest ed25519-signed gate verdict attestations (portable, offline-verifiable)
    bench/             @genui/bench GenUI-Bench repair-track benchmark (21-task corpus, multi-round repair evaluation; pnpm genui-bench)
    corpus/            @genui/corpus open corpus (53 official specimens; community capture flow ready; manifest-locked; report site at /corpus/ on Pages; pnpm corpus)
   e2e/               @genui/e2e Playwright/Chromium specs: pending-inert + full closed loop (pnpm e2e)
   playground/       @genui/playground static in-browser audit page (zero network, esbuild bundle; pnpm playground)
   cdn/              @genui/cdn single-file IIFE bundle of the audit pipeline (global GenUIGate; served at /cdn/ on Pages)
scripts/            bench-gate / bench-session (A6 budget benches), a11y-survey (corpus-backed report)
site/               landing page + promo assets (GitHub Pages; assets regenerable via packages/e2e/scripts/shoot-assets.mjs)
docs/               product design, execution log, pitfalls (Chinese); docs/en/ = English architecture + development docs; docs/gqf/ = GQF standard, docs/ganp/ = GANP protocol
```

## Development

Requires Node >= 22.13 and pnpm 11 (the published CLI declares the same Node >= 22.13 engine requirement).

```bash
pnpm install     # install
pnpm test        # 2000+ tests, incl. property tests + official-corpus goldens
pnpm e2e         # real-browser (Playwright/Chromium) pending-inert + closed-loop + axe WCAG 2.1 A/AA smoke — separate runner, also a CI job
pnpm fuzz        # continuous fuzzing: 9 targets, deterministic seeds, exit 0 clean / 2 findings
pnpm catalog     # derive a catalog from TS Props types, or validate one: pnpm catalog -- --lint <manifest.json>
pnpm genui-bench # GenUI-Bench repair-track benchmark (--list / --self-test / --dir <dir>)
pnpm corpus     # open corpus CLI (list / validate / build: 53 official + community specimens, manifest + report pages)
pnpm typecheck   # tsc --noEmit (six segments)
pnpm coverage    # coverage thresholds 90/90/85/90
pnpm bench       # gate p99 vs 5ms budget (exit 0/2; host-dependent); override tolerance: `-- --max-p99-ms <n>`
pnpm bench:session # session ingest p99 vs 10ms budget (exit 0/2); also accepts `-- --max-p99-ms <n>`
pnpm survey      # reproducible a11y field survey over the pinned official A2UI fixtures
pnpm demo        # closed-loop demo app at http://localhost:4173
pnpm playground  # in-browser audit playground at http://localhost:4175 (paste an A2UI spec, get the report — zero network)
```

## Roadmap

- **M0 (done)** — headless reporter: `genui-audit` CLI, deterministic pipeline, official-corpus goldens, bench.
- **M1 (done)** — embeddable runtime gate: schema/whitelist/budget/fix stages, policy engine (baseline a11y / security / dark-pattern packs, shadow-first (a11y has 4 enforce rules)), session (backpressure + proposals + rollback), `gate-react` pending-inert (verified in a real browser via Playwright), local metrics + devtools panel, closed-loop demo app, five-package failure-matrix goldens, continuous fuzz harness (deterministic 9-target fuzzing wired into CI).
- **M2 (in progress)** — catalog CLI manifest validation, A2UI quickstart, static playground, a reproducible accessibility field survey, and real-browser axe smoke checks for the shipped playground and committed demo UI are in the repository. The survey covers only 53 pinned official A2UI specimens, and automated axe checks do not replace human review; an A2UI integration PR and external community feedback remain open.

Architecture and development (English): [docs/en/ARCHITECTURE.md](docs/en/ARCHITECTURE.md) · [docs/en/DEVELOPMENT.md](docs/en/DEVELOPMENT.md). Scope and milestones: [docs/产品设计v3-开源版.md](docs/产品设计v3-开源版.md) · full technical spec: [docs/产品设计v2-修订.md](docs/产品设计v2-修订.md).

## License

Apache-2.0. Embedded A2UI fixtures are upstream materials under their own Apache-2.0 license (see [packages/adapter-a2ui/test/fixtures/official/ATTRIBUTION.md](packages/adapter-a2ui/test/fixtures/official/ATTRIBUTION.md)).

# Development Guide

Repository-level technical conventions: toolchain, layout, the testing strategy, and the rules a change has to satisfy. This is the English companion of the internal Chinese guide ([`docs/开发指南.md`](../开发指南.md)); where they differ on tooling details, this page follows what the repository actually runs.

For the *why* behind the architecture, see [`ARCHITECTURE.md`](ARCHITECTURE.md). The normative engineering specification is [`docs/产品设计v2-修订.md`](../产品设计v2-修订.md).

---

## 1. Toolchain

| Item | Choice | Notes |
|---|---|---|
| Language | TypeScript (`strict: true`) | ESM-only |
| Runtime | Node ≥ 22.13 for development, CI, and the published CLI (`engines` in package.json) | Core packages use no Node/DOM APIs |
| Package manager | pnpm 11 workspace | `pnpm install --frozen-lockfile` in CI |
| Tests | vitest + fast-check (property tests), v8 coverage | `pnpm test`, `pnpm coverage` |
| Browser e2e | Playwright / Chromium | `pnpm e2e` — separate runner, also a CI job |
| CI | GitHub Actions | `ci.yml`, `pages.yml`, `fuzz-cron.yml` |

## 2. Quick start

```bash
pnpm install
pnpm test        # vitest run
pnpm typecheck   # tsc --noEmit, six segments
```

Both gates must be green before any commit; CI repeats them and adds coverage on ubuntu and windows.

## 3. Commands

| Command | What it does |
|---|---|
| `pnpm test` | Full vitest run: unit, property, golden, corpus, failure-matrix tests |
| `pnpm test:watch` | vitest watch mode |
| `pnpm typecheck` | `tsc --noEmit` over six tsconfig segments (root plus gate-react, demo-app, e2e, playground, cdn) |
| `pnpm coverage` | vitest with v8 coverage; thresholds 90 / 90 / 85 / 90 (statements / branches / functions / lines) |
| `pnpm e2e` | Playwright/Chromium: pending-inert, closed-loop, and axe WCAG 2.1 A/AA smoke specs (builds the playground + cdn bundles first, so a fresh checkout works) |
| `pnpm fuzz` | Continuous fuzzing: 9 targets, deterministic seeds; exit 0 clean, 2 findings |
| `pnpm bench` | `gate()` p99 against the 5 ms budget (exit 0 / 2); CI can override with `pnpm bench -- --max-p99-ms <n>` |
| `pnpm bench:session` | Session frame-ingest p99 against the 10 ms budget (also accepts `--max-p99-ms <n>`) |
| `pnpm demo` | Closed-loop demo app at http://localhost:4173 |
| `pnpm playground` | Static in-browser playground at http://localhost:4175 |
| `pnpm --filter @genui/playground build` | Build the playground bundle |
| `pnpm --filter @genui/cdn build` | Build the single-file CDN bundle (`packages/cdn/dist/genui-gate.iife.js`) |
| `pnpm --filter @genui/corpus build` | Rebuild corpus manifest + report pages |
| `pnpm catalog` | Derive a gate catalog (`propsSchema` subset) from TypeScript `Props` types |
| `pnpm genui-bench` | GenUI-Bench CLI: `--list` / `--self-test` / `--dir <dir>` |
| `pnpm corpus` | Open corpus CLI: `list` / `validate` / `build` / `capture` |
| `pnpm exec tsx scripts/a11y-survey.ts` | Reproduce the static accessibility survey over pinned official A2UI fixtures |

## 4. Repository layout

```
packages/
  ir/               @genui/ir — IR model, canonical JSON, pure-TS sha256
  gate/             @genui/gate — limits → schema/whitelist → policy → budget → fix
  policy/           @genui/policy — data-only policy compiler + baseline packs
  session/          @genui/session — frame queue, proposals, arbitration, rollback, metrics
  tx/               @genui/tx — hash-chained action ledger + TxSession
  timetravel/       @genui/timetravel — timeline, snapshot diffs, step replay
  attest/           @genui/attest — ed25519 verdict attestations + ledger anchors
  adapter-a2ui/     @genui/adapter-a2ui — A2UI streams → IR (official corpus as goldens)
  gate-react/       @genui/gate-react — pending-inert React layer
  proposer-example/ @genui/proposer-example — rule-based proposer + measurement rig
  demo-app/         @genui/demo-app — closed-loop demo app
  catalog/          @genui/catalog — TS Props → gate catalog generator
  bench/            @genui/bench — GenUI-Bench (corpus, scorer, CLI)
  corpus/           @genui/corpus — open corpus CLI, corpus store, report site source
  fuzz/             @genui/fuzz — continuous fuzzing harness (9 targets)
  audit/            genui-audit — the headless audit CLI (npm: genui-audit)
  mcp/              genui-audit-mcp — MCP server over stdio
  playground/       @genui/playground — static in-browser audit page
  cdn/              @genui/cdn — single-file IIFE bundle (global GenUIGate)
  e2e/              @genui/e2e — Playwright/Chromium specs
scripts/            bench-gate.ts / bench-session.ts (budget benches), a11y-survey.ts (field survey)
site/               landing page + promo assets (GitHub Pages)
docs/               design, standards (gqf/, ganp/), English docs (en/), internal logs (Chinese)
.github/workflows/  ci.yml, pages.yml, fuzz-cron.yml
```

Every package keeps sources in `src/` and tests in `test/` (beside `src/`), named `*.test.ts`.

## 5. Dependency and determinism rules

- Core packages (`ir`, `gate`, `policy`, `session`) are **pure, synchronous, zero-third-party-dependency**: no DOM APIs, no Node APIs in evaluation code. Test files may import `node:crypto` / `node:fs`; source may not.
- `gate` imports only `@genui/ir`; `policy` builds on `ir` + `gate`; `session` builds on `ir` + `gate` plus `tx`; adapters depend only on `ir`; `gate-react` uses only the session API.
- `axe-core`, Playwright and other test tools are **devDependencies** only — never in the runtime dependency graph.
- Banned in core: `Date.now()`, `Math.random()`, locale-sensitive comparison. Time-sensitive inputs are injected explicitly (e.g. evaluation time via context).
- Tree traversal uses explicit stacks, never recursion over untrusted depth; collection iteration uses a stable order (insertion or id order).
- Every package's public surface is exported from its `src/index.ts`.

## 6. Testing strategy

| Layer | Tool / method | Requirement |
|---|---|---|
| Unit | vitest | Every public function: happy path, boundary, rejection path |
| **Property** | fast-check | Pure functions must have determinism (same input, same output), idempotency / fixed point, round-trip properties; ≥ 100 random cases per property in CI; failing seeds are reproducible |
| **Golden vectors** | fixed fixtures | NIST vectors for sha256; hand-written canonical JSON goldens (nesting, ordering, escapes, `-0`); all 53 official A2UI fixtures pinned end-to-end |
| **Cross-validation** | reference implementation | Pure-TS sha256 vs `node:crypto` on ≥ 1 000 random inputs (test files only) |
| **Determinism** | double-run assertion | hash / canonicalize run twice must be byte-identical |
| Failure goldens | fixed fixtures | Five-package failure matrix (gate / session / policy / proposer / demo) pins exact outcomes for every failure row |
| Fuzz | `@genui/fuzz` | 9 hostile-input targets, deterministic seeds, findings as artifacts |
| E2E | Playwright / Chromium | pending-inert core promise + full closed loop in a real browser |
| Bench | `scripts/bench-*.ts` | gate p99 ≤ 5 ms @ 500 nodes / depth 12; session ingest p99 ≤ 10 ms |

### Coverage

- Thresholds: statements ≥ 90%, branches ≥ 90%, functions ≥ 85%, lines ≥ 90%.
- Coverage below threshold counts as an unfinished task; "add tests later" is not an accepted state.

### Test code rules

- Tests live in `test/`, named `*.test.ts`.
- Node APIs are allowed in tests (`node:crypto`, `node:fs`) — never in core `src/`.
- Every property test failure includes its fast-check seed; paste it into the issue.

## 7. Code conventions

- TypeScript `strict`; explicit types on public APIs; no `any` in source (tests may relax).
- Errors: core pure functions do **not** throw at the caller for invalid input — validation returns structured issues (the gate / IR convention). Internal invariant violations throw typed `Error` subclasses with error codes; they are expected to be unreachable and tests assert that.
- Naming: files kebab-case; types PascalCase; functions camelCase; rule ids kebab-case strings.

## 8. Commit conventions

- Format: `feat|fix|docs|test|chore|refactor(scope): description` (English or Chinese; clarity first).
- **One commit = one independently revertible semantic unit.** Implementation and its tests ship in the same commit; documentation ships with the code it describes whenever possible.
- Before every commit: `pnpm test` and `pnpm typecheck` green.
- After every commit: CI green.

## 9. Branching and contributions

- 0.x is trunk-based on `master` with small direct commits.
- External contributions are welcome as pull requests; fill in the PR template (what and why + verification). Corpus PRs additionally complete the specimen contribution checklist: verbatim output, complete provenance, right to share under the stated license, and a refreshed `manifest.json` produced by `pnpm corpus build`.
- For changes to the IR shape, rule schema, or public API, open an issue first so the design can be agreed before code is written.
- License: Apache-2.0. Contributions are accepted under the same license.

## 10. Document map

| Document | Content |
|---|---|
| [`README.md`](../../README.md) | Project overview and usage |
| [`docs/en/ARCHITECTURE.md`](ARCHITECTURE.md) | Architecture and design as built |
| [`docs/en/DEVELOPMENT.md`](DEVELOPMENT.md) | This guide |
| [`docs/en/A11Y-FIELD-SURVEY.md`](A11Y-FIELD-SURVEY.md) | Reproducible static accessibility survey and limitations |
| [`docs/gqf/GQF-v0.1.md`](../gqf/GQF-v0.1.md) | GQF standard |
| [`docs/ganp/GANP-v0.1.md`](../ganp/GANP-v0.1.md) | GANP protocol |
| [`docs/产品设计v2-修订.md`](../产品设计v2-修订.md) | Engineering specification (Chinese, normative) |
| [`docs/产品设计v3-开源版.md`](../产品设计v3-开源版.md) | Open-source scope and milestones (Chinese) |
| [`docs/开发指南.md`](../开发指南.md) | Internal development guide (Chinese) |
| [`docs/进度.md`](../进度.md) | Execution log (Chinese) |
| [`docs/交接文档.md`](../交接文档.md) | Handover state and decision ledger (Chinese) |
| [`docs/踩坑记录.md`](../踩坑记录.md) | Pitfalls (Chinese) |

---

*Apache-2.0.*

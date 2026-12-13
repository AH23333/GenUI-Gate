# @genui/fuzz

Continuous fuzzing harness for every hostile input surface of GenUI-Gate (private, not published). jsfuzz was evaluated and rejected (npm 1.0.15 is an esprima/nyc-era CJS toolchain with no ESM/TS support); this is an in-process deterministic harness with zero new external dependencies.

## Usage

```bash
pnpm fuzz [--target <name>] [--iterations N] [--seconds S] [--seed <hex>] [--no-artifacts] [--list]
```

Defaults: all 9 targets, 2000 iterations / 30s budget per target (whichever hits first), random seed, artifacts under `packages/fuzz/artifacts/`. Exit 0 = no findings, 2 = findings (artifacts persisted), 1 = usage error.

## How it works

- **Deterministic per-iteration inputs**: every iteration's input is a pure function of `(seed, target, index)` (xmur3 + mulberry32). Any finding is exactly reproducible from the printed seed + target + index — no sequential state, no replay ambiguity.
- **Targets** (9): `ir-canonical`, `gate`, `adapter-raw`, `adapter-session`, `audit-raw`, `mcp-line`, `policy-compile`, `tx-ledger`, `session-queue`. Each asserts its surface's contract invariants (`InvariantViolation` on breach) and declares its legit fail-loud error constructors (`allowedErrors`, e.g. `TxLedger.fromEntries` RangeError). Anything else escaping — TypeError, string throws, invariant breach — is a finding.
- **Input generation**: value mode = depth-bounded structured JSON with hostile atoms (`__proto__` as an own property via `Object.defineProperty` — JSON.parse semantics, not prototype-polluting assignment; control characters, lone surrogates, 2^53, -0, emoji, long strings); text mode = 60% mutation of the 53 official fixtures + 40% synthetic text (six byte-level mutation kinds, exact UTF-16 code-unit lengths).
- **Cross-path invariants** (fuzz-exclusive): `fromEntries` adoption success implies `verifyChain` ok, `inspectLedger` `'ok'`, and `rebuild` (with a resolver that always throws) replaying exactly `replayedEntries === entryCount` — the restore/forensics paths share shape predicates and chain checks, and fuzz locks them from drifting.
- **Findings** persist as JSON artifacts (`<target>-<index>-<hash12>.json`, with repro fields) and are printed with `--seed`-based repro instructions.

CI runs a 1000-iterations-per-target smoke (`--no-artifacts`) on every push.

## Adding a target

Append to `FUZZ_TARGETS` in `src/targets.ts`: a unique `name`, an `'value' | 'text'` input mode, `allowedErrors` (declared fail-loud constructors), and a `run(input, ctx)` that exercises the surface and throws `InvariantViolation` (via `fail()`) on any contract breach. The smoke test in `test/fuzz.test.ts` picks new targets up automatically.

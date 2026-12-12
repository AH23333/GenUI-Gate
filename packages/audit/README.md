# genui-audit

**A deterministic quality and accessibility gate for agent-generated UI.** Protocol-agnostic, A2UI first. Apache-2.0, no telemetry, no accounts.

Agents increasingly emit UI declarations (A2UI and friends) that hosts render directly. Nothing in that pipeline answers: *is this structure sound? how big is it? can it hurt the host? is it accessible?* `genui-audit` answers those questions deterministically — think ESLint + Lighthouse for agent UI.

## Install

```bash
npm i -g genui-audit
```

## Use

```console
$ genui-audit your-spec.json

GenUI Gate audit report
=======================

Surface "gallery-invitation-builder"
  Components: 20, nodes: 20, max depth: 7
  IR hash: 2efbebdc3dd0976206b3ba1b431c5bf1c95a932c44b57ec1f99e2a87e1fb4c85
  Verdict: pass
  A11y baseline: 20 nodes, 0 with accessibility metadata, 0 with label, 0 with description, 0 live region, 0 hidden
  Rule violations: none

Overall: PASS
```

```bash
genui-audit your-spec.json --json  # machine-readable
```

Exit codes: `0` audit passed · `1` usage / file read error · `2` audit blocked (parse error, no surfaces, or a blocked surface).

## What it checks

- **Parse + adapt** — A2UI v0.9.x and v1.0 wire formats (single messages, arrays, JSONL, example wrappers); 17 adapter issue codes.
- **Limits (DoS hard caps)** — tree depth 32 · 2000 nodes · 64 children per node · 16 KB per prop — fail-closed, every violation carries an explainable trace.
- **Deterministic identity** — canonical JSON (strict JCS subset) + sha256: same input, same IR hash, every platform.
- **A11y baseline** — factual accessibility-metadata coverage per surface.

The whole official A2UI fixture corpus (53 examples, v0.9.1 + v1.0) is embedded as a golden test set.

## Determinism is the product

Core packages are zero-dependency, pure, synchronous — no `Date.now()`, no `Math.random()`, no locale-sensitive comparisons. Bench p99: 0.81 ms on a 500-node tree against a 5 ms budget.

Full source, runtime gate (session + pending-inert React layer), and roadmap: [GenUI-Gate](https://github.com/AH23333/GenUI-Gate)

## License

Apache-2.0

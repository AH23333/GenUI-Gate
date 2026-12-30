# genui-audit

**A deterministic quality and accessibility gate for agent-generated UI.** Protocol-agnostic, A2UI first. Apache-2.0, no telemetry, no accounts.

Agents increasingly emit UI declarations (A2UI and friends) that hosts render directly. Nothing in that pipeline answers: *is this structure sound? how big is it? can it hurt the host? is it accessible?* `genui-audit` answers those questions deterministically — think ESLint + Lighthouse for agent UI.

## Install

```bash
npm i -g genui-audit
```

Requires Node.js >= 22.13 (declared in `package.json` `engines`).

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
genui-audit --html report.html your-spec.json   # self-contained HTML report
```

### HTML reports (`0.2.0+`)

`--html <file>` additionally writes the full report as a single self-contained HTML file: inline styles, zero scripts, zero external resources. Attach it to an issue, mail it, or host it — it renders identically offline, and the same input always produces the same bytes. Stdout and exit codes are unchanged; it composes with `--json` and `--policy`.

### CI annotations (`0.2.0+`)

`--github` switches stdout to GitHub Actions workflow commands: blocked surfaces and blocking rule hits become `::error` annotations, shadow hits and adapter issues become `::warning` annotations — rendered inline in PR diffs when the CLI runs inside GitHub Actions. Exit codes are unchanged (`2` still fails the job); a passing audit emits nothing but `GenUI Gate: PASS` (zero annotation noise).

```yaml
- run: npx genui-audit --github --policy security spec.json
```

Mutually exclusive with `--json`; composes with `--html` and `--policy`.

### Policy packs (`0.2.0+`)

Optional packs evaluated against every surface. Annotation-dependent rules run in **shadow mode** (hits are recorded, never block); the a11y pack's four structural-contradiction rules **enforce and block** (focus hijack, contradictory slider range, empty choice/tabs controls).

```bash
genui-audit --policy security your-spec.json   # prompt injection (text/action payloads) + cloaked hidden text
genui-audit --policy a11y your-spec.json       # 11 shadow rules (headings, landmarks, document lang, focus, image-alt, media alt, names, labels...) + 4 enforce rules (focus hijack, broken controls)
genui-audit --policy my-policy.json your-spec.json   # custom policy document (JSON)
```

```console
$ genui-audit --policy security hostile.json

Input: 891 bytes (sha256 6a7e...)
Policy: 3 rules (policyHash 5a30f2...)

Surface "hostile"
  Verdict: pass
  Rule: sec-prompt-injection-text (error/pass [shadow -> block]) x1
    <root>/slots.child[0]: UI text carries agent-directive wording (possible prompt injection into agents reading this UI)

Overall: PASS
```

A hit marked `[shadow -> block]` means: *this is what the rule would do if you promoted it to enforce*. Your policy document controls that (`mode: "shadow" | "enforce"` per rule). The report carries the policy provenance (`policyHash`) so a downstream consumer can verify which rule set produced it.

### Signed proofs (`0.2.0+`)

`--attest` turns an audit into a cryptographic commitment: each live rendered surface gets an ed25519 signature binding *(gate version, policy hash, IR hash, verdict)*, written as a JSON attestation bundle. Any consumer holding your public key can verify the bundle offline — and with the spec file, re-run the audit and check that the same gate reproduces the same verdicts (determinism is the trust anchor).

```bash
genui-audit keygen                    # fresh key pair: genui-signing.pem (keep secret) + genui-verifying.pem (distribute)
genui-audit --attest genui-signing.pem --attest-out proof.json --policy a11y spec.json
genui-audit verify proof.json --key genui-verifying.pem --spec spec.json --policy a11y
```

`verify` exits `0` when every signature checks out (and, with `--spec`, the input binding, per-surface coverage and verdict reproducibility hold), `2` on an artifact verification failure, and `1` when caller configuration is incomplete (for example, a policy-signed bundle verified without its `--policy`). A broken artifact is examination material, not an exception. Deleted surfaces carry no proof (protocol outcome, not rendered UI); the trace is deliberately not signed (the verdict is the commitment, the trace is diagnostic material).

### Forensic ledgers (`0.2.1+`)

`ledger` inspects the tamper-evident event ledger a runtime session exports (`@genui/session` `ProposalSession` with `forensic: true`, then `session.forensicLedger()`): every state transition (staged / committed / reverted / denied / locked …) is hash-chained — each entry carries the previous entry's sha256, so editing any history entry breaks the chain at an exact, nameable index. Incident review stops depending on the agent's self-report.

```bash
genui-audit ledger session-ledger.json                 # shape + chain integrity + tip + per-kind counts
genui-audit ledger session-ledger.json --sign genui-signing.pem --anchor-out anchor.json   # ed25519-anchor the tip
genui-audit ledger session-ledger.json --key genui-verifying.pem --anchor anchor.json      # verify producer identity
```

`--sign` writes a `ledger-anchor`: one ed25519 signature over (gate version, tip hash, entry count). The tip cryptographically commits to the entire history, so one signature proves both *this exact history* and *signed by this key* — "who proposed / approved / rolled back what", cryptographically accountable. Never signs a broken chain.

Exit codes: `0` intact (and anchor verified or written) · `1` usage / file I/O error · `2` ledger or anchor verification failed.

Exit codes (audit mode): `0` audit passed · `1` usage / file I/O error · `2` audit blocked (parse error, no surfaces, or a blocked surface).

## What it checks

- **Parse + adapt** — A2UI v0.9.x and v1.0 wire formats (single messages, arrays, JSONL, example wrappers); 17 adapter issue codes.
- **Limits (DoS hard caps)** — tree depth 32 · 2000 nodes · 64 children per node · 16 KB per prop — fail-closed, every violation carries an explainable trace.
- **Policy packs** — pluggable rule evaluation (`--policy`): builtin security pack (prompt injection, cloaked text) and a11y pack, or your own JSON policy document. Shadow mode by default: measure first, block only when you promote rules to enforce.
- **Deterministic identity** — canonical JSON (strict JCS subset) + sha256: same input, same IR hash, every platform.
- **A11y baseline** — factual accessibility-metadata coverage per surface.

The whole official A2UI fixture corpus (53 examples, v0.9.1 + v1.0) is embedded as a golden test set.

## Determinism is the product

Core packages are zero-dependency, pure, synchronous — no `Date.now()`, no `Math.random()`, no locale-sensitive comparisons. Bench p99: 0.81 ms on the reference host on a 500-node tree against a 5 ms budget (host-dependent).

Full source, runtime gate (session + pending-inert React layer), and roadmap: [GenUI-Gate](https://github.com/AH23333/GenUI-Gate)

## License

Apache-2.0

# genui-audit-mcp

**GenUI Gate as an [MCP](https://modelcontextprotocol.io) server.** Your agent emits an A2UI spec, calls the audit tool, and gets back a deterministic report it can act on: per-surface verdicts, rule violations with node paths, adapter issues, accessibility coverage. A blocked verdict is returned as a *result*, not a tool error — the agent reads the `ruleHits`, fixes the spec, and calls again. That closes the loop: generate → audit → self-fix → re-audit. A second tool, `tx_ledger_inspect`, forensically inspects a `@genui/tx` action ledger (chain verification, counts, tip hash, witness comparison). Three GANP tools round out the [Gate-Agent Negotiation Protocol](../../docs/ganp/GANP-v0.1.md) surface: `genui_hello` (version + capability negotiation), `genui_catalog` (refused — this gate declares `catalog: false`), and `genui_verify` (in-band attestation bundle verification).

## The tools

Five tools, one philosophy: bad input is a *result* the agent can read and act on, never a protocol error.

### `audit_a2ui_spec`

| | |
|---|---|
| **Input** | `spec` (string) — A2UI spec text: a single message object, an array of messages, or newline-delimited JSONL (same formats as the [`genui-audit` CLI](../audit))<br>`policy` (optional string) — builtin pack evaluated against every surface: `"a11y"` (baseline accessibility), `"security"` (prompt injection + cloaked text), or `"dark-pattern"` (fake urgency, fake scarcity, confirmshaming — DSA/FTC). Annotation-dependent hits run in shadow mode; the a11y pack also enforces four structural-contradiction rules that can block. |
| **Output** | The full audit report as JSON (see `genui-audit --json`); with `policy` set, the report carries a `policy` provenance object (`policyHash`, `ruleCount`) |

A blocked verdict is a *result*, not a tool error — read the `ruleHits` (rule id, node path, message), fix the spec, call again.

### `tx_ledger_inspect`

Forensic inspection of a [`@genui/tx`](../tx) action ledger (hash-chained agent action journal).

| | |
|---|---|
| **Input** | `entries` (string) — the ledger entries as JSON text: the array produced by `TxLedger.getEntries()` (one `{seq, kind, payload, prevHash, hash}` object per entry), read from wherever the host persisted it<br>`expectedTipHash` (optional string) — a tip hash witnessed earlier (e.g. recorded at session end) |
| **Output** | `{ status: "ok", entryCount, tipHash, kindCounts }` — chain intact; with `expectedTipHash` set, also `tipMatches` (`false` means the ledger was rewritten, truncated, or extended after the witness)<br>`{ status: "shape-error", message, entryIndex }` — not a well-formed entry array (`entryIndex` is `null` for non-array input)<br>`{ status: "chain-broken", firstBrokenIndex, entryCount }` — shape fine, hash chain mismatch<br>`{ status: "parse-error", message }` — `entries` was not valid JSON |

Shape problems, a broken chain, and unparseable text are all *results*: forensic tooling must be able to talk about a damaged ledger, not refuse it.

### `genui_hello` (GANP hello)

Negotiates the [GANP](../../docs/ganp/GANP-v0.1.md) protocol version and exchanges capabilities and limits.

| | |
|---|---|
| **Input** | `protocolVersions` (string[]) — versions the agent can speak, e.g. `["0.1"]`<br>`agent` (optional object) — agent identity `{ name, version }` for logs and negotiation records |
| **Output** | `{ protocolVersion, gate: { name, version }, capabilities: { catalog, policies, verify, ledger }, limits: { maxSpecBytes, maxLedgerBytes } }` |

Version negotiation is fail-closed: no overlap means a `unsupported-version` JSON-RPC error, never a silent fallback. This gate declares `catalog: false` (it judges structure; the renderer owns the component catalog), `policies: ["a11y", "security", "dark-pattern"]`, `verify: true`, `ledger: true`.

### `genui_catalog` (GANP catalog)

Refused by this deployment. This gate declares `catalog: false` in `genui_hello` — it judges structure and has no component catalog to vouch for (the renderer owns the catalog; this gate audits whatever component vocabulary the spec carries). Calling the tool returns a `unsupported-capability` JSON-RPC error. The tool stays registered so the five-message surface stays discoverable.

### `genui_verify` (GANP verify)

Verifies a signed audit attestation bundle (ed25519, from `genui-audit --attest`) against a public key, in-band.

| | |
|---|---|
| **Input** | `bundle` (object or JSON text) — the attestation bundle: `{ formatVersion, gateVersion, inputSha256, policyHash, attestations[] }`<br>`publicKey` (string) — the verification public key (SPKI PEM)<br>`spec` (optional string) — the original spec text: re-runs the audit and checks input binding, surface coverage, and verdict reproducibility<br>`policy` (optional string) — the policy pack name the spec was audited with (`"a11y"`, `"security"`, `"dark-pattern"`); a policy-signed bundle fails closed without it |
| **Output** | `{ ok: true, verifiedCount, gateVersion, inputSha256, verdictChecked }` — signatures verified (`inputSha256` is `null` and `verdictChecked` is `false` unless `spec` was passed)<br>`{ ok: false, reason, message }` — one of the stable reason codes: `bad-format` / `bad-signature` / `input-mismatch` / `missing-surface` / `extra-attestation` / `verdict-mismatch` / `policy-required` / `policy-mismatch` |

An unverifiable bundle is a normal result with a stable reason code, never a tool error. An unparseable *public key* is a caller problem (JSON-RPC error), not an in-band reason — the key is not part of the artifact being verified.

## Install

Zero runtime dependencies; the server speaks newline-delimited JSON-RPC 2.0 over stdio.

**Claude Code**

```bash
claude mcp add genui-audit -- npx -y genui-audit-mcp
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "genui-audit": {
      "command": "npx",
      "args": ["-y", "genui-audit-mcp"]
    }
  }
}
```

**Cursor** (`.cursor/mcp.json`) uses the same JSON shape.

From the repo (unpublished / development):

```json
{
  "mcpServers": {
    "genui-audit": {
      "command": "node",
      "args": ["<repo>/packages/mcp/bin/genui-audit-mcp.mjs"]
    }
  }
}
```

## Behavior notes

- Spec / entries / bundle size cap: 16 MiB per call (matches the CLI).
- Protocol versions supported: `2024-11-05`, `2025-03-26`, `2025-06-18`; unknown versions fall back to `2024-11-05`.
- GANP versions supported: `0.1`; negotiation is fail-closed (no overlap → `unsupported-version` error).
- Parse errors in the *spec* are audit findings (fail-closed, in-band), not tool errors; parse errors in *entries* are in-band `parse-error` results; a non-JSON *bundle* is an in-band `bad-format` verify result.
- Wrong tool usage (unknown tool, non-string `spec`/`entries`, unknown `policy` value, non-string `expectedTipHash`, oversized input, empty version intersection, calling the refused `genui_catalog`) is a JSON-RPC `-32602` error. GANP causes are machine-readable in `error.data.ganpCode`: `invalid-params`, `oversize`, `unsupported-version`, `unsupported-capability`, or `unsupported-policy`. This server is stateless and does not emit the optional `not-negotiated` cause.
- Deterministic: same arguments in, byte-identical report out.

## License

Apache-2.0.

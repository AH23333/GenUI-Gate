# genui-audit-mcp

**GenUI Gate as an [MCP](https://modelcontextprotocol.io) server.** Your agent emits an A2UI spec, calls the audit tool, and gets back a deterministic report it can act on: per-surface verdicts, rule violations with node paths, adapter issues, accessibility coverage. A blocked verdict is returned as a *result*, not a tool error — the agent reads the `ruleHits`, fixes the spec, and calls again. That closes the loop: generate → audit → self-fix → re-audit. A second tool, `tx_ledger_inspect`, forensically inspects a `@genui/tx` action ledger (chain verification, counts, tip hash, witness comparison).

## The tools

Two tools, one philosophy: bad input is a *result* the agent can read and act on, never a protocol error.

### `audit_a2ui_spec`

| | |
|---|---|
| **Input** | `spec` (string) — A2UI spec text: a single message object, an array of messages, or newline-delimited JSONL (same formats as the [`genui-audit` CLI](../audit))<br>`policy` (optional string) — builtin pack evaluated against every surface: `"a11y"` (baseline accessibility), `"security"` (prompt injection + cloaked text), or `"dark-pattern"` (fake urgency, fake scarcity, confirmshaming — DSA/FTC). All record shadow hits into `ruleHits` (entries carry `shadow: true` + `shadowAction`) without blocking. |
| **Output** | The full audit report as JSON (see `genui-audit --json`); with `policy` set, the report carries a `policy` provenance object (`policyHash`, `ruleCount`) |

A blocked verdict is a *result*, not a tool error — read the `ruleHits` (rule id, node path, message), fix the spec, call again.

### `tx_ledger_inspect`

Forensic inspection of a [`@genui/tx`](../tx) action ledger (hash-chained agent action journal).

| | |
|---|---|
| **Input** | `entries` (string) — the ledger entries as JSON text: the array produced by `TxLedger.getEntries()` (one `{seq, kind, payload, prevHash, hash}` object per entry), read from wherever the host persisted it<br>`expectedTipHash` (optional string) — a tip hash witnessed earlier (e.g. recorded at session end) |
| **Output** | `{ status: "ok", entryCount, tipHash, kindCounts }` — chain intact; with `expectedTipHash` set, also `tipMatches` (`false` means the ledger was rewritten, truncated, or extended after the witness)<br>`{ status: "shape-error", message, entryIndex }` — not a well-formed entry array (`entryIndex` is `null` for non-array input)<br>`{ status: "chain-broken", firstBrokenIndex, entryCount }` — shape fine, hash chain mismatch<br>`{ status: "parse-error", message }` — `entries` was not valid JSON |

Shape problems, a broken chain, and unparseable text are all *results*: forensic tooling must be able to talk about a damaged ledger, not refuse it.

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

- Spec / entries size cap: 16 MiB per call (matches the CLI).
- Protocol versions supported: `2024-11-05`, `2025-03-26`, `2025-06-18`; unknown versions fall back to `2024-11-05`.
- Parse errors in the *spec* are audit findings (fail-closed, in-band), not tool errors; parse errors in *entries* are in-band `parse-error` results.
- Wrong tool usage (unknown tool, non-string `spec`/`entries`, unknown `policy` value, non-string `expectedTipHash`, oversized input) is a JSON-RPC `-32602` error.
- Deterministic: same arguments in, byte-identical report out.

## License

Apache-2.0.

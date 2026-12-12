# genui-audit-mcp

**GenUI Gate as an [MCP](https://modelcontextprotocol.io) server.** Your agent emits an A2UI spec, calls one tool, and gets back a deterministic audit report it can act on: per-surface verdicts, rule violations with node paths, adapter issues, accessibility coverage. A blocked verdict is returned as a *result*, not a tool error — the agent reads the `ruleHits`, fixes the spec, and calls again. That closes the loop: generate → audit → self-fix → re-audit.

## The tool

| | |
|---|---|
| **Tool** | `audit_a2ui_spec` |
| **Input** | `spec` (string) — A2UI spec text: a single message object, an array of messages, or newline-delimited JSONL (same formats as the [`genui-audit` CLI](../audit))<br>`policy` (optional string) — builtin pack evaluated against every surface: `"a11y"` (baseline accessibility) or `"security"` (prompt injection + cloaked text). Both record shadow hits into `ruleHits` (entries carry `shadow: true` + `shadowAction`) without blocking. |
| **Output** | The full audit report as JSON (see `genui-audit --json`); with `policy` set, the report carries a `policy` provenance object (`policyHash`, `ruleCount`) |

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

- Spec size cap: 16 MiB per call (matches the CLI).
- Protocol versions supported: `2024-11-05`, `2025-03-26`, `2025-06-18`; unknown versions fall back to `2024-11-05`.
- Parse errors in the *spec* are audit findings (fail-closed, in-band), not tool errors.
- Wrong tool usage (unknown tool, non-string `spec`, unknown `policy` value, oversized input) is a JSON-RPC `-32602` error.
- Deterministic: same spec in, byte-identical report out.

## License

Apache-2.0.

# @genui/tx

**Agent action transactions.** Stage → arbitrate → commit → rollback for *any* agent action — file writes, shell commands, API calls, UI — with a tamper-evident evidence ledger. Zero external dependencies, synchronous, deterministic. Apache-2.0.

## Slice 1: the hash-chained ledger

Every transaction operation lands in an append-only journal. Each entry carries the hash of its predecessor:

```
hash(n) = sha256(canonicalJSON({ seq, kind, payload, prevHash(n) }))
```

- **Tamper-evident** — `verifyChain(entries)` recomputes the whole chain and reports the *first broken index*: alter any historical field (payload, kind, seq, linkage) and verification fails exactly there. Agent incident forensics stop relying on the agent's own story.
- **Deterministic** — canonical JSON (strict JCS subset) + pure-TS sha256: same entries, same hashes, every platform. No clock, no randomness — host semantics (timestamps etc.) go into `payload`, which the ledger never interprets.
- **Serializable** — entries are plain JSON; round-trip a chain through disk, MCP, or a log and verify it anywhere.

```ts
import { TxLedger, verifyChain } from '@genui/tx';

const ledger = new TxLedger();
ledger.append('stage', { action: 'file-write', path: 'a.txt' });
ledger.append('commit', { action: 'file-write', evidenceHash: '…' });
ledger.append('revert', { restoredFrom: 'snapshot-1' });

verifyChain(ledger.getEntries()); // { ok: true, firstBrokenIndex: null }
```

## Roadmap

- **Slice 2+** — the transaction semantics on top of the journal: staged actions with validation, arbitration hooks (user-lock outranks everything, as in `@genui/session`), commit gates, and evidence-based rollback (compensation or snapshot restore).

## License

Apache-2.0

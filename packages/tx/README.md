# @genui/tx

**Agent action transactions.** Stage → arbitrate → commit → rollback for *any* agent action — file writes, shell commands, API calls, UI — with a tamper-evident evidence ledger. Zero external dependencies, deterministic control flow and ledger ordering. Apache-2.0.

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

## Slice 2: TxSession — the transaction state machine

`TxSession` supervises arbitrary agent actions as transactions — file writes, shell commands, API calls — with the same discipline as `@genui/session`'s proposal state machine, generalized:

- **State decisions are synchronous, effect execution is async** — `stage`/`abort`/`lock` are sync; `commit` (runs `apply()`) and `rollback` (runs the compensation) await at the I/O boundary. Determinism covers control flow and ledger ordering, not I/O timing.
- **Single writer** — one staged action at a time; a new `stage` supersedes the previous one (`superseded-by-newer`); re-entrant `commit`/`rollback` fail loud.
- **Confirmation gate, fail-closed** — actions with `requiresConfirmation` must pass `commit(true)`.
- **Evidence contract, fail-loud** — `apply()` must return a JSON evidence value; it lands in the ledger and is passed back to `rollback(evidence)` for the undo. Non-JSON evidence = `apply-failed` (a broken forensic chain is a failure, not a warning).
- **A failed undo stops the chain** — the failing transaction stays on the committed stack (retryable), and the ledger records the exact stopping point. Incident forensics reads the chain: *how far did the undo get, where did it stick.*

Every operation — `stage`, `stage-denied`, `stage-aborted`, `commit`, `commit-failed`, `commit-denied`, `revert`, `revert-failed`, `lock`, `unlock` — lands in the hash-chained ledger with its context. The chain *is* the audit trail.

```ts
import { TxSession } from '@genui/tx';

const session = new TxSession();

const writeFile: TxAction = {
  kind: 'file-write',
  describe: { path: 'config.json', bytes: 1204 },
  requiresConfirmation: true,
  apply: async () => ({ previousContent: await readIfAny('config.json') }), // evidence
  rollback: async (evidence) => restore('config.json', evidence.previousContent),
};

session.stage(writeFile);
await session.commit();     // -> confirmation-required (fail-closed)
await session.commit(true); // -> committed, evidence in the ledger
await session.rollback();   // -> rolled-back, compensation ran with the evidence

verifyChain(session.getLedger().getEntries()); // { ok: true, firstBrokenIndex: null }
```

## Slice 3: batch transactions — all-or-nothing

`stageBatch(actions)` stages multiple actions as one atomic unit:

- **Per-action validation** — any `validate()` throwing rejects the whole batch, with `failedActionIndex` pinpointing the action. The tx id is consumed either way, so denied attempts stay unambiguous on the chain.
- **Any action requiring confirmation requires it for the whole batch** (`requiresConfirmation = actions.some(...)`).
- **All-or-nothing commit** — actions apply in order; the first failure triggers automatic compensation of the applied prefix, in reverse. The ledger records honestly: `commit-failed` first (with `failedAtIndex` and `appliedEvidence`), then one `revert` entry per compensated action (`reason: 'commit-atomic'`).
- **Orphans stay on the record** — if compensation itself fails, `compensated`/`orphaned` counts come back in the result. `commit-failed` carries the applied evidence, so even orphaned actions keep their rollback handle in the ledger. `orphaned > 0` means: read the chain.
- **Batch rollback, retry-safe** — actions undo in reverse; a failed undo leaves the unit on the committed stack, and a retry skips already-compensated actions. Hosts do **not** need idempotent rollbacks.

```ts
const session = new TxSession();

session.stageBatch([removeFile, updateConfig, restartApi]);
const result = await session.commit();
// restartApi fails -> removeFile + updateConfig auto-compensated in reverse
// { status: 'apply-failed', compensated: 2, orphaned: 0, ... }
```

## Slice 4: ledger persistence — restore and resume

`TxLedger.fromEntries(entries)` adopts a previously persisted chain and continues appending from its tip:

- **Shape check → chain check → adoption** — every entry must be a well-formed chain entry, and the full hash chain must verify *before* anything is adopted. Extending an untrusted chain would vouch for a forged history; a broken chain is refused with its `firstBrokenIndex` in the error.
- **Shallow-copy adoption** — entries are adopted as plain snapshots (same semantics as `getEntries()`), so the restored ledger never aliases the caller's array.
- **Forensic continuity, not state revival** — the chain keeps its evidence and seq/prevHash linkage across restarts, but a resumed `TxSession`'s transaction stack starts empty: compensating a pre-restart action requires its live implementation, which a new process does not have. tx ids restart at `t1` per session — the same id in two sessions is disambiguated by on-chain position.
- **A new session on a restored ledger just works** — stage/commit/rollback continue the chain (`seq` picks up where the disk left off), and `rollback` only ever touches *this* session's transactions.

```ts
const disk = JSON.stringify(ledgerA.getEntries());          // persist
const ledgerB = TxLedger.fromEntries(JSON.parse(disk));     // restart
const sessionB = new TxSession({ ledger: ledgerB });        // resume

sessionB.stage(moreWork);
await sessionB.commit(); // seq continues from the tip; verifyChain() still ok
```

## Slice 5: in-flight cancellation (session §10 alignment)

Committed actions often leave ongoing operations behind — a started process, a polling request, a streaming call. `registerInflight(txId, token)` lets the host attach `AbortToken`s (adapt `AbortController` freely) to a committed unit; when that unit is rolled back, all its tokens are aborted **before** the compensations run:

- **Rollback execution order** mirrors session §10: cancel inflight → restore. The call log reads `abort → rollback`, never the reverse.
- **Per-unit isolation** — the transaction unit is the zone-analog: rolling back the newest unit leaves older units' tokens untouched.
- **Cancelled exactly once** — tokens are aborted at the unit's first rollback attempt and cleared; a retry after a failed undo never re-aborts.
- **Fail-loud registration** — only committed units accept tokens (staged/unknown/rolled-back → `RangeError`); the token must expose `abort()`; registering while a commit/rollback is in flight → `RangeError` (single-writer gate).
- `RollbackTxResult.cancelledInflight` counts the cancellations; ledger `revert`/`revert-failed` entries carry the count when > 0 (existing chains drift-free).
- Unregistered legacy operations carry no cancellation promise — same honesty as session §10.

```ts
const session = new TxSession();
session.stage(deployAction);
const { tx } = await session.commit();
const poll = startPolling();                        // ongoing side effect
session.registerInflight(tx!.id, { abort: () => poll.cancel() });

await session.rollback();
// poll.cancel() ran first, then deployAction.rollback(evidence)
```

## Slice 6a: forensic inspection (never throws)

`inspectLedger(input)` is the *forensic* counterpart to `fromEntries`: a pure function that inspects **untrusted input** and never throws — shape problems and a broken chain are *results*, not exceptions:

- **`ok`** — `{ entryCount, tipHash, kindCounts }`: the chain verifies; `tipHash` (empty ledger: `''`) is the cross-session witness anchor.
- **`shape-error`** — `{ message, entryIndex }`: not a well-formed entry array (`entryIndex` pinpoints the bad entry; `null` when the input is not an array at all).
- **`chain-broken`** — `{ firstBrokenIndex, entryCount }`: shape fine, hash chain mismatch — same first-broken semantics as `verifyChain`.

The split from the restore path is deliberate: `fromEntries` is the **recovery** path and fails *loud* (a broken chain is refused — extending an untrusted chain would vouch for a forged history), while `inspectLedger` is the **forensic** path and fails *closed but not dead* — an incident's ledger may well be damaged, and forensic tooling must be able to talk about it. Both share the same `isWellFormedEntry` predicate, so the two paths' shape definitions cannot drift.

```ts
import { inspectLedger } from '@genui/tx';

const inspection = inspectLedger(JSON.parse(disk));
if (inspection.status === 'ok') {
  publish(inspection.tipHash); // witness the tip for later comparison
}
```

The MCP server exposes this as the `tx_ledger_inspect` tool (see [packages/mcp](../mcp)): pass the entries as JSON text, optionally an `expectedTipHash` witnessed earlier — an ok result then carries `tipMatches: false` when the ledger was rewritten, truncated, or extended after the witness.

## Slice 6b: session rebuild from a ledger (action resolver)

`TxSession.rebuild(ledger, resolver)` takes a chain restored via `fromEntries` and rebuilds a **live session** from it — the ledger graduates from the forensic surface to the recovery surface. The host supplies an `ActionResolver = (kind, describe) => TxAction` (typically a lookup into its own action registry): the ledger holds *evidence*, but compensation needs *live implementations*, and only the host has those.

```ts
import { TxLedger, TxSession } from '@genui/tx';

const ledger = TxLedger.fromEntries(JSON.parse(disk));
const { session, report } = TxSession.rebuild(ledger, (kind, describe) =>
  myActionRegistry.get(kind)!,
);

for (const u of report.unresolved) log.warn('no implementation', u.kind);
for (const o of report.orphaned) log.error('orphaned action', o.txId, o.actionIndex);
```

Rebuild replays all session vocabulary (10 entry kinds; host-specific kinds are skipped but counted) in two passes — pass 1 replays the structure without the resolver, pass 2 resolves actions and injects the private state. What comes back:

- **Committed stack** — restored with per-action compensated markers, so undoing a half-compensated unit skips the actions already compensated (same retry semantics as a live session). LIFO rollback uses the ledger's *original evidence*, not a replay.
- **Lock state and the tx id counter** — `nextTxId` continues from the highest seen id (`stage-denied` also consumed a number); ids never repeat across restarts.
- **`RebuildReport`** — `{ liveUnits, resolvedUnits, unresolved, pendingStage, orphaned, locked, nextTxId, replayedEntries }` for the host to act on.

The honesty rules:

- **`pendingStage` does not resurrect.** A staged unit left by a crash only lands in the report (`getStaged()` returns `null`) — the ledger cannot distinguish "never applied" from "crashed mid-apply", and resurrecting it would risk double execution.
- **Unresolved actions still enter the stack.** A unit whose implementation the resolver cannot produce (throws, wrong kind, missing `apply`/`rollback`) is real — its side effects exist — so it is stacked behind a deterministic `missingAction` placeholder; a rollback stops at that unit (the existing revert-failure chain-stop) and the report names it. Rebuild never auto-compensates an action with no implementation, but it does not pretend the unit is absent either.
- **Orphans are reported, not guessed.** A failed commit-atomic compensation prefix, or an undo interrupted mid-atomic-revert (the ledger ends inside an unfinished atomic undo), leaves actions whose compensation failed — `{txId, actionIndex, kind}` entries in `report.orphaned` for human disposition.
- **Structural invariant violations fail loud** (`RangeError`, same discipline as `fromEntries`): entries referencing staged units that do not match, commits/reverts against the wrong stack top, out-of-range action indices, double compensation, an interrupted atomic undo, malformed payloads — rebuild refuses rather than silently fabricating state.
- **Single-session assumption.** Entries carry no session id; rebuild is only valid for a single session's ledger (documented, not enforced).

## Roadmap

- **Slice 6b** — ✅ done (see above).
- Candidates — multi-session ledgers (session-id fields), driven by real need.

## License

Apache-2.0

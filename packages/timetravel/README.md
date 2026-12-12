# @genui/timetravel

**Time-travel debugger core for agent-generated UI sessions.** Pure functions, zero external dependencies, deterministic output. Apache-2.0.

A GenUI session commits proposals through `@genui/session` (`stage → confirm → revert`), keeping a ring of commit-boundary snapshots with `irPrimeHash` anti-poisoning. This package turns that ring into a debugger:

- **Tamper-evident timeline** — `buildTimeline(history)` re-verifies every snapshot's canonical hash (`specHash(irPrime) === irPrimeHash`) and flags `integrity: 'tampered'` per entry. A tampered entry is still shown — a debugger must expose what was touched, not hide it.
- **Fresh diffs, any two points** — `diffAt(history, i)` re-diffs entry `i` against its predecessor; `diffBetween(history, from, to)` is directional (`from > to` = what a revert would undo). Diffs are recomputed at debug time, never reused from stale staged diffs.
- **Step replay** — `stepDiffs(history, from, to)` returns the per-step diff sequence for forward (apply) or backward (undo) walks.

## Use

```ts
import { buildTimeline, diffBetween } from '@genui/timetravel';

const history = session.getHistory('surface-a'); // commit order, oldest first
const timeline = buildTimeline(history);
if (timeline.tampered) { /* a snapshot's hash no longer matches its tree */ }

// what did commit #0 → #3 change?
const diff = diffBetween(history, 0, 3);
// diff.added / diff.removed / diff.changed: path-keyed (`<root>/slots.<name>[<idx>]`)
```

Every output is plain JSON — feed it to a devtools panel, an MCP tool, or a log.

## Determinism

Same input history, same timeline — byte-identical. No clock, no randomness, no locale-sensitive comparison (the project-wide discipline). `flaggedTrace` counts trace entries with `action !== 'pass'`; `shadowTrace` counts shadow-mode hits.

## License

Apache-2.0

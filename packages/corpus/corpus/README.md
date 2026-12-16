# Community specimens

Drop real agent-generated A2UI specs here to grow the open corpus. Every
specimen needs a provenance sidecar — no sidecar, no corpus (the loader
fails loud).

## Format

- `<name>.json` or `<name>.jsonl` — the specimen, verbatim output from the
  agent (do not reformat, do not "fix" it; failures are corpus data too).
- `<name>.json.meta.json` — the provenance sidecar:

  ```json
  {
    "name": "agent-x demo run 7",
    "url": "https://example.com/share/abc123",
    "license": "MIT",
    "capturedAt": "2026-12-16"
  }
  ```

  - `name` (required): human-readable origin, e.g. the agent/framework and
    what produced the spec.
  - `license` (required): SPDX id of the specimen content. Only contribute
    specimens you have the right to share under the stated license.
  - `url` (optional): upstream link when the origin is verifiable (share
    link, repo path, transcript).
  - `capturedAt` (optional): ISO 8601 date of the capture.
  - Unknown keys are rejected — typos fail loud instead of silently
    dropping provenance.

Subdirectories become specimen groups (`v0/foo.json` -> group `v0`).

## After adding a specimen

```sh
pnpm corpus build   # refreshes packages/corpus/manifest.json + dist/
pnpm corpus validate
```

Commit the specimen, its sidecar, and the refreshed `manifest.json`
together. The committed manifest is locked byte-for-byte by the corpus
tests — a specimen without a manifest refresh fails CI.

The official 53 A2UI specimens live in
`packages/adapter-a2ui/test/fixtures/official/` and are referenced in
place (upstream Apache-2.0, verbatim, never modified — see that
directory's ATTRIBUTION.md). Do not copy them here.

## Summary

<!-- What and why, one short paragraph. -->

## Specimen contribution checklist (corpus PRs only)

- [ ] Specimen is verbatim agent output — not reformatted, not "fixed" (failures are corpus data too; capture them anyway)
- [ ] Provenance complete: `--name` + SPDX `license` given (`pnpm corpus capture` writes the sidecar for you)
- [ ] I have the right to share the specimen under the stated license
- [ ] `pnpm corpus build` run; specimen + sidecar + refreshed `packages/corpus/manifest.json` committed together (`pnpm corpus validate` passes)

## Verification

<!-- e.g. pnpm test / pnpm typecheck / pnpm e2e results -->

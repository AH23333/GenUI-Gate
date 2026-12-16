# @genui/corpus

Open corpus of real agent-generated UI specs (A2UI protocol): research
asset and repair-benchmark fuel. 53 official A2UI specimens are referenced
in place (upstream Apache-2.0, never modified) plus community contributions
with strict provenance sidecars. Every specimen is audited by the
structural gate (parse + adapt + gate, no policy pack — the corpus
documents, it does not gate) and published as per-specimen report pages.

## CLI

```sh
pnpm corpus list       # id, group, source, result, surfaces
pnpm corpus validate   # manifest drift check (exit 1 on drift)
pnpm corpus build      # manifest.json + dist/ site (deterministic)
pnpm corpus capture <file> --name <n> --license <l> \
       [--url <u>] [--captured-at <date>] [--group <g>] [--out <name>.json]
                       # file a raw agent spec as a community specimen
```

## Layout

- `src/load.ts` — loader: official fixtures + community specimens with
  `<file>.meta.json` provenance sidecars (fail-loud, id-collision checked).
- `src/capture.ts` — capture: files a raw agent output as a community
  specimen (strict validation, canonical sidecar bytes, id-collision and
  overwrite refused).
- `src/build.ts` — manifest + site builders: `manifest.json`,
  `index.html`, `specimens/<id>.html` (each embedding the audit report
  body). Byte-reproducible, zero scripts, zero external resources.
- `manifest.json` — the committed corpus index, locked byte-for-byte by
  tests; refresh with `pnpm corpus build`.
- `corpus/` — community specimen drop directory (see its README.md).
- `dist/` — generated site (gitignored), published to `/corpus/` on
  GitHub Pages.

## Provenance discipline

- Official specimens: `a2ui-official`, Apache-2.0, verbatim, referenced
  from `packages/adapter-a2ui/test/fixtures/official/`.
- Community specimens: `community` + sidecar (`name`, `license` required).
  Missing/malformed sidecars or unknown keys throw — no silent provenance
  loss.

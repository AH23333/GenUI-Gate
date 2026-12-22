# GenUI accessibility field survey

**Snapshot date: 2026-12-22.** This is a static, reproducible measurement of the A2UI specimens currently pinned in this repository. It is not an estimate of accessibility across production GenUI applications.

## Dataset and method

The survey scans every `.json` and `.jsonl` file in `packages/adapter-a2ui/test/fixtures/official/`, in lexical path order, with the same `audit()` pipeline used by the CLI and the `BASELINE_A11Y` policy pack. The fixture attribution file records that these verbatim Apache-2.0 samples came from a shallow clone of `a2ui-project/a2ui` `main` taken on 2026-11-04. The checked-in corpus contains 53 official specimens and no community specimens. Its input-set fingerprint, computed from each relative path and normalized input SHA-256, is `a472bc1ba5cddc942035e7391b36d55ee175d1cef18be1c0190bbcc71f4fca70`.

Reproduce the measurements from the repository root with:

```sh
pnpm exec tsx scripts/a11y-survey.ts
```

The program emits JSON, uses no network access, and reads the same pinned files as the corpus tests. Rule-hit counts below are sums of gate trace counts; the affected-surface column is separately deduplicated per rule.

## Results

| Measure | Result |
|---|---:|
| Specimens | 53 (43 `basic-v1`, 8 `eval-payloads`, 2 `spec-cases`) |
| Surfaces | 53 total; 51 live; 2 deleted |
| Components / all IR nodes reported | 706 / 573 |
| Live IR nodes measured for accessibility metadata | 523 |
| Structurally blocked live surfaces | 0 of 51 |
| Live nodes with any `accessibility` metadata object | 0 of 523 (0%) |
| Live nodes with label / description / live-region / hidden metadata | 0 / 0 / 0 / 0 |

The 15-rule pack produced these non-zero traces:

| Rule | Trace count | Affected live surfaces | Mode |
|---|---:|---:|---|
| `a11y-document-lang` | 51 | 51 | shadow |
| `a11y-landmark` | 51 | 51 | shadow |
| `a11y-image-alt` | 10 | 10 | shadow |
| `a11y-interactive-name` | 4 | 2 | shadow |
| `a11y-field-label` | 3 | 3 | shadow |
| `a11y-media-description` | 2 | 2 | shadow |
| `a11y-heading-order` | 1 | 1 | shadow |

The other four shadow checks had zero traces: `a11y-focus-order`, `a11y-multiple-main`, `a11y-empty-text`, and `a11y-autofocus`. All four enforce checks also had zero traces: `a11y-positive-tabindex`, `a11y-slider-range`, `a11y-choice-empty`, and `a11y-tabs-empty`. Shadow checks record observations without changing the verdict.

## What this does and does not show

Every live specimen lacks an explicit landmark and document-language declaration in the fields understood by this static A2UI adapter. The set also contains missing alternatives/names on image, interactive, field, and media nodes. Those are useful signals for ecosystem tooling and for expanding test coverage. They do not establish that a rendered application fails WCAG: the fixtures are protocol examples, the checks see only the adapted IR and supported annotations, and this run did not render pages, run axe, or involve assistive technology or human review.

This dataset is small, single-project, and dated. It contains no contributed agent-generated specimens yet, so the results must not be generalized to the broader GenUI ecosystem. The next useful calibration step is to add provenance-licensed real agent outputs and compare these static observations with rendered, human-reviewed samples.

## Sources

- [Official A2UI fixture attribution](../../packages/adapter-a2ui/test/fixtures/official/ATTRIBUTION.md)
- [Committed corpus manifest](../../packages/corpus/manifest.json)
- [Reproduction script](../../scripts/a11y-survey.ts)
- [Exact official-corpus rule-count regression](../../packages/policy/test/a11y-corpus.test.ts)

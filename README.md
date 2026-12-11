# VCF: VibeRounds Context Forms

> **PROTOTYPE. Synthetic data only. Not for clinical use. No patient data, ever.**
> All demo content is labelled draft / synthetic and makes no clinical validity claim.

VCF does two jobs:

1. **Creates contextual elements as FHIR SDC forms**: coded concepts (SNOMED CT, LOINC, RxNorm) and small SDC Questionnaires whose items are bound to those concepts.
2. **Maps reviewed clinical relationships** between them ("Fever → suggests → Body temperature form"), versioned and explainable.

Clinical context from a FHIR EMR can then trigger the smallest relevant form, and the captured data flows back out as a FHIR Bundle for the existing VibeRounds analytics apps.

VCF v1 is read-only toward the EMR: it returns suggestions and files, it never writes.

## Status

See [`PLAN.md`](PLAN.md), the tracker. The build is feature-complete for the demo (Phase 10, AI assistance, is built and waits for the owner's real-key run). Suggestions come only from relations an admin has activated from installed Marketplace slices (forms and pathways; nothing is suggested until then). Remaining: the first released forms package (T-111, blocked on the owner's clinical review, S5.02) and the `v0.1.0-demo` tag. What does not work or is not checked: [`docs/KNOWN-LIMITS.md`](docs/KNOWN-LIMITS.md).

## Run

```
npm test     # runs every module's --selftest (38 modules, about a few seconds, no dependencies)
npm start    # read-only API server; see docs/API.md for flags (--demo, --allow-authoring, --allow-admin, --market DIR)
```

Requires Node >= 18. No dependencies.

## Layout

| Path | Purpose |
| --- | --- |
| `src/terminology/` | Concept lookup over demo subsets |
| `src/forms/` | Form builder and SDC validator |
| `src/relationships/` | Relationship authoring and review |
| `src/runtime/` | Context, suggestion, prefill, extract |
| `src/server/` | Tiny Node HTTP server |
| `ui/` | Static HTML screens |
| `fixtures/` | Synthetic FHIR bundles and sample forms |
| `mappings/` | Item-kind to code-system rules |
| `forms/drafts/`, `relationships/drafts/` | Draft content |
| `released/` | Immutable released content (a change is a new version) |
| `vendor/` | Reused code from sibling repos, with provenance |
| `docs/` | Contracts, notes, integration guides, `KNOWN-LIMITS.md` |

## Licence

MIT. See [`NOTICE.md`](NOTICE.md) for terminology licensing notes.

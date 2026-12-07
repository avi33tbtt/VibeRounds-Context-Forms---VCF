# CHANGES

## Unreleased

- T-035: renderer decision F-009: minimal in-house renderer for the v1 item subset; LHC-Forms compared, licence text not confirmed.
- T-064: runtime safety tests (`src/runtime/safety.js`): retired never fires, draft/proposed only in labelled demo mode, inputs never mutated and never aliased by the output; added to `npm test`.
- T-063: suggestion wording in `src/runtime/explain.js` ("consider / available"), golden file `fixtures/golden/explain.json`, order-like word check.
- T-062: suggestion runtime (`src/runtime/suggest.js`): reviewed relationships + resolved context -> `vcf/suggestion/1`, with `suppressed`, `gaps` and `skipped` explanations; three-valued `when` evaluation; docs.
- T-061: context resolver (`src/runtime/context.js`): Bundle -> active conditions (SNOMED triggers), latest value per concept, existing QuestionnaireResponses, with an `excluded` list; `docs/FHIR-VERSIONS.md`.
- T-060: six synthetic FHIR R4 test bundles (`fixtures/bundles/`) with a manifest, and a strict Bundle structure check (`src/runtime/bundle-check.js`).
- T-053: package release (`src/release/package.js`): forms + reviewed relationships released together as an immutable, checksummed package; proposed relationships and unreleased forms block it.
- T-050: relationship authoring (`src/relationships/store.js`): create proposed, update, promote to reviewed (immutable files), retire, revise, release gate, append-only audit.
- T-040: form store (`src/forms/store.js`): drafts, immutable released versions, refuse overwrite, tamper verification.
- T-032: starter forms (body temperature, HbA1c, blood pressure) built via the builder and stored as drafts in `forms/drafts/` (`src/forms/starters.js`).
- T-030: deterministic form builder (`src/forms/builder.js`): concept-bound items, units, choice options, enableWhen, group; output validated by T-011.
- T-021: trigger normaliser (`src/terminology/triggers.js`): Condition -> SNOMED trigger set, else insufficient context.
- T-020: terminology lookup/search over demo subsets (SNOMED CT, LOINC, RxNorm) and a licensed-RF2 loader (`src/terminology/`). Demo codes unverified.
- F-023: diagnosis is coded in SNOMED CT; ICD-10 removed from the supported systems, item rule, fixtures, examples, schemas and docs.
- T-013: closed `when` grammar validator (`src/relationships/when.js`) including `form-completed`; wired into the relationship contract; docs.
- T-012: relationship and suggestion contracts and validators (`src/relationships/schema.js`), generated schemas, examples, docs. `schema.js` now exports a small shared `kit`.
- T-011: Questionnaire validator, SDC notes, item-kind mapping, questionnaire fixtures.
- T-010: concept/form/package contracts, validators, checksum, generated JSON Schemas, examples, `docs/CONTRACTS.md`.
- T-003: vendored `import-core.js` with provenance; vendor copy/verify scripts; verify selftest in `npm test`.
- T-002: `docs/REUSE-MAP.md` (reuse decisions, importer input shape, open questions Q1-Q5).
- T-001: repo scaffold (package.json, folders, README, NOTICE, DECISIONS, test runner).

# DECISIONS

Non-obvious choices, one entry per decision (`F-001`, `F-002`, ...). Mirrors PLAN.md §6.

- **F-001**: Node/CommonJS, JSON-file storage, no DB in v1 (matches sibling apps).
- **F-002**: Scope is forms + relationships + SDC enablement only; analytics are consumed, never rebuilt.
- **F-003**: A contextual element is a coded concept and/or a small SDC form; a form is a real SDC Questionnaire.
- **F-004**: Only `reviewed` relationships suggest; suggestions are read-only; draft fires only in labelled demo mode.
- **F-005**: Triggers are code sets (any system), so ICD-10 or SNOMED from the EMR both match.
- **F-006**: Other repos are never edited; reused code goes to `vendor/` with provenance.
- **F-007**: LLM drafts and proposes only; it is the last phase and never a runtime dependency.
- **F-008**: v1 writes nothing to the EMR; output is suggestions, a QuestionnaireResponse and an extracted Bundle file.
- **F-011** (T-010): Concept ids are `<system URI>|<code>` with the HL7 URIs (SNOMED `http://snomed.info/sct`, LOINC `http://loinc.org`, ICD-10 `http://hl7.org/fhir/sid/icd-10`, RxNorm `http://www.nlm.nih.gov/research/umls/rxnorm`). ICD-10 is the WHO URI, not ICD-10-CM, because the sibling demo modules use WHO-style codes (`E11`, `I10`). (F-009 and F-010 are reserved by PLAN.md for T-035 and T-100.)
- **F-012** (T-010): Versions of forms and packages are whole numbers from 1 (not semver). `released/<id>/<version>.json` and T-033 diffs use that number.
- **F-013** (T-010): Status sets: concept `unverified|verified|retired`; form `draft|reviewed|released|retired`; package `draft|released|retired`. `proposed` belongs to relationships only (T-012). Reviewed and released forms need `reviewedBy` for every origin. T-053 may refine what "released" blocks.
- **F-014** (T-010): Contracts are closed (unknown fields refused). Checksum is SHA-256 over canonical JSON (sorted keys) without the `checksum` field. JSON Schemas are generated from `src/forms/schema.js`, never edited by hand, and the selftest checks for drift.
- **F-015** (T-011): Each answerable form item declares its kind with VCF's own extension `urn:vcf:extension:item-kind` (`diagnosis|lab|measurement|drug|other`). The kind decides the code system of `item.code[0]` through `mappings/item-kind-system.json` (ICD-10, LOINC, LOINC, RxNorm, SNOMED CT). `mappings/item-kind-system.json` was created in T-011 (T-021 still adds the trigger-equivalence table).
- **F-016** (T-011): VCF targets SDC IG 4.0.0 (STU 4) on FHIR R4. Forms declare `sdc-questionnaire` or `sdc-questionnaire-extr-obsn` in `meta.profile`. `observationExtract` is written and accepted as `valueBoolean` only (valid in SDC 3.0.0 and 4.0.0). Details in `docs/SDC-NOTES.md`.
- **F-017** (T-011): Numeric items (decimal, integer) of kind `lab` or `measurement`, and all `quantity` items, must carry a `questionnaire-unit` extension with a UCUM coding. Needed so observation extraction can write a unit. Items of kind `other` need none.
- **F-018** (T-011): `questionnaire.version` must equal the form's integer `version` written as text. v1 refuses `repeats`, `answerValueSet`, expression extensions and item types outside the v1 subset.
- **F-019** (T-012): `vcf/relationship/1` takes VCC-FHIR's shapes: `context` is an object with keys `condition|population|setting|note`, and `evidence` entries are `{type, ref, note?}` (types `guideline|publication|terminology|expert-opinion|other`; VCC's `marketplace-package` is dropped). A relationship carries its own `checksum` (same rule as F-014) because a package references relationships by checksum. `trigger.when` is only "an object" until T-013 injects the grammar validator.
- **F-020** (T-012): An `llm`-origin relationship can be `reviewed` only if `reviewedBy` is a named person different from `createdBy` (`llm-self-review`). Human-origin relationships have no such check (two-person review stays in the backlog). `rationale` is required in every status.
- **F-021** (T-012): `vcf/suggestion/1` adds two fields to PLAN section 5: `demo` (boolean) and a required text prefix `DEMO (relationship not reviewed): ` for non-reviewed relationships, so draft/proposed firing is always labelled (F-004). "Insufficient context" is a separate runtime result, not a suggestion.
- **F-022** (T-013): The `when` grammar is adapted from VCC-FHIR's signal-rule grammar, not vendored (it depends on VCC's helper kit). Leaves `present`, `absent`, `value`, `age`, `recency` plus the new `form-completed` (`formId`, `withinDays`); combinators `all`, `any`, `not`; same limits and forbidden-key list. A relationship's `when` is always checked by it, so a string or object with a code-like key is `free-form-expression`. `validateRelationship` still accepts an injected `validateWhen` for tests.

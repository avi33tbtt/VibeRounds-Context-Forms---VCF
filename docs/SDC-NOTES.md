# SDC notes (T-011)

Prototype. Synthetic data only. Not for clinical use.

## What was confirmed, and how

The SDC Implementation Guide URLs below were **confirmed on 2026-12-07 from HL7's published IG pages** (search results quoting the pages). The pages themselves were not opened in full, so anything not quoted there is listed under "Not confirmed".

- IG: **Structured Data Capture 4.0.0 (STU 4), based on FHIR R4**, shown as the current published version. VCF targets this version on FHIR R4 (4.0.1). Decision F-016.
- The profile pages for `sdc-questionnaire-extr-obsn` show version 4.0.0, "Trial-use", maturity level 4.

| Purpose | URL | Seen on |
| --- | --- | --- |
| SDC base Questionnaire profile (`SDCBaseQuestionnaire`) | `http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire` | IG STU3 and current build pages. Requires `url` (1..1). |
| Extractable Questionnaire, Observation-based (`SDCQuestionnaireExtractObservation`) | `http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-extr-obsn` | IG 4.0.0 page. Derives from the base profile. Constraint `sdc-obsn-1`: display items cannot be extracted. |
| Observation extract extension | `http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-observationExtract` | IG 4.0.0 page. May be used on `Questionnaire`, `Questionnaire.item`, `Questionnaire.item.code`. |
| Unit for numeric answer | `http://hl7.org/fhir/StructureDefinition/questionnaire-unit` (value: `Coding`) | Listed inside the extr-obsn profile. The extraction page says it SHOULD be on the question so extraction can add a unit. |
| Observation category extension (not used in v1) | `http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-observation-extract-category` | extr-obsn page. |
| Observation extract entry (not used in v1) | `http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-observationExtractEntry` | IG 4.0.0 page. |
| UCUM | `http://unitsofmeasure.org` | Standard FHIR system URI. |

**A version difference that matters.** In SDC 3.0.0 the `observationExtract` extension is a **boolean**. In 4.0.0 the listings show it as **boolean or code** (bound to an "Observation Extract Relationship" value set). VCF v1 writes and accepts **`valueBoolean` only**, which is valid in both versions. Decision F-016.

## Not confirmed (do not rely on these)

- Whether the `observationExtract` boolean on `Questionnaire.item.code` is needed. VCF puts it on the item, not on the code.
- The exact list of SDC expression extension URLs. The validator refuses any SDC extension that matches the pattern `sdc-questionnaire-<name>Expression` (calculated, initial, enableWhen, answer expressions are all out of v1 scope), which is a pattern rule, not a checked list.
- How an SDC `$extract` server treats `questionnaire-unit` with a UCUM `code` versus a display. T-073 decides.

## VCF's own extension

`urn:vcf:extension:item-kind` (`valueCode`: `diagnosis`, `lab`, `measurement`, `drug`, `other`). It is **not** from the IG. It declares what kind of thing an answerable item is, so the item coding rule can be checked (ICD-10 for diagnoses, LOINC for labs and measurements, RxNorm for drugs, SNOMED CT for everything else, from `mappings/item-kind-system.json`). Other systems ignore it. Decision F-015.

## What `src/forms/questionnaire.js` enforces (VCF v1)

| Rule | Error code |
| --- | --- |
| `resourceType` is `Questionnaire` | `not-a-questionnaire` |
| `url` present and absolute; `version` present; `status` present and one of `draft`, `active`, `retired`, `unknown` | `url-required`, `bad-url`, `version-required`, `status-required`, `bad-status` |
| An SDC profile is declared in `meta.profile` (base or extr-obsn) | `sdc-profile-required` |
| If extr-obsn is declared, something carries `observationExtract` = true | `extract-flag-missing` |
| `observationExtract` is `valueBoolean`; never on a display item | `bad-observation-extract`, `display-not-extractable` |
| At least one item; every item has a unique `linkId` and a `type` | `items-required`, `linkid-required`, `duplicate-linkid`, `type-required` |
| Types are R4 types, and inside the v1 subset: `group`, `display`, `boolean`, `decimal`, `integer`, `date`, `dateTime`, `string`, `text`, `choice`, `quantity` | `bad-item-type`, `unsupported-item-type` |
| Only a group has child items | `item-not-group` |
| No `repeats: true` | `repeats-not-supported` |
| No SDC expression extensions | `expression-not-supported` |
| Every answerable item has exactly one item-kind extension and at least one `code`; each code has an allowed system; `code[0]` comes from the system mapped to the kind | `item-kind-required`, `unknown-item-kind`, `code-required`, `bad-coding`, `system-not-allowed`, `code-system-mismatch` |
| Quantity items, and decimal or integer items of kind `lab` or `measurement`, have one `questionnaire-unit` with UCUM system and a code | `unit-required`, `bad-unit` |
| `enableWhen`: target `linkId` exists, is not the item itself, valid operator, exactly one `answer[x]` (`exists` takes `answerBoolean`), `enableBehavior` when there are several entries | `enable-when-unknown-target`, `enable-when-self`, `bad-operator`, `enable-when-answer`, `enable-behavior-required`, `bad-enable-behavior` |
| Choice items have inline `answerOption` with `valueCoding` (allowed system, code, display); no `answerValueSet`; no options on other types | `answer-option-required`, `bad-answer-option`, `valueset-not-supported`, `answer-option-not-allowed` |

`validateFormDeep(form)` runs the T-010 contract check, then this check on `form.questionnaire` (paths reported under `$.questionnaire`), and requires `questionnaire.version` to equal the form's `version` as text (`version-mismatch`).

## Not checked

- That codes exist in their code systems (T-020).
- FHIRPath, CQL, or any expression (not supported in v1).
- Cycles between `enableWhen` dependencies.
- Most FHIR invariants beyond those above (`que-*` rules), narrative, contained resources, `subjectType`.
- Conformance against the real SDC StructureDefinitions (no HAPI or IG validator is run). This is a VCF-scope validator, not an SDC conformance claim.
- Whether `unit` is the right UCUM code for the LOINC code (T-073, REUSE-MAP section 2d).

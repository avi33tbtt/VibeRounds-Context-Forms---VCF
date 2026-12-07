# FHIR versions (T-061)

Prototype. Synthetic data only. Not for clinical use.

**VCF targets FHIR R4 (4.0.1).** The fixtures, the SDC profile (SDC IG 4.0.0, F-016) and the context resolver (`src/runtime/context.js`) are written and tested against R4 only. R4B and R5 are **not tested**. The resolver does not branch on a FHIR version: it reads a small set of elements and ignores the rest.

## What the resolver reads

| Resource | Elements read | Used for |
| --- | --- | --- |
| `Bundle` | `resourceType`, `entry[].resource` | container. Anything else (no `entry`, not a Bundle) gives `insufficient-context`, never an error |
| `Patient` | `id`, `gender`, `birthDate` | the one patient; age at `asOf` |
| `Condition` | `id`, `subject.reference`, `clinicalStatus.coding` (system `condition-clinical`), `verificationStatus.coding` (system `condition-ver-status`), `code.coding`, `onsetDateTime` else `recordedDate` | active conditions and their SNOMED trigger set |
| `Observation` | `id`, `status`, `subject.reference`, `code.coding` (every coding), `effectiveDateTime` / `effectiveInstant` / `effectivePeriod` / `issued`, `valueQuantity`, `valueInteger`, `valueString`/`valueBoolean`/`valueCodeableConcept` (presence only), `component[].code` and `component[].valueQuantity` | latest value and date per concept |
| `QuestionnaireResponse` | `id`, `status`, `subject.reference`, `questionnaire`, `authored` | forms already completed |

**Not read** (so not handled): `Condition.abatement[x]`, `Condition.category`, `Observation.category`, `Observation.interpretation`, `Observation.referenceRange`, `Observation.dataAbsentReason`, `Observation.hasMember`, `MedicationStatement` and `MedicationRequest`, `Encounter`, and any `contained` resources or `Reference.reference` that points to one.

## Decisions that follow from the element list

- Conditions are active only if `clinicalStatus` is `active`, `recurrence` or `relapse` **and** `verificationStatus` is absent or `confirmed` (F-027). The sibling analytics importers do not filter on status (REUSE-MAP 2c); VCF must.
- Observations are registered under **every** supported coding, and `component[]` values are lifted, because real EMRs send blood pressure as a panel. The analytics importers read only `coding[0]` and top-level values, so an Observation VCF **extracts** (T-073) must still follow REUSE-MAP 2d: main code first, separate Observations for systolic and diastolic.
- Subject references are accepted as `Patient/<id>`, `urn:uuid:<id>` or an absolute URL ending in `/Patient/<id>`. Anything else is excluded as `no-subject`.

## R4B and R5: status

I tried to confirm from the HL7 comparison pages that the elements above are unchanged in R4B and R5. The pages found were data-type level comparisons and **did not show** the Condition, Observation, QuestionnaireResponse or Bundle differences, so **nothing here is verified**. What is believed (from memory of the specification, not checked):

- R4B is close to R4 for these resources.
- R5 keeps the same element names for the elements in the table above.

**Before claiming R4B or R5 support (backlog):** read the "differences from R4" tables for `Condition`, `Observation`, `QuestionnaireResponse` and `Patient` on the R4B and R5 pages and confirm each row of the table above; then run the six fixtures, converted to that version, through `resolveContext` and compare. Until then, treat anything other than R4 as unsupported (`docs/EMR-INTEGRATION.md`, T-075, should say so).

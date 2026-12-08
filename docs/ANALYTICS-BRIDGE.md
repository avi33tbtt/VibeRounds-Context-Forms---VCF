# Analytics bridge (T-081)

> **PROTOTYPE. Synthetic data only. Not for clinical use.**

How the two sibling analytics apps consume the Bundle that VCF extracts ([`EXTRACT.md`](EXTRACT.md)). Read from their source on 2026-12-08: case app `0e569a3`, cohort app `7533914`. Neither app was started and no database import was run; no sibling repo was changed.

## What VCF hands over

A `collection` Bundle holding **Observations only**: LOINC code first, top-level `valueQuantity`, `effectiveDateTime`, `subject.reference` as `Patient/<id>`. Get it from the Fill page (**Download Observations**), `POST /extract`, or the `src/runtime/extract.js` command line.

## Both apps

- Import route: `POST /api/import-fhir` with `{ batchId, bundle }`.
- Each batch has its own tables (`fhir_patient_<batch>`, `fhir_observation_<batch>`, ...).
- Rows are upserted by resource id, so importing the same Bundle again into the same batch updates the rows and does not duplicate them.
- Only `code.coding[0]` and top-level values are read; `QuestionnaireResponse` is ignored ([`REUSE-MAP.md`](REUSE-MAP.md) section 2).

> **Import into the batch that already holds the patient.** The VCF Bundle has no `Patient` resource. In a new or different batch the values are stored but have no patient row beside them, so patient-based views will not show them. Use the same batch name as the patient's record.

## Differences

| | Case app | Cohort app |
| --- | --- | --- |
| Import password (`x-import-password`; `IMPORT_PASSWORD` must be set on the server) | required | required |
| `attested: true` in the body (data-use statement) | required | not checked |
| Batch name | after cleaning, letters, digits and underscore, at most 30 characters | cleaned; no length check in the route |
| Mapping code | `mapResource` in `server.js` | inline in the route |

Both apps also have their own sign-in gate, which applies according to their configuration.

## Steps

1. Import the patient's record (with the `Patient`) into a batch.
2. Fill the form in VCF and download the Observations.
3. Import that file into the **same** batch, through the app's import screen or the route above.
4. Check the patient's values. A walk-through for HbA1c is in [`DM2-WALKTHROUGH.md`](DM2-WALKTHROUGH.md).

## Known edge

Observation ids are derived from the response content, not from the `subject` passed alongside it. Running one response file (with no `subject` of its own) for two patients gives the same ids, so importing both into one batch would overwrite the first. Use one response per patient.

## Patch proposal

**None needed.** The extracted Observations fit what both importers read, and the batch rule above is a matter of use. `src/bridge/roundtrip.js` covers the mapping code only, not the routes, the gates or the database.

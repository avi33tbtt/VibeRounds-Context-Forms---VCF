# Connecting a FHIR EMR (T-075)

> **PROTOTYPE. Synthetic data only. Not for clinical use. No patient data, ever.**
> Do not connect VCF to an EMR that holds real patients. Use a sandbox with synthetic records.

VCF never writes to an EMR and never reads from one. The EMR (or a person) sends data to VCF; VCF answers with suggestions and files. Nothing here has been tried against a real EMR or a CDS Hooks sandbox. Routes and error codes are in [`API.md`](API.md).

## Before you start

- Start the server: `node src/server/app.js` (loopback, port 8080).
- **Without `--demo`, only released forms and reviewed relations from installed connectome slices are used.** The repository ships draft slices only, so a default start suggests nothing. Use `--demo` to try it (every suggestion is labelled DEMO), or install reviewed slices written in the Marketplace (`slices/installed.json`). Without an install list there are no suggestions, and `/health` says `no-install-list`.
- The server has **no authentication and no TLS**. `--host` accepts a non-loopback address for the read routes, including the POST routes that take patient bundles. Do not do that outside an isolated test network.

## Two ways to connect

### A. Send a Bundle (any client)

| Step | Call | EMR side |
| --- | --- | --- |
| 1 | `POST /suggest` | Send a Bundle with the `Patient`, `Condition`, `Observation` and `QuestionnaireResponse` resources of **one** patient. |
| 2 | `GET /forms/:id/questionnaire?version=N` | Get the SDC Questionnaire, to render it yourself or keep a copy. |
| 3 | `POST /prefill?formId=ID` | Optional. Send the same Bundle to get proposed values with their date and age. |
| 4 | (your renderer, or `/ui/fill.html`) | Produce a completed `QuestionnaireResponse`. |
| 5 | `POST /extract?formId=ID&subject=Patient/ID` | Get a `collection` Bundle of Observations. |
| 6 | (not done by VCF) | If you want them in the EMR, your own code or process imports them. A `collection` Bundle is not a transaction. |

- **Send complete data.** `/suggest` does not follow or check paging links. A missing Observation looks "not on file" and can produce a suggestion that should not appear.
- Include earlier `QuestionnaireResponse`s, or a form already completed can be suggested again.
- Bodies are limited to 1,000,000 bytes.

### B. CDS Hooks `patient-view`

Read `extension["com.viberounds.recommendation"].kind` on each card: `form` cards have links, `pathway` cards have none.

Register `GET /cds-services`; the services are `vcf-form-suggestions` (`patient-view`) and `vcf-form-suggestions-encounter-start` (`encounter-start`, needs `context.encounterId`). The client must send `conditions`, `observations` and `responses` as complete search Bundles in `prefetch` (otherwise 412). Cards only link to the form page and the Questionnaire. See the CDS Hooks section of [`API.md`](API.md) and the sample `fixtures/cds/fever-patient-view.json`.

An EHR that calls from a browser (no CORS headers), requires HTTPS, or requires its JWT to be checked cannot use this service as it is. A server-side proxy would have to add those, and VCF does not provide one.

## What the EMR data must look like

| Need | Otherwise |
| --- | --- |
| Diagnoses coded in **SNOMED CT** | A Condition with only another code (including ICD) gives "insufficient context", never a guess (F-023). |
| Conditions `active`, `recurrence` or `relapse`, and unverified-status absent or `confirmed` | Not used as a trigger (F-027). |
| Observations coded in a supported system, with a UCUM unit equal to the form's unit for prefill | Not prefilled; no unit conversion. |
| Subject as `Patient/<id>`, `urn:uuid:<id>` or an absolute `.../Patient/<id>` | The resource is excluded. |

The exact elements read are listed in [`FHIR-VERSIONS.md`](FHIR-VERSIONS.md).

## FHIR version caveats

- **FHIR R4 (4.0.1) only.** R4B and R5 are not tested and not verified; treat them as unsupported.
- `Condition` abatement, medications, encounters and `contained` resources are not read.

## SDC caveats

- Forms target **SDC 4.0.0 (STU 4)**. VCF writes `observationExtract` as `valueBoolean`, which SDC 3.0.0 also uses.
- The validator checks VCF's own subset. No official FHIR or SDC validator has been run, so this is **not a conformance claim**. See [`SDC-NOTES.md`](SDC-NOTES.md).
- Your renderer may ignore VCF's `urn:vcf:extension:item-kind` extension.
- Prefill is not `$populate` and extraction is not `$extract` ([`PREFILL.md`](PREFILL.md), [`EXTRACT.md`](EXTRACT.md)).

## Not supported

- Writing to the EMR, or reading from its FHIR server.
- SMART on FHIR launch, OAuth, user identity or any access control.
- Hooks other than `patient-view` and `encounter-start`; card suggestions and actions.
- FHIR operations (`$populate`, `$extract`, adaptive forms) and being a FHIR server.
- Expressions (`calculatedExpression`, FHIRPath, CQL), external ValueSets, repeating items.
- Medication or abnormal-result triggers, and sequencing of several forms (`next-form` is stored only).
- Extraction of coded, text, date or boolean answers into Observations.
- Real terminology content: the shipped codes are a small demo subset ([`TERMINOLOGY.md`](TERMINOLOGY.md)).

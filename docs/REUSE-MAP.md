# Reuse map (T-002)

What VCF can take from the sibling repos, and how. Written by reading the files, not by running the apps.
Prototype. Synthetic data only. Not for clinical use. All source content is **demo / unreviewed**.

Decision key: **COPY** = copy into `vendor/` (T-003) with provenance. **ADAPT** = write new code, borrowing the idea or a small table. **REFERENCE** = read only. **SKIP** = not needed.

## 1. Sources read

| Repo | Commit read |
| --- | --- |
| VCC-FHIR: https://github.com/avi33tbtt/VibeRounds-Clinical-Connectome-VCC-FHIR | `f8448fcbd193cc2959c390944b6f0dc813c1cebf` |
| Case app: https://github.com/avi33tbtt/VibeRounds-Case-Based-Clinical-Analytics-App | `0e569a3583076780a97e4285c6f6329d71491538` |
| Cohort app: https://github.com/avi33tbtt/VibeRounds-Clinical-Analytics-App | `7533914d0cb33e2e4125653257c15aa42a1bb148` |
| EMR Enhancer: https://github.com/avi33tbtt/Vibe-Rounds---EMR-Enhancer-App | `e7ef5b38a8be08759c767269bce263b2bc39c800` |
| CCIS: https://github.com/avi33tbtt/Vibe-Rounds---CCIS | `ccd34f0246d78b9c29ac47b78e220edfe6bb6b44` |
| Studio: https://github.com/avi33tbtt/Vibe-Rounds---Clinical-Intelligence-Studio | `c5b7ef35296836a5770675fef6ef636a788828ad` |

**Not read in this task:** the Marketplace repo. The plan marks it "later (Phase 9)". Its index/checksum layout is taken second-hand from VCC-FHIR's own reuse map (Marketplace commit `1abc93115f622410cd859914cf70f96ad7f09650`) and must be re-read in T-090/T-091 before anything is built on it.

**Read depth, stated honestly:** the case app importer (`import-core.js`, `server.js` `mapResource` and the import route) was read in full for the parts below. The cohort app importer was read for Patient, Condition, Observation and medication; Encounter, Procedure, Immunization and AllergyIntolerance in the cohort app were only checked by search (same column lists as the case app). The CCIS and Studio repos are large (916 and 518 files) and were skimmed by file header, not read end to end.

## 2. The importer input shape (fixes the extraction target for T-073 and T-080)

> PLAN.md T-002 says this fixes the target "in T-074". T-073 is the Extract task (T-074 is CDS Hooks), so this map treats T-073 as meant.

### 2a. Where the mapping really lives

`import-core.js` (case app) **only parses**: JSON, NDJSON and Synthea CSV into a Bundle, array or single resource. It does not map FHIR elements to anything.

The element mapping is in **`server.js`**: function `mapResource(resource, resourceId, jsonContent, batchId)` in the case app (exported, but `server.js` loads Express and `pg` when required), and the same logic written inline in the `POST /api/import-fhir` route of the cohort app (not exported). Both write to Postgres tables. So "the vendored importer" in T-080 is not a ready-made module. See open question Q1.

### 2b. Accepted container shapes (both apps)

A Bundle with an `entry` array, a bare array of resources, or one resource (wrapped into a Bundle). Entries without `resource.resourceType` are skipped. A resource without `id` gets a generated `unknown_...` id. Resource types the apps do not store (for example `QuestionnaireResponse`, `Questionnaire`) are **silently ignored**, not an error.

### 2c. Elements actually read (case app `mapResource`; cohort app matches for the four types checked)

| Resource | Elements read | Notes that affect VCF |
| --- | --- | --- |
| `Patient` | `id`, `gender`, `birthDate`, `address[0]` | Date reduced to `YYYY-MM-DD`. |
| `Condition` | `subject.reference` (or `patient.reference`), `code.coding[0].code` and `.system`, `onsetDateTime` else `recordedDate` | **Only `coding[0]`.** `clinicalStatus` and `verificationStatus` are **not** read: the importer does not filter active vs resolved. VCF's context resolver (T-061) must do that itself. |
| `Observation` | `subject.reference`, `code.coding[0].code` and `.system`, value = `valueQuantity.value` else `valueInteger` else `valueString` (turned into a number, else null), `valueQuantity.unit`, date = `effectiveDateTime` else `issued` | **Only `coding[0]`. Only top-level values: `component[]` is ignored.** Unit read from `valueQuantity.unit` (not `.code`). `status` and `category` are not read. |
| `MedicationStatement`, `MedicationRequest` | `subject.reference`, `medicationCodeableConcept.coding[0].code`, `effectiveDateTime` else `authoredOn` | `medicationReference` is not resolved here. (The cohort app's HAPI fetcher folds the Medication in before import.) |
| `Encounter` | `class.code`, `period.start`, `period.end` | Not needed for v1 forms. |
| `Procedure` | `code.coding[0].code`, `performedDateTime` else `performedPeriod.start` | |
| `Immunization` | `vaccineCode.coding[0].code`, `occurrenceDateTime` else `occurrenceString` | |
| `AllergyIntolerance` | `code.coding[0].display` or `code.text`, first reaction display and severity | |
| `Organization` | `name`, `address[0]`, `telecom[0].value` | |

Patient link: `subject.reference` (or `patient.reference`) with a leading `urn:uuid:` or `Patient/` removed. Anything else becomes `'unknown'`.
Dates: anything starting `YYYY`, `YYYY-MM` or `YYYY-MM-DD` is accepted; time-of-day is kept if present.

### 2d. What this means for the extraction target (T-073)

These are findings, not decisions. T-073 decides.

1. **Put the main code first.** Only `code.coding[0]` is read, so an extracted Observation must carry the LOINC coding as the first entry.
2. **Blood pressure must be extracted as separate Observations.** A BP panel (85354-9) with `component[]` would import with a null value. The BP form should yield one Observation for 8480-6 and one for 8462-4, each with a top-level `valueQuantity`. A panel Observation may be added on top (it will import as a value-less row).
3. **Unit string.** The importer stores `valueQuantity.unit`. The case app's `lab-ranges.js` keys ranges by UCUM-style codes: `4548-4` is `%`, `8480-6` and `8462-4` are `mm[Hg]`, `8310-5` is `Cel`. If an Observation carries `unit: "°C"`, a range lookup for `Cel` would not match. Write `unit` as the UCUM code (and also `system` and `code` for valid FHIR) and test it in T-073/T-080.
4. **Always emit `effectiveDateTime`** and `subject.reference` as `Patient/<id>`, plus a stable `id`.
5. **The extracted Bundle never contains a `QuestionnaireResponse` the apps would use.** They ignore it. Only the extracted Observations count.
6. **Import API gates (not VCF's job, but T-080 and docs must know):** `POST /api/import-fhir` needs a `batchId` and an import password in both apps, plus `attested: true` (de-identified, approved data only) in the case app (corrected in T-081, see `ANALYTICS-BRIDGE.md`). T-080 therefore tests the mapping function directly, not the HTTP route.

### 2e. Demo concept coverage in the sibling apps (seed only, none verified)

| VCF demo concept | Found in sibling files | Where |
| --- | --- | --- |
| Type 2 diabetes | SNOMED `44054006`; ICD-10 `E11` (pattern `E11%`) | case `terminology.js`; cohort `disease-modules/dm2.json` |
| Hypertension | SNOMED `38341003`; ICD-10 `I10`, `I11`, `I12`, `I13`, `I15`, `I16` | same |
| HbA1c | LOINC `4548-4`, unit `%` | cohort `dm2.json`; case `lab-ranges.js` |
| Systolic / diastolic BP | LOINC `8480-6`, `8462-4`, unit `mm[Hg]` | cohort `htn.json`; case `lab-ranges.js` |
| Body temperature | LOINC `8310-5`, unit `Cel` | case `lab-ranges.js` only |
| Fever | **not found** in any sibling file | T-020 must source and verify it |
| BP panel `85354-9` | **not found** in any sibling file | T-020 must source and verify it |

Every code above stays "unverified" until T-020 checks it against its source.

## 3. File-by-file decisions

### 3a. Case app (`VibeRounds-Case-Based-Clinical-Analytics-App`, `0e569a3`)

| File | Lines | What it does | Decision | Notes |
| --- | --- | --- | --- | --- |
| `import-core.js` | 341 | Pure parsing: `detectKind`, `parseJsonText`, `toEntries`, `summarize`, streaming NDJSON. Browser and Node. | **COPY** (T-003) | Use `parseJsonText` and `toEntries` in T-061 to accept Bundle, array or single resource. The streaming and CSV parts are not needed. Same file already vendored by VCC-FHIR (sha256 `f57c470f33124ae2`). |
| `server.js` (`mapResource`, `stripRef`, `safeDate`, `safeTs`, `safeNum`, `cleanStr`) | about 60 relevant lines of 738 | The real FHIR-element mapping (section 2). | **REFERENCE** now; see Q1 for T-080 | Cannot be vendored whole (Express, `pg`, gated routes). |
| `lab-ranges.js` | 411 | Reference ranges keyed by (LOINC, unit), `resolveRange`, unit-mismatch guard. | **SKIP** for v1 | VCF's `when` grammar takes explicit thresholds from the reviewed relationship. The ranges are flagged unreviewed in the source. Used only as a **reference** for unit codes (section 2d.3). |
| `terminology.js` | 336 | Demo dictionaries and 38 demo relations. | **REFERENCE** | Seed list for the T-020 demo subset (section 2e). Its relations have no evidence and must **never** become VCF relationships. They would at most enter as `proposed`, `origin: import` (and only if the owner asks). Co-occurrence is not a relationship (plan §3). |
| `patient-graph.js`, `patient-graph-view.js` | 139 / 298 | Per-patient graph data and canvas viewer. | **SKIP** | Visual graph is in the backlog. |
| `case-catalog.js`, `case-analytics.js`, `cases.js` | n/a | Analytics catalogue and saved case sets (Postgres). | **SKIP** | VCF feeds data in; it does not rebuild analytics. |
| `synthetic.js`, `demo-pack.js` | n/a | Synthetic FHIR Bundle generator and DM2/HTN demo pack. | **REFERENCE** | Look at them in T-060 before hand-writing fixtures: they may already give valid R4 Bundles. Not opened in this task. |

### 3b. Cohort app (`VibeRounds-Clinical-Analytics-App`, `7533914`)

| File | Lines | What it does | Decision | Notes |
| --- | --- | --- | --- | --- |
| `server.js` (inline import route) | n/a | Same element mapping as case app, inline. | **REFERENCE** | Confirms section 2. Target for the second half of T-080. |
| `disease-modules/dm2.json`, `htn.json`, `dm2-htn.json` | 83 / 73 / 16 | Schema `vibe-rounds-disease-module/1`: condition codes (SNOMED and ICD-10), labs (LOINC and unit), drug classes. `status: demo`. | **REFERENCE** | Best source of paired SNOMED + ICD-10 codes for the trigger-equivalence table (T-021). Codes unverified. |
| `knowledge.js`, `terminology.js`, `lab-ranges.js` (copies) | 1785 / 330 / 411 | Monolith and duplicates of case app files. | **SKIP** | Case app copies are the superset. |
| `pathways.js`, `disease-module.js` | 585 / 897 | Pathway mining and SQL builders. | **SKIP** | Database oriented. |

### 3c. VCC-FHIR (`f8448fc`)

| File | Lines | What it does | Decision | Notes |
| --- | --- | --- | --- | --- |
| `scripts/vendor-copy.js` | 49 | Copies chosen files into `vendor/` with a provenance header and writes `vendor/PROVENANCE.json`. | **ADAPT** (T-003) | Change the repo table and file list; keep the header format and the "never edit vendored files" rule. |
| `vendor/verify.js` | 100 | Checks every vendored file against its recorded sha256. | **ADAPT** (T-003) | Gives T-003 its selftest. |
| `src/signals/rule-schema.js` (grammar part) | 371 | Closed `when`-style grammar: leaves `present`, `absent`, `value`, `age`, `recency`; combinators `all`, `any`, `not`; refuses free-form keys (`expr`, `script`, `cql`, `fhirpath`, ...); limits on depth and size. | **ADAPT** (T-013) | Not vendored: it depends on VCC's `connectome/schema.js` helper kit and VCC's format strings, and a vendored file cannot be edited. VCF needs one extra leaf, **form completed within window**, which VCC does not have. |
| `src/signals/rule-schema.js` (`ORDER_WORDS`, `findOrderWording`) | within the file | Word list that turns information into an instruction (order, prescribe, start, stop, must, should, ...). | **ADAPT** (T-063) | Reuse the idea and list for the "no order-like verbs" check. |
| `src/connectome/schema.js` (review rules) | 427 | Edge class rules: reviewed needs reviewer, at least one evidence entry and non-empty context; other classes cannot carry `reviewedBy`. | **ADAPT** (T-012) | Same rules as plan §3 and §7 T-012. VCF origins are `human`, `llm`, `import`; VCC's are `human-authored`, `marketplace-package`. |
| `src/marketplace/reader.js` | 275 | Reads a Marketplace folder and verifies sha256 and length of every file; fails closed. | **REFERENCE** now, **COPY** at T-091 | Needed to verify VCF's Marketplace-shaped export. |
| `src/terminology/loinc.js`, `terminology/loinc-demo.json` | n/a | LOINC demo loader and subset. | **REFERENCE** (T-020) | Check its LOINC demo content before writing VCF's own. |
| `docs/CONTRACTS.md`, `docs/schemas/*.json` | n/a | Contract and JSON Schema layout with generator `scripts/gen-schemas.js`. | **REFERENCE** (T-010) | Same documentation pattern. |
| Everything else (connectome, structural edges, package nodes, server stub) | n/a | VCC-specific graph. | **SKIP** | |

### 3d. EMR Enhancer (`Vibe-Rounds---EMR-Enhancer-App`, `e7ef5b3`) — read-only reference

| File | Lines | What it does | Decision | Notes |
| --- | --- | --- | --- | --- |
| `sdc.js` | 120 | Pure, browser + Node. `sdcToSet` (Questionnaire to internal set), `buildQuestionnaire` (deterministic Questionnaire), `buildQR` (QuestionnaireResponse), UCUM unit map `UC`, `qty`, item-type maps. Writes unit as the core `questionnaire-unit` extension and answer as `valueQuantity`. | **ADAPT** (T-030, T-036, T-073) | Most relevant file found. Borrow: the type maps, the UCUM map and the "same input gives same output" approach. Not usable as-is: it writes no `enableWhen`, no SDC profile in `meta.profile`, no item `code` unless the app supplies verified bindings, a `urn:emr-enhancer:` url, and a hard-coded `status: in-progress` response. It also says in its own `LIMITS` that `enableWhen` and calculated expressions are not written, which VCF needs for `enableWhen`. |
| `questionnaire-import.js` | 88 | Questionnaire to element-set draft; drops every imported code and counts them as unverified. | **REFERENCE** | Opposite policy to VCF (VCF keeps item codes). Useful as a model of "refuse, do not silently cut". |
| `bundle-import.js` | 157 | FHIR Bundle to reviewable **proposals**; nothing written; blockers for missing time, unsupported value, more than one patient. | **REFERENCE** (T-061) | Good model for context-resolution edge cases: missing time, date-only time, several patients. |
| `contracts/*.schema.json` (13 files), `shared/clinical-elements.json` | n/a | Element, terminology-binding, context-envelope schemas; fixed code catalogue (RxNorm, LOINC, SNOMED) with a `confirmed` flag. | **REFERENCE** (T-010, T-020) | The `confirmed` idea fits VCF's "unverified demo code" rule. |
| `composed-form.js`, `pathway-form.js`, `sets.js`, `db.js`, `auth.js`, rest | n/a | Pathway layout, versioned sets in Postgres, auth. | **SKIP** | Different product (EMR side, Postgres). The versioned-set rule ("a published version never changes") matches F-006/T-040 and needs no code. |

### 3e. CCIS (`Vibe-Rounds---CCIS`, `ccd34f0`) — read-only reference

| File | What it does | Decision | Notes |
| --- | --- | --- | --- |
| `DECISIONS.md` | D-004 pure core modules, D-007 three-valued results (unknown never becomes false), D-014 "not documented" is not "not performed". | **REFERENCE** | Supports VCF's "unknown concept gives insufficient context" rule (T-062). |
| `ccis-validator-*.js`, `ccis-draft.js` | Validators and the governed AI-draft gate (draft only, same validators as human output). | **REFERENCE** (T-100) | Same boundary as plan §3 "LLM boundary". |
| `ccis-app-form.js`, `ccis-bind.js`, rest (about 900 files) | CCIS contextual-element form model and binder. These are CCIS elements, **not** FHIR SDC Questionnaires. | **SKIP** | Names overlap ("form", "contextual element") but the artefact is different. No SDC code was found in CCIS by file name. |

### 3f. Studio (`Vibe-Rounds---Clinical-Intelligence-Studio`, `c5b7ef3`) — read-only reference

| File | What it does | Decision | Notes |
| --- | --- | --- | --- |
| `docs/PUBLISH-TO-MARKETPLACE.md` | Studio builds files; publishing is a pull request after review; `studio-market-files/1` one-file download; Marketplace `merge-market.js` and `check-market.js` scripts. | **REFERENCE** (T-090, T-091) | Publishing convention to match. The Studio never publishes by itself. |
| `DECISIONS.md` | Same table format as CCIS (`Date / Task / Decision / Why`, max 3 rows per task). | **REFERENCE** | VCF keeps its own `F-nnn` list. |
| `docs/PACKAGE-DESIGN.md`, `TERMINOLOGY-DESIGN.md`, `RULE-PACK-DESIGN.md`, `design/*.css` | Design docs and tokens. | **REFERENCE** | Read when T-053 and T-034 start. Not read in this task. |

## 4. Files T-003 should vendor

Recommendation (T-003 confirms):

| Source | Vendor path | Why |
| --- | --- | --- |
| case `import-core.js` | `vendor/case-app/import-core.js` | Bundle/array/single-resource parsing for T-061 and T-080. |
| case `server.js` lines 225-241 and 258-287 (snippet) | `vendor/case-app/map-resource.snippet.js` | The real element mapping (`mapResource` and its helpers) for T-080. Q1 decided: option (a), F-045. |
| cohort `server.js` lines 20-36 and 801-811 (snippet) | `vendor/cohort-app/observation-case.snippet.js` | The cohort app's inline Observation mapping and helpers, for T-080b (F-046). |

Plus, **adapted** into VCF's own `scripts/` (not vendored): `vendor-copy.js` and `verify.js`.

Not vendored: `lab-ranges.js`, `patient-graph-view.js` (no use in v1). The mapping function: Q1 decided on 2026-12-08, option (a) (snippet with sha256), F-045.

## 5. Open questions (answered by later tasks, not guessed here)

- **Q1 (affects T-003 and T-080).** T-080 says "parsed by the vendored importer, importer unchanged". The mapping is `mapResource` in `server.js`, which cannot be required without Express and `pg`. Options: (a) vendor only the `mapResource` and helper lines as an extracted snippet, with provenance and sha256 of the snippet, (b) write a VCF test double that mirrors the table in section 2c and check it against the source with a comment-pinned commit, (c) run the real route against a throwaway Postgres. Recommend (a), but it changes how T-003 and T-080 are worded, so the owner decides.
- **Q2 (affects T-073).** Which unit string goes in `valueQuantity.unit`: the UCUM code (matches `lab-ranges.js`) or the human display. Section 2d.3 recommends the UCUM code.
- **Q3 (affects T-032, T-073).** Should the BP form also emit a 85354-9 panel Observation, given the importer ignores `component[]`? Recommend separate Observations only in v1.
- **Q4 (affects T-060).** Do `synthetic.js` and `demo-pack.js` in the case app already give usable R4 fixtures? Open them in T-060.
- **Q5 (affects T-090 and T-091).** Re-read the Marketplace repo at its current commit; this task did not.

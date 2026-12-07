# VCF: VibeRounds Context Forms — PLAN & TRACKER

> **This file is the tracker.** Claude reads it, does the next task, ticks it, and hands back a zip. Prototype. Synthetic data only. Not for clinical use. No patient data, ever.

Working name: **VCF** (Context Forms). Rename freely; the `vcf/` prefix in contract formats follows the name.

---

## 0. HOW TO USE THIS FILE (instructions for Claude, and for you)

**You (Avi) say:** `do next` (or `run tests`, or `do task T-012`)

**Claude must, every session, in this order:**

1. **Clone first.** Clone this repo and every repo in §2 marked "needed now" (shallow: `git clone --depth 1 <url>`). If a clone fails, say so and stop; do not guess file contents.
2. **Read this file**, then `DECISIONS.md` and `CHANGES.md` (if present).
3. **Pick the next task:** the first unticked task in the **Fast-track order (§7A)**, or if §7A is empty, the first unticked task in §7 (or the one you named). Do only that task.
4. **Size check.** Each task is `S` (small) or `M` (medium). Never do more than `M` in one session. If it turns out bigger, split it (`T-012a`, `T-012b`), tick nothing, deliver only what is finished, and tell you.
5. **Do the work** under the rules in §4.
6. **Run the task's own check** (the "Done when" line). Report pass/fail honestly. Do not tick a task whose check failed.
7. **Update this file:** tick `[x]`, add a line under §8 Log, add any new decision to §6 and `DECISIONS.md`.
8. **Deliver a zip of only the changed/new files** (paths relative to repo root, including this PLAN.md), then **ask: "Run tests, or do next?"**
9. Stop. Do not start the next task unasked.

**You then:** unzip over the repo root, commit, push, and reply `do next` or `run tests`.

**If limits are tight:** reply `do next small` and Claude picks the next `S` task.

---

## 1. GOAL

A small application with two jobs:

1. **Create contextual elements as FHIR SDC forms.** A contextual element is a **terminology concept** (SNOMED CT, LOINC, RxNorm) and/or a **small FHIR SDC Questionnaire** whose items are bound to those concepts.
2. **Map clinical relationships between them.** "Fever → suggests → Body temperature form." "Type 2 diabetes → suggests → HbA1c form." Each relationship is explicit, human-reviewed, versioned and explainable.

Then the clinical context in a FHIR EMR can trigger the smallest relevant form, and the data captured flows (as FHIR) into the existing analytics apps.

```
FHIR EMR context  →  Relationship resolver  →  suggested SDC form(s)  →  fill / prefill
(Condition, Obs…)    (reviewed relationships    (small Questionnaire)     ↓
                      only, deterministic)                          QuestionnaireResponse
                                                                         ↓ extract
                                              analytics apps  ←  FHIR Bundle (Observation…)
```

**Scope line (decided by owner, 2026-12-07):** forms + relationships + SDC enablement is enough. Analytics, cohort views, patient graph and the Marketplace already exist in sibling repos; VCF feeds them, it does not rebuild them.

**Not goals:** a new analytics engine; a full EHR; writing to the EMR (v1 returns suggestions and files, it never writes); AI-decided clinical relationships; full SDC server conformance in v1.

---

## 2. REPOSITORIES

### 2a. What exists today (checked from the public repos on 2026-12-07)

| Repo | State | What VCF takes from it |
| --- | --- | --- |
| `VibeRounds-Clinical-Connectome-VCC-FHIR` | **Scaffold + foundations.** Done: contracts (concept/edge/signal-rule), edge class rules, Marketplace reader, package nodes. **Not built:** terminology loaders, FHIR extraction, resolver, signal engine, API, explorer UI (only a deploy stub). | Contract and review-state patterns, `when` condition grammar, immutable-release rule, vendoring script. Ideas, not runtime. |
| `Vibe-Rounds---Marketplace` | Store in `ccis-market/1` format: 28 CCIS entries plus FHIR case/cohort packages, all draft and synthetic. No form artefact type. | Index/checksum layout for later publishing. |
| `VibeRounds-Case-Based-Clinical-Analytics-App` and `VibeRounds-Clinical-Analytics-App` | Working apps with FHIR import (per your tracker notes). | The target consumers: VCF's extracted Bundle must import cleanly. |
| `Vibe-Rounds---CCIS`, `---Clinical-Intelligence-Studio`, `---EMR-Enhancer-App` | Not re-read for this plan. | Read in T-002 before anything is copied. |

**Honest gap:** the thing nobody has built yet is the middle: **concept-bound SDC form authoring, relationship authoring/review, and the suggestion runtime.** That is all of VCF. Everything else is reuse.

### 2b. Repo table

| Repo | Role | Needed |
| --- | --- | --- |
| this repo (new, name your choice) | Output goes here | always |
| https://github.com/avi33tbtt/VibeRounds-Clinical-Connectome-VCC-FHIR | Contracts, grammar, vendor script, review-state ideas | now |
| https://github.com/avi33tbtt/VibeRounds-Case-Based-Clinical-Analytics-App | FHIR import (`import-core.js`), patient graph; consumer | now |
| https://github.com/avi33tbtt/VibeRounds-Clinical-Analytics-App | Cohort FHIR import; consumer | now |
| https://github.com/avi33tbtt/Vibe-Rounds---Marketplace | Index/checksum layout; later publish target | later (Phase 9) |
| https://github.com/avi33tbtt/Vibe-Rounds---Clinical-Intelligence-Studio | Publishing conventions, `DECISIONS.md` | read-only reference |
| https://github.com/avi33tbtt/Vibe-Rounds---CCIS | Native format | read-only reference |
| https://github.com/avi33tbtt/Vibe-Rounds---EMR-Enhancer-App | EMR-side pathway/form ideas | read-only reference |

**Claude: copy ideas and small modules; never edit other repos. A reused file is copied into `vendor/` with a header giving source repo, path and commit (same as VCC-FHIR V-009).**

---

## 3. ARCHITECTURE (proposed, confirm in T-002)

- **Stack:** Node ≥ 18, plain JavaScript (CommonJS), no framework, no database in v1. Every module has `--selftest`; `npm test` runs them all. Static HTML UI served by a tiny Node server. Same style as the sibling apps.
- **Storage v1:** versioned JSON files. Drafts in `forms/drafts/`, `relationships/drafts/`; released content in `released/<id>/<version>.json`. **A released file never changes; a change is a new version.**
- **Folders:** `src/terminology/`, `src/forms/` (builder, validator), `src/relationships/`, `src/runtime/` (context, suggest, prefill, extract), `src/server/`, `ui/`, `fixtures/`, `mappings/`, `docs/`, `vendor/`.

### The three objects

| Object | What it is | Contract |
| --- | --- | --- |
| **Concept** | A coded term. Trigger side of a relationship. | `vcf/concept/1` |
| **Form** | A **valid FHIR SDC Questionnaire** wrapped with governance metadata. Items carry codes. Small by design (one clinical interaction). | `vcf/form/1` |
| **Relationship** | `concept(s) [+ conditions] → form`, with rationale, evidence, status. | `vcf/relationship/1` |

### Item coding rule (from your 2026-12-06 spec)

**SNOMED CT for diagnoses** (and everything else), LOINC for labs and measurements, RxNorm for drugs. **ICD is not used anywhere in VCF** (owner decision, 2026-12-07, F-023). Enforced by `mappings/item-kind-system.json` and the form validator. A relationship's trigger is still a **set of codes** (SNOMED CT, LOINC, RxNorm), not a single code, so one trigger can list several SNOMED concepts. A diagnosis an EMR sends only in a non-SNOMED code gives "insufficient context", never a guess.

### Relationship status (never mixed)

`draft` → `proposed` → `reviewed` → `retired`. **Only `reviewed` relationships may produce suggestions.** Origin is recorded: `human`, `llm`, or `import`. An `llm`-origin relationship can never be `reviewed` without a named human reviewer, evidence and context. **Co-occurrence of two concepts never creates a relationship.**

### Suggestion safety (non-negotiable)

Suggestions are read-only, deterministic and explainable: relationship id + version, matched inputs, missing inputs, evidence, review status. Wording is "consider / available", never an order. Unknown concepts give "insufficient context", never a guess. Draft relationships fire only in an explicit, labelled demo mode.

### LLM boundary

The LLM may **draft** forms and **propose** relationships. It never evaluates relationships at runtime, never marks anything reviewed, and every LLM output goes through the same validators as human output. LLM work is the last phase (10) so the product works without it.

### SDC scope in v1

Questionnaire with typed items, `code`, `answerOption`, `enableWhen`, `required`, units, identifiers/versions, and observation-based extraction. **Prefill** is a simple "same code in the Bundle" match and is *not* called `$populate`. No `calculatedExpression`/CQL in v1 (backlog). Exact SDC extension URLs are confirmed against the SDC IG inside T-011, not assumed.

### Licensing

LOINC: keep the notice in `NOTICE.md`. SNOMED CT: never commit a release; tiny demo subset plus a loader for your own licensed RF2. RxNorm: demo subset only. Renderer: in-house, no library (F-009); if LHC-Forms is ever adopted, its licence text must be checked first (not confirmed in T-035).

---

## 4. RULES FOR EVERY TASK

1. Synthetic data only. No real patient data.
2. Every new module gets a `--selftest` and is added to `npm test`.
3. Every JSON contract has a `"format": "vcf/<thing>/1"` field and a validator.
4. Hand-offs state exactly which files changed. Zip contains only those.
5. No silent scope growth. New ideas go to §9 Backlog.
6. No clinical validity claims. Demo content is labelled "draft / synthetic".
7. Prefer reuse (vendored with provenance) over rewriting.
8. Record non-obvious choices in `DECISIONS.md` (`F-001`, `F-002`, …).
9. A form is a valid SDC Questionnaire, not "JSON that resembles one". Preserve item codes, `linkId`s, answer definitions, `enableWhen`, identifiers and versions.
10. No secrets in the repo; any LLM key comes from an environment variable.

---

## 5. CONTRACTS TO DEFINE (Phase 1)

- `vcf/concept/1`: `{system, code, display, version, status}`; id = `system|code`.
- `vcf/form/1`: `{format, id, version, status, title, contextConcepts[], questionnaire, origin, provenance, createdBy, reviewedBy?, checksum}`; `questionnaire` is the SDC resource.
- `vcf/relationship/1`: `{format, id, version, status, origin, type, trigger{anyOf[system|code], when?}, form{id, version?}, context, rationale, evidence[], provenance, createdBy, reviewedBy?}`; `type` ∈ `suggests-form`, `next-form`.
- `vcf/package/1`: `{id, version, forms[], relationships[], checksum, status}`; the unit that is released.
- `vcf/suggestion/1`: result object `{formId, formVersion, relationshipId, relationshipVersion, matched[], missing[], evidence[], reviewState, text}`.

`when` grammar (closed, declarative, no code execution; copied from VCC-FHIR's signal-rule grammar): code present, code absent, value comparison, age range, recency window, **form completed within window** (suppresses duplicate suggestions).

---

## 6. DECISIONS LOG

(Claude appends here and in `DECISIONS.md`)

- F-001: Node/CommonJS, JSON-file storage, no DB in v1 (matches sibling apps).
- F-002: Scope is forms + relationships + SDC enablement only; analytics are consumed, never rebuilt.
- F-003: A contextual element is a coded concept and/or a small SDC form; a form is a real SDC Questionnaire.
- F-004: Only `reviewed` relationships suggest; suggestions are read-only; draft fires only in labelled demo mode.
- F-005: Triggers are code sets of supported systems. (Changed by F-023: ICD-10 is no longer a supported system; the "ICD-10 or SNOMED both match" part is withdrawn.)
- F-023 (T-020, owner change): diagnosis → SNOMED CT, not ICD. ICD-10 removed from the supported systems, item coding rule, demo content and examples; non-SNOMED diagnosis codes give "insufficient context". See DECISIONS.md.
- F-006: Other repos are never edited; reused code goes to `vendor/` with provenance.
- F-007: LLM drafts and proposes only; it is the last phase and never a runtime dependency.
- F-008: v1 writes nothing to the EMR; output is suggestions, a QuestionnaireResponse and an extracted Bundle file.
- F-009 (T-035): v1 uses a minimal in-house renderer for the F-018 item subset; no library is vendored. LHC-Forms was compared (52-62 MB, partial SDC, licence text not confirmed); revisit if forms outgrow the subset. See DECISIONS.md.
- F-011 to F-014 (T-010): system URIs and ICD-10 flavour; integer versions; status sets; closed contracts + canonical-JSON SHA-256 checksum + generated schemas. See DECISIONS.md. (F-009 and F-010 stay reserved for T-035 and T-100.)
- F-015 to F-018 (T-011): item-kind extension and mapping; SDC 4.0.0 on R4 with boolean observationExtract; units required on lab/measurement numerics; questionnaire.version = form version; v1 refusals. See DECISIONS.md.
- F-019 to F-021 (T-012): relationship context/evidence shapes from VCC-FHIR plus own checksum; llm-origin cannot self-review; suggestion gets `demo` flag and a mandatory DEMO label. See DECISIONS.md.
- F-022 (T-013): `when` grammar adapted from VCC-FHIR (not vendored) plus the `form-completed` leaf; always enforced on relationships. See DECISIONS.md.
- F-024 (T-050): relationship storage layout (working copies in `relationships/drafts/`, immutable `relationships/reviewed/<id>/<version>.json`, retire = new higher version), release gate `isReleasable`/`listReleasable`, interim append-only `relationships/audit.jsonl`. See DECISIONS.md.
- F-025 (T-053): package release in `src/release/package.js`; `released/packages/<id>/<version>.json`; all blockers reported together; only the latest version of a relationship can ship; package is a snapshot of immutable files. See DECISIONS.md.
- F-026 (T-060): fixtures are synthetic `collection` Bundles with one identifier-free Patient, written to the importers' read shape; "recent" is relative to a fixed `asOf`; "empty" is a Patient only. See DECISIONS.md.
- F-027 (T-061): `resolveContext` is pure with an injected `asOf`; active = clinicalStatus active/recurrence/relapse and not refuted/provisional/unconfirmed; SNOMED-only triggers (narrows F-005 further); observations registered under every supported coding with panel components lifted; only one patient's data; `excluded` list explains everything not used; R4 only. See DECISIONS.md.
- F-028 (T-062): `src/runtime/suggest.js` (`suggest`, `suggestForBundle`, `evaluateWhen`): relationships re-validated; only the latest version counts; only `reviewed` `suggests-form` fires (draft/proposed only with labelled demo); results report `suppressed`, `gaps` and `skipped`; `forms` is required; status `insufficient-context` when nothing fired and part of the record could not be read; no implicit suppression. See DECISIONS.md.
- F-029 (T-062): `when` is evaluated in three-valued logic (only true fires, unknown is a gap); leaf rules for present/absent, value, age, recency (observations only, UTC calendar days) and form-completed; matched/missing never overlap. See DECISIONS.md.
- F-030 (T-063): suggestion text moved to `src/runtime/explain.js` with a fixed "Recorded / Not on file / Consider the form ... (available)" template, a golden file, and a whole-word order-like check used in tests. See DECISIONS.md.
- F-031 (T-064): safety tests are a separate test-only module `src/runtime/safety.js` (exports nothing, no runtime behaviour); a status x demo-mode x fixture sweep, retired in every position, and mutation/aliasing checks on frozen inputs. See DECISIONS.md.
- F-032 (T-036): renderer is `ui/renderer.js` (browser-safe, tests in `src/render/render-check.js`); `ui/preview.html` is generated and sealed by a no-network CSP; response shape, hidden-item and required rules, enableWhen semantics. See DECISIONS.md.
- F-033 (T-070): the HTTP API (`src/server/app.js`) is a thin read-only layer: files read per request, `--demo` is a server-level switch, the clock is read only at the edge for the default `asOf`, `--allow-authoring` adds exactly two draft-only routes (no review/promote/release route), loopback-only with Host and Origin guards, no CORS. See DECISIONS.md.
- F-034 (T-071): prefill is a pure, narrow function: exact code match, numeric items only, exact unit match (no conversion), never rounds, ages returned (no cut-off), response always `in-progress`, every unfilled item explained. See DECISIONS.md.
- F-035 (T-072a): the Fill page gets prefill from the server through `POST /prefill?formId=ID` (body a Bundle); the T-071 result plus `demo`, `form`, `asOf`; the form is looked up before the body is read; clock read only at the edge; read-only; draft forms only with `--demo`. See DECISIONS.md.

---

## 7. TASK LIST

Legend: `S` small, `M` medium. `[ ]` open, `[x]` done, `[~]` superseded. "Done when" is the acceptance check.

### Phase 0: Scaffold

- [x] **T-001 (S)** Repo scaffold: `package.json` (`vcf`, node>=18, `npm test`), folders from §3, `README.md` (prototype banner), `NOTICE.md`, `DECISIONS.md` (F-001 to F-008), `CHANGES.md`, `.gitattributes` (`* -text`), `.gitignore`. *Done when:* `npm test` runs and passes (empty suite).
- [x] **T-002 (S)** Read the "needed now" repos plus the three read-only ones and write `docs/REUSE-MAP.md`: per reusable file what it does, inputs/outputs, copy/skip/reference. Include exactly which FHIR resources and elements the case app and cohort app importers accept (this fixes the extraction target in T-074). *Done when:* every file listed has path + commit + decision, and the importer input shape is written down.
- [x] **T-003 (S)** Vendor chosen modules (candidates: `import-core.js`, VCC's vendor script and `when` grammar) with provenance headers and `vendor/PROVENANCE.json`. *Done when:* selftest verifies every vendored file against its sha256.

### Phase 1: Contracts

- [x] **T-010 (M)** `docs/CONTRACTS.md`, JSON Schemas and `src/forms/schema.js` for concept, form, package. *Done when:* selftest accepts good fixtures and rejects ≥10 named bad cases (missing code, duplicate id, unknown status, bad checksum…).
- [x] **T-011 (M)** Questionnaire (SDC) validator: unique `linkId`; every answerable item has `code` from an allowed system and the system matches `item-kind-system.json`; `enableWhen` targets an existing `linkId`; `url`/`version`/`status` present; units on quantity items; SDC profile declared; confirm the exact SDC extension URLs from the IG and record them in `docs/SDC-NOTES.md`. *Done when:* selftest rejects ≥10 bad Questionnaires and accepts the starter forms.
- [x] **T-012 (M)** `vcf/relationship/1` and `vcf/suggestion/1` contracts and validator. Rules: `proposed`/`draft` cannot carry `reviewedBy`; `reviewed` needs reviewer, evidence and non-empty context; `llm` origin cannot be `reviewed` without a human reviewer; trigger must be non-empty. *Done when:* selftest covers each rule with ≥10 bad cases.
- [x] **T-013 (S)** `when` grammar validator (closed, no free-form code), including "form completed within window". *Done when:* selftest rejects any free-form expression.

### Phase 2: Terminology

- [x] **T-020 (M)** `src/terminology/`: lookup and text search over **demo subsets** for SNOMED CT, LOINC, RxNorm (no ICD, F-023), plus a loader that reads your own licensed RF2 path and errors clearly if missing. Demo content for the first demonstrators: fever, type 2 diabetes, hypertension, body temperature, HbA1c (LOINC 4548-4), BP panel (85354-9, 8480-6, 8462-4). Verify every demo code against its source while building. *Done when:* lookups and search pass; every concept returns `{system, version}`.
- [x] **T-021 (S)** `mappings/item-kind-system.json` (done in T-011; diagnosis→SNOMED CT, lab/measurement→LOINC, drug→RxNorm, other→SNOMED CT) and a **trigger normaliser** (replaces the ICD/SNOMED equivalence table, F-023): resolve a FHIR Condition's codings to a trigger set using supported systems only; a Condition with no SNOMED coding gives "insufficient context". *Done when:* selftest resolves a SNOMED Condition to its trigger set and a Condition with only a non-SNOMED code to "insufficient context".

### Phase 3: Form authoring

- [x] **T-030 (M)** `src/forms/builder.js`: create a form; add concept-bound items (decimal with unit, integer, boolean, date/dateTime, string, coded choice); required; `enableWhen`; output a deterministic SDC Questionnaire. *Done when:* same inputs → byte-identical output; output passes T-011.
- [ ] **T-031 (S)** Coded answer options (inline codes only; no external ValueSet expansion in v1). *Done when:* choice item validates and renders in preview.
- [x] **T-032 (S)** **Starter forms**, hand-built through the builder: Body temperature, HbA1c, Blood pressure. Each is one small interaction. *Done when:* all three pass T-011 and are stored as drafts.
- [ ] **T-033 (S)** Form versioning: editing a released form creates a new version; diff summary between versions. *Done when:* selftest covers add/remove/changed item.
- [ ] **T-034 (M)** UI 1: **Form builder** screen: concept search, add item, set type/unit/options/enableWhen, JSON preview, save draft, validation messages inline. *Done when:* `docs/UI-CHECK.md` section passes (build the temperature form from scratch in the UI).
- [x] **T-035 (S)** Decide the **renderer**: evaluate NLM LHC-Forms against a minimal in-house renderer (licence, offline use with no CDN at runtime, SDC features covered, size). Record as F-009. *Done when:* DECISIONS entry with a short comparison and the chosen option.
- [x] **T-036 (M)** Integrate the chosen renderer (vendored with provenance if a library) for **preview and fill**; produce a QuestionnaireResponse. *Done when:* the three starter forms render and a filled response validates structurally.

### Phase 4: Store and release

- [x] **T-040 (M)** Store: `forms/drafts/`, `released/forms/<id>/<version>.json`, checksum, refuse overwrite. *Done when:* second publish of the same version fails; a new version succeeds.
- [ ] **T-041 (S)** Append-only audit log for every status change (who, when, from→to). *Done when:* selftest proves entries cannot be edited or removed through the API.

### Phase 5: Relationship authoring

- [x] **T-050 (M)** `src/relationships/`: create `proposed` relationships (trigger codes → form), promote to `reviewed` only with evidence, reviewer and context; retire; every change audited. *Done when:* selftest proves a proposed relationship cannot reach a release.
- [ ] **T-051 (S)** Graph queries: forms for a concept, concepts for a form, forms with no reviewed relationship, concepts with several forms, duplicate or conflicting relationships. *Done when:* selftests.
- [ ] **T-052 (M)** UI 2: **Relationship mapper**: pick trigger concepts, pick a form, set conditions, write rationale and evidence, set status; list view with filters (status, origin, form, concept) and a **Reviewed only / Show all** toggle (view filter only, as VCC-FHIR V-016). *Done when:* UI-CHECK passes: Fever → Body temperature authored, reviewed, and filtered correctly.
- [x] **T-053 (S)** `vcf/package/1` release: forms + relationships released together, immutable, checksummed; a `proposed` relationship or a form it points to that is not released blocks the release. *Done when:* selftest covers both blockers.

### Phase 6: Suggestion runtime

- [x] **T-060 (S)** `fixtures/`: 6 synthetic FHIR R4 bundles: fever without temperature, fever with recent temperature, DM2 without HbA1c, DM2+HTN, HTN only, empty. *Done when:* all pass a basic Bundle structure check.
- [x] **T-061 (M)** `src/runtime/context.js`: Bundle → resolved context (active conditions as code sets in any system, latest value+date per Observation, existing QuestionnaireResponses). R4 first; R4B/R5 differences in `docs/FHIR-VERSIONS.md`. *Done when:* selftest on all fixtures.
- [x] **T-062 (M)** `src/runtime/suggest.js`: evaluate **reviewed** relationships against the context; return `vcf/suggestion/1` with matched/missing inputs and evidence. Suppress when the form was completed within its window. *Done when:* selftest: fever-without-temperature suggests the Body temperature form; fever-with-temperature does not; a proposed relationship never fires; unknown concept → "insufficient context".
- [x] **T-063 (S)** Explanation text ("consider / available", no order-like verbs). *Done when:* golden-file test plus a check that no output contains order-like verbs.
- [x] **T-064 (S)** Safety tests: input never mutated; draft relationships labelled and only in demo mode; retired never fire. *Done when:* tests pass.

### Phase 7: Capture, API and EMR-facing pieces

- [x] **T-070 (M)** Read-only HTTP API: `POST /suggest` (bundle → suggestions), `GET /forms`, `GET /forms/:id/questionnaire` (SDC JSON), `GET /relationships`, `GET /health`. Authoring routes exist only with `--allow-authoring`, localhost, writing only to drafts (same pattern as VCC-FHIR V-015). *Done when:* smoke test with all fixtures; authoring routes are 404 without the flag.
- [x] **T-071 (S)** **Prefill**: copy values into form items from Bundle Observations with the same code (documented as simple prefill, not `$populate`). *Done when:* HbA1c form prefills from a fixture; empty items stay empty for the user.
- [ ] **T-072 (M, SPLIT into 072a-e; tick T-072 only when 072e passes)** UI 3: **Fill page**: open a suggested form, prefilled, submit → QuestionnaireResponse (local file, nothing sent anywhere). *Done when:* UI-CHECK passes end to end from the Fever fixture.
  - Rules for every piece: one piece per session, `do next small`; read only the files named in "Read"; do NOT run the full `npm test`, run the piece's own selftest plus its neighbours; update PLAN §8 log + DECISIONS (F-035 onward) + CHANGES.
  - [x] **T-072a (S)** `POST /prefill` route in `src/server/app.js`. Decision F-035: the Fill page asks the server for prefill (prefill.js is Node-side). Query `formId`, optional `version`, `asOf`, `patientId`; body = Bundle (same guards as `/suggest`); returns `{ prefilled, leftEmpty, raw, response? }` from `resolveContext` + `prefill` (pass `authored` = server time at the edge, like `asOf`). Read-only, writes nothing. Update `docs/API.md` (route + remove "no /prefill" note) and `docs/PREFILL.md`. *Read:* `src/server/app.js` (route() ~l.132, selftest ~l.284), `src/runtime/prefill.js` (API only), `docs/API.md`. *Done when:* selftest: HbA1c from `fixtures/prefill/dm2-with-hba1c.json` returns 8.2 with source date/age; `dm2-no-hba1c` returns nothing filled; unknown form 404; bad body 400; frozen store unchanged.
  - [ ] **T-072b (S)** Renderer accepts prefilled values and per-item notes: `mount(root, q, { values: {linkId: 'text'}, notes: {linkId: 'text'} })` and the same for `renderHtml`. Values are set as initial control values; notes (e.g. "Prefilled from Observation x, 2026-08-20, 109 days old: please check") render under the label in a `.vcf-note` element, escaped. Prefilled items are still editable. Regenerate `ui/preview.html` (`node scripts/build-preview.js --write`). *Read:* `ui/renderer.js` only (renderHtml ~l.300, mount l.325), `src/render/render-check.js` (to add tests). *Done when:* `src/render/render-check.js --selftest` passes with new cases: initial value shown, hostile note escaped, unknown linkId in `values` refused, empty `values` = old behaviour byte-identical.
  - [ ] **T-072c (S)** Serve the UI from the API server: `GET /ui/<name>` from a fixed allowlist (`fill.html`, `renderer.js`, `fill.js`), `GET` only, no directory listing, no traversal. Response header `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'` (nothing leaves the loopback origin). Record F-036. *Read:* `src/server/app.js` (send(), route()), `docs/API.md`. *Done when:* selftest: allowlisted file served with correct type and CSP; `../`, encoded `..%2f`, unknown name, POST/PUT all refused; existing 21-mutation list still caught (add 3 for the new route).
  - [ ] **T-072d (M)** `ui/fill.html` + `ui/fill.js` (plain browser JS, no libraries). Flow: choose a Bundle (file picker, or a dropdown of the six fixtures embedded or fetched) → `POST /suggest` → list suggestions (show `text`, `DEMO` label, matched/missing, `gaps`, `suppressed`) → click one → `GET /forms/:id/questionnaire` + `POST /prefill` → `VCFRenderer.mount` with `values` and `notes` from 072a/b (always show source date and `ageDays` for each prefilled value) → submit → downloadable QuestionnaireResponse (already done by the renderer). "Insufficient context" shown as such, never a guess. Needs 072a, b, c. Needs a relationship to fire: see T-072e. *Read:* `ui/renderer.js` header comment only, `docs/API.md`, `docs/PREFILL.md`. *Done when:* `scripts/build-*` not required; Node smoke test serves the page and its JS is syntax-checked (`node --check`); no `eval`, no external URL in `ui/fill.*` (grep test added to `render-check.js` or a new `src/ui/ui-check.js` registered in `scripts/run-tests.js`).
  - [ ] **T-072e (S)** `docs/UI-CHECK.md` (Fill page section) + a demo relationship + browser check. (1) Create a **draft** `relationships/drafts/fever-temperature.json` via the existing store (`createRelationship`, SNOMED Fever → `body-temperature`, with `when: not(form-completed ...)`), status `proposed`; the demo runs with `--demo` so it is labelled `DEMO`. Never mark it reviewed. (2) UI-CHECK steps: start `node src/server/app.js --demo`, open `/ui/fill.html`, pick `fever-no-temperature`, see the labelled suggestion, open the form, enter 38.5, submit, download the response; then pick `fever-recent-temperature` and see no suggestion. (3) Optional Playwright script `scripts/ui-check-fill.js` (not in `npm test`; needs Playwright). *Read:* `docs/API.md`, `relationships/store.js` exports. *Done when:* UI-CHECK Fill section passes by hand (say so honestly if only by hand). Then tick T-072 and the four pieces above.
- [ ] **T-073 (M)** **Extract**: QuestionnaireResponse → FHIR Bundle of Observations (observation-based extraction using item codes and units), downloadable. *Done when:* temperature response yields one valid Observation with LOINC code, UCUM unit, value and date.
- [ ] **T-074 (M)** CDS Hooks wrapper (`/cds-services`, `patient-view`): return **link cards** to the form, never write actions. *Done when:* response validates against the CDS Hooks shape with a sample prefetch.
- [ ] **T-075 (S)** `docs/EMR-INTEGRATION.md`: how a FHIR EMR connects, SDC and FHIR version caveats, what is not supported.

### Phase 8: Analytics bridge (consume, do not rebuild)

- [ ] **T-080 (M)** Round-trip test: the extracted Bundle (T-073) is parsed by the **vendored importer** from the case app and appears in the patient graph input; same check against the cohort app importer. *Done when:* selftest passes for a DM2 HbA1c and a BP form; importer unchanged.
- [ ] **T-081 (S)** `docs/ANALYTICS-BRIDGE.md`: how each analytics app consumes the Bundle; any needed change is written as a patch proposal, not applied. *Done when:* doc lists one concrete patch proposal or states none is needed.
- [ ] **T-082 (S)** Second demonstrator on content the analytics apps already cover: **DM2 → HbA1c form → value visible in case analytics**. *Done when:* documented walk-through plus fixture proves the value reaches the importer.

### Phase 9: Marketplace and Studio alignment

- [ ] **T-090 (S)** `docs/ARTEFACT-PROPOSAL.md`: proposed artefact types `sdc-form` and `form-relationship` for `ccis-market/1` (Marketplace currently has no form type). Proposal only; no repo edited.
- [ ] **T-091 (M)** Export a release as a **Marketplace-shaped folder** (`index.json` + `artefacts/<id>/<version>.json`, sha256 per file) in `export/`. *Done when:* the VCC-FHIR reader logic (vendored) verifies every file in the export.

### Phase 10: LLM assistance (last, optional)

- [ ] **T-100 (M)** Draft a form from a chosen concept via an LLM provider (key from environment variable; provider choice recorded as F-010). Output is `origin: llm`, `status: draft`, and must pass T-011. *Done when:* a valid draft is produced; an invalid one is rejected with the validator's reasons.
- [ ] **T-101 (M)** LLM proposes relationships for a form or concept; output is `proposed` only, with a rationale, no evidence invented. *Done when:* none can be promoted without a human reviewer, evidence and context.
- [ ] **T-102 (S)** Tests: LLM output never reaches a release without human review; prompts and outputs logged to the audit trail.

### Phase 11: Release

- [ ] **T-110 (S)** Full test run, fix failures, tidy README, `docs/KNOWN-LIMITS.md`.
- [ ] **T-111 (S)** Tag `v0.1.0-demo`, `CHANGES.md` entry, first released package (Fever→Temperature, DM2→HbA1c, HTN→BP).

### 7A. Fast-track order (shortest route to the Fever demonstrator, with hand-built forms first)

`T-001 → T-002 → T-003 → T-010 → T-011 → T-012 → T-013 → T-020 → T-021 → T-030 → T-032 → T-040 → T-050 → T-053 → T-060 → T-061 → T-062 → T-063 → T-064 → T-035 → T-036 → T-070 → T-071 → T-072a → T-072b → T-072c → T-072d → T-072e → T-073 → T-080 → T-082 → T-034 → T-052`

Rationale: this reaches "record fever → suggest temperature form → capture → extract → analytics importer" before the two authoring UIs. The builder and mapper screens (T-034, T-052) then make it usable by non-developers. Edit this list to change the order; when empty, Claude returns to §7 order.

---

## 8. LOG

(Claude adds one line per finished task: date, task id, result, notes)

| Date | Task | Result | Notes |
| --- | --- | --- | --- |
| 2026-12-07 | T-072a | pass | **`POST /prefill` route.** `src/server/app.js`: `POST /prefill?formId=ID[&version&asOf&patientId]` (body a Bundle) runs `resolveContext` + `prefill` for the chosen form and returns the T-071 result plus `demo`, `form`, `asOf`; new `pickForm` helper shared with `GET /forms/:id/questionnaire` (behaviour unchanged, old tests still pass). `docs/API.md`, `docs/PREFILL.md`, DECISIONS F-035, CHANGES updated. **Done-when met:** HbA1c from `fixtures/prefill/dm2-with-hba1c.json` returns 8.2 with source date 2026-08-20 and age 109 days, `in-progress` response; `dm2-no-hba1c` and `empty` fill nothing and give no response; unknown form/version 404; 15 bad-request and method cases (no formId, bad id, traversal, bad version/asOf/patientId, bad JSON, empty, array, wrong type, 413, GET/PUT 405, trailing slash) with no stack trace; API result equals the runtime called directly; `patientId=nobody` gives `insufficient-context`; a draft form is 404 without `--demo` and labelled `draft (demo)` with it; the whole-store snapshot check still passes (nothing written). **Mutations:** 9 deliberate changes (fixed `authored`, `patientId` ignored, form check skipped, GET allowed, wrong default `asOf`, version ignored, slug check off, response `completed`, draft label dropped): 8 caught first time; the survivor (draft label) had no demo-mode prefill test, which was added, and all 9 are now caught. **How it was checked:** the full `npm test` was NOT run; only `src/server/app.js --selftest` and the neighbours `src/runtime/prefill.js`, `src/runtime/context.js`, `src/render/render-check.js` (all pass). **Not built:** serving `ui/` (T-072c), renderer initial values (T-072b), the Fill page (T-072d). F-035. |
| 2026-12-07 | T-072 | split | Split into T-072a to T-072e (prefill route, renderer initial values and notes, serve ui/, Fill page, demo relationship + UI-CHECK). Nothing built. Found: the repo has no relationships yet, so the Fever demo needs a draft relationship (T-072e) and `--demo`. |
| 2026-12-07 | T-071 | pass | **Simple prefill.** `src/runtime/prefill.js` (`prefill(questionnaire, context, { authored? })`), `fixtures/prefill/dm2-with-hba1c.json` (valid synthetic Bundle, two HbA1c readings, kept out of `fixtures/bundles/` so the six-bundle manifest and the suggestion tests are unchanged), `docs/PREFILL.md`; added to `npm test` as the 19th module (T-070's server selftest is the 20th). **Done-when met:** the HbA1c form prefills from the fixture (latest reading 8.2 % of 2026-08-20 wins over 6.9 %; returned with observation id, date and age 109 days; in-progress response with `valueDecimal 8.2`, valid against the form, and the runtime does not count it as completed); empty items stay empty (dm2-no-hba1c: nothing filled, no response, reason `no-observation`; across all 6 manifest bundles x 3 starter forms only what the bundle really holds is filled and every answerable item is either filled or explained). Also: blood pressure from dm2-htn (138/86 with age 691 days, nested under the group, `valueInteger`), temperature from fever-recent-temperature, partial prefill, panel components (`viaPanel`), and the 11-item all-types form (only the 3 numeric items fill, 8 are `type-not-prefillable`). **Selftest:** every stop rule one by one (unit mismatch x6 incl. missing/empty unit and unitless item, non-whole integers, 5 value types, 6 non-finite or non-number values, exponent-form numbers, 2 future dates, 6 non-numeric item types, no code), two codes on one item, near-miss codes and other systems, inherited and non-object keys, `__proto__` as linkId, no asOf, frozen inputs, result shares nothing with inputs, entry order independence, no response without `authored`, 10 bad contexts and 10 bad questionnaires never throw, 13 bad option sets throw TypeError (including any `status`: a prefilled response cannot be asked to be completed), and a case where the renderer refuses an item (integer beyond the safe range) which moves to `leftEmpty` while the rest still builds. **Mutations:** 26 deliberate changes: 18 caught first time, then 5 real gaps found by the survivors (value type not checked on numeric values, empty response kept, refusal path, context status ignored, list order after a refusal) were closed with the tests above; the 3 left are equivalent mutants (integer rounding is unreachable because the whole-number check comes first; a redundant guard before the empty-response check; a final `clone` of a result that already shares nothing). **How it was checked:** at your request the full `npm test` was NOT run; only `src/runtime/prefill.js --selftest` (pass), the mutation run, and the selftests of the neighbours it reads (`context.js`, `explain.js`, `src/render/render-check.js`: pass). **Not built:** a `/prefill` API route (T-072 decides; the PLAN's T-070 route list does not include one), prefill from conditions or medications, unit conversion, an age cut-off (the screen must show `ageDays`), choice of an older reading. **Caveat:** the form codes are still the unverified demo codes (T-020). F-034. |
| 2026-12-07 | T-070 | pass | **Read-only HTTP API.** `src/server/app.js` (`createServer`, `start`, `parseArgs`; CLI `node src/server/app.js [--port N] [--host H] [--root DIR] [--demo] [--allow-authoring]`), `docs/API.md`, added to `npm test` as the 19th module. Routes: `GET /health`, `GET /forms`, `GET /forms/:id/questionnaire[?version=N]`, `GET /relationships`, `POST /suggest[?asOf&patientId]`; with `--allow-authoring` only `PUT /authoring/forms/:id` (saveDraft) and `POST /authoring/relationships` (createRelationship, audited). **Done-when met:** smoke test posts all 6 fixtures and each returns the same suggestions as the runtime called directly (fever-no-temperature -> body-temperature, fever-recent-temperature -> none with one suppressed, dm2-no-hba1c -> hba1c, dm2-htn -> blood-pressure + hba1c, htn-only -> blood-pressure, empty -> none), every suggestion validates against `vcf/suggestion/1`; authoring routes are 404 without the flag (7 route/method combinations, same body as an unknown route). **Selftest (temp stores, loopback port chosen by the OS):** a proposed and a retired relationship never fire or appear; tampered form and relationship files are reported (`unavailable`, `/health` degraded) and never used; a new release appears without restart; demo mode (drafts visible and every suggestion labelled `DEMO`) vs off; 11 bad-request cases (bad JSON, empty, array, wrong content type, bad asOf/patientId, 413) and 14 route errors; 13 method-not-allowed cases; 5 bad Host headers; no CORS headers; byte-for-byte snapshot of the whole store before/after all reads and refused writes; authoring: released form and reviewed relationship files are byte-identical after every call, a released version cannot be overwritten (409), a new relationship is only ever `proposed` (born-reviewed, smuggled `reviewedBy` and `checksum` refused), one audit line per creation, cross-origin and wrong-Host requests refused and write nothing; a forced internal error gives a plain 500 with no detail and the server keeps serving; the real repo's files are unchanged by the test (hash snapshot); the server source contains no file-writing call and no promote/retire/publish/release call. **Mutations:** 21 deliberate changes to the server (authoring always on, Host check off, Origin check off, demo forced on, drafts always loaded, body limit off, content type unchecked, wrong default asOf, 405 as 404, stack leaked, CORS header added, tampered form served, wrong version choice, `?version` ignored, slug check off, authoring on a LAN host, id mismatch allowed, `patientId` ignored, health always ok, retired rule listed): 20 caught first time; the survivor (stack leaked) had no test that reached a 500, so the 500 test above was added and all 21 are now caught. **Also run by hand:** the CLI against the real repo in `--demo` mode (3 starter drafts listed as `draft`, `/suggest` answers, authoring route 404). **How it was checked:** at your request the full `npm test` was NOT run; only `node src/server/app.js --selftest` (pass) and the mutation run above. **Not built / not tested:** serving `ui/` (T-072), prefill (T-071), extraction (T-073), CDS Hooks (T-074); no real relationships exist in the repo yet (nothing is reviewed or released; first package is T-111), so on the real repo `/relationships` is empty without `--demo` and `/suggest` has nothing to fire; HTTPS, authentication, concurrency or load testing, HEAD/OPTIONS; only Node 22 tried (engines say >=18). F-033. |
| 2026-12-07 | T-036 | pass | **Renderer for preview and fill.** `ui/renderer.js` (one file: subset guard, escaped deterministic HTML, `enableWhen`, `buildResponse`, structural `validateResponse`, DOM `mount`), `scripts/build-preview.js` -> `ui/preview.html` (self-contained, no CDN, CSP `default-src 'none'`), tests in `src/render/render-check.js` (added to `npm test`, 18/18). Done-when met: the three starter forms render (and the four questionnaire fixtures, covering every v1 item type) and a filled response validates structurally; a built response put in a bundle passes `checkBundle` and `resolveContext` reads it as a completed form with the right id and version. **Node selftest:** 15 bad questionnaires and 28 bad responses refused by code, escaping of hostile text in title, linkId, text and option, `enableWhen` operators/behaviours/hidden groups/cycles, required and in-progress rules, bad values (dates, integers, decimals, local dateTime without offset), frozen inputs, no network code in the renderer, preview page current. **Real browser (Chrome, from `file://`, 390 px wide): 24 checks passed**, e.g. empty submit shows an inline error and no response, `38.5` gives `valueDecimal 38.5` against `urn:vcf:questionnaire:body-temperature|1`, blood pressure nests under its group, `follow-up` shows and hides live, a local dateTime gets the browser offset (`+05:45`), zero network requests, no console errors, and a test `fetch` is blocked by the CSP. That browser script is **not in the repo** (needs Playwright; T-034's UI-CHECK is the place for it); ask if you want it added. **Mutations:** 18 on the renderer, 16 caught at first; survivors: integer `1.0`/`2.` accepted when the regex was loosened (a real gap, now tested and caught) and the day-of-month check (an equivalent mutant: an invalid day always rolls the month, so the month check already catches it); plus 2 browser-only mutants (live hiding, error display) caught by the browser script. **Not built / not tested:** `initial` values, a save-as-in-progress button, patient/subject choice and local file saving beyond a download link (T-072), extraction to Observations (T-073); only Chrome tried (no Firefox/Safari), no screen reader test (labels, `aria-required` and `role=alert` are in place), `datetime-local` looks different per browser. Mistakes on the way, fixed before ticking: a wrong hard-coded count, a duplicate-vs-nesting test case, and a literal U+2028 in a regex. F-032. |
| 2026-12-07 | T-035 | pass | Decision only, no code. **Chosen: minimal in-house renderer (F-009).** Compared with NLM LHC-Forms on licence, offline use, SDC coverage and size, from its README, `sdc-support.md`, usage page and npm/unpkg listings. Findings: npm unpacked 52.6 MB (older v36.19.0 page) and unpkg `dist` 61.7 MB (v42.2.0); no complete npm package, built files only; offline means self-hosting `dist/lforms` plus a FHIR support file; SDC support self-described as partial (`enableWhen`, `enableBehavior`, `answerOption`, `initial`, `required`, `observationExtract`, `unitOption` listed; `unitValueSet` not supported); the `questionnaire-unit` extension VCF relies on and the item types were not confirmed. **Not confirmed: the licence.** The text of `LICENSE.md` could not be fetched (README and npm only say "See LICENSE.md"), so PLAN §3's "licence checked" is only half met; this is a reason to stay in-house now and a first step before any later adoption. Some pages were stored copies of older versions (latest tag 44.3.1). Next task T-036 builds the renderer limited to the F-018 subset. F-009. |
| 2026-12-07 | T-064 | pass | `src/runtime/safety.js` (test-only, exports nothing, added to `npm test`). Three promises, pinned from outside across all 6 fixtures: **(1) retired never fires** (alone; reviewed v1 + retired v2 in either list order; retired with a true `when`; several triggers; retired or pinned-away form; `next-form`; a hand-edited status with a stale checksum, retired->reviewed, proposed->reviewed and reviewed->retired, is refused as `invalid-relationship`), in both modes; **(2) draft/proposed only in labelled demo mode** (sweep of 4 statuses x demo off/on x 6 fixtures: a relationship fires iff reviewed, or draft/proposed with demo on; `demo` flag, `reviewState` and the DEMO label match the status exactly; skipped reasons reported; `demo` option strict (`'true'`, 1, null, {} throw `TypeError`); a demo run leaves no state behind; draft form is demo-only; the contract refuses a demo suggestion without the label; long text keeps the label); **(3) input never mutated** (deep-frozen bundle, relationships, forms and context in strict mode, plus before/after snapshots, for both modes and all fixtures; result is plain JSON and shares nothing with the input: scribbling over the result leaves the inputs and the next run unchanged; `evaluateWhen`, `explain` and junk/hostile bundles also checked, junk never yields a suggestion). **How it was checked:** `npm test` 17/17. Twelve deliberate mutations, all caught: retired check off, draft fires without demo, `demo` flag false in the suggestion, `demo` false in the text, evidence aliased to input, demo option not validated, `next-form` evaluated, DEMO label dropped, `reviewState` hard-coded, `suggest` writes to the context, `suggest` writes to the relationships, `resolveContext` writes to the bundle (all reverted; `git status` shows only the new file and `run-tests.js`). One assertion of mine guessed a wrong skip code first (`invalid`; the runtime says `invalid-relationship`) and one success message had an unmeasured count; both fixed before ticking. **Not built:** an end-to-end check through the real relationship store (`retireRelationship` -> `listReleasable` -> `suggest`; T-050 covers the gate, T-070 will wire it); a runtime guard (these are tests, not enforcement); concurrency or repeated-call stress. F-031. |
| 2026-12-07 | T-063 | pass | `src/runtime/explain.js` (`explain`, `orderLikeWords`, `ORDER_LIKE`) now owns the suggestion `text`; `suggest.js` imports it (its placeholder wording is removed; output unchanged, so the T-062 pins still hold). Template: `[DEMO (relationship not reviewed): ]Recorded: <found>. [Not on file: <missing>. ]Consider the form "<id>" (available).` Golden file `fixtures/golden/explain.json` (10 cases, regenerate with `node src/runtime/explain.js --write`) is compared byte for byte, so any wording change fails until done on purpose. Order-like check: a 39-word whole-word, any-case list; the selftest proves it flags 8 instruction phrases and not look-alikes ("orderly", "Records"), and that no golden text, no demo concept name (all 10 read from `demo-subset.json`) and no fixture suggestion contains one. Also: names cut after five, 1000-character cap keeps the demo label and still satisfies `vcf/suggestion/1`, input not mutated. **How it was checked:** at your request `npm test` and the mutation script were NOT run; only `src/runtime/explain.js --selftest` (pass) and `src/runtime/suggest.js --selftest` (pass; this task edits it) were run. One of my own checks was vacuous on the first run (0 concepts checked) and was fixed before ticking. **Not built:** the check is not a runtime guard (see F-030); other languages; form titles in the text. F-030. |
| 2026-12-07 | T-062 | pass | `src/runtime/suggest.js`: `suggest(context, relationships, { forms, demo })`, `suggestForBundle(bundle, relationships, { forms, demo, asOf, patientId })` and `evaluateWhen(when, context)`. Result: `status`, `reason?`, `asOf`, `demo`, `suggestions` (`vcf/suggestion/1`, sorted), `suppressed` (trigger matched, `when` false, with a leaf trace), `gaps` (a `when` that could not be decided; a condition with no SNOMED CT code) and `skipped` (not evaluated, with a code). Fires only for `reviewed` `suggests-form` relationships (draft/proposed only with `demo: true`, labelled; retired and `next-form` never); every relationship is re-validated (contract + checksum) and only the highest version of an id counts. `when` is evaluated in three-valued logic: only true fires, false suppresses, unknown is a gap, so an unknown concept gives `insufficient-context`, never a guess. Suppression of an already completed form works through `not(form-completed)` in the relationship's own `when` (no implicit suppression). Selftest on all 6 fixtures (frozen input, shuffled order, pinned output for Fever): fever-without-temperature suggests Body temperature; fever-with-temperature does not (suppressed, trace shows why); DM2 suggests HbA1c; DM2+HTN suggests HbA1c and Blood pressure (old reading counts as found); HTN only suggests Blood pressure; empty suggests nothing. Also: 65 leaf cases, 13 logic cases, 6 invalid-relationship refusals, status/version/form-availability/option-error cases. Thirty-eight deliberate mutations: 36 caught first time; the 2 survivors pointed at an untested overlap of matched/missing (recency on a condition concept) and the unreachable fail-safe guard; both now have tests and all 38 are caught. `npm test` 15/15. **Not built:** triggers from observations or medications (backlog), `next-form` evaluation, explanation wording and its golden test (T-063; `text` here is a placeholder), the safety-test pass (T-064), loading relationships and forms from the store or a package (T-070). **Caveat:** the demo codes behind the displayed names are still unverified (T-020). F-028, F-029. |
| 2026-12-07 | T-061 | pass | `src/runtime/context.js` (`resolveContext(bundle, { asOf, patientId })`, `toMs`, `ageYears`) and `docs/FHIR-VERSIONS.md`. Result: `status`, `asOf`, `patient` (with age at `asOf`), `conditions` (active only; SNOMED triggers via the T-021 normaliser, `insufficient-context` kept per condition when no SNOMED coding), flat sorted `triggers`, `observations` keyed by concept id (latest value, unit, date, count; registered under every supported coding; BP panel components lifted with `viaPanel`), `responses` (form id and version parsed from the VCF canonical, `completed` flag), and `excluded` (every resource read but not used, with a code and reason). Never throws on bad data (not a Bundle, junk entries, several patients -> `insufficient-context`); `TypeError` only for a bad `asOf` or `patientId` option. Selftest: all 6 fixtures resolve to what the manifest says, run on deep-frozen input (proves no mutation), same input same output, output pinned exactly for one fixture; in-memory variants cover active/resolved/refuted/provisional/no-status conditions, ICD-only and mixed codings, latest-by-date with time zones, undated, period, instant, issued, invalid dates, tie-break, status filter, value kinds, components, responses, other-patient filtering, several patients and `patientId`, junk input, bad options, entry-order independence, age edge cases. Nine deliberate mutations were run: 8 caught; the one survivor (`insufficient conditions add triggers`) is an equivalent mutant, because the normaliser already gives such a condition no triggers. `npm test` 14/14. **FHIR versions:** R4 only. I tried to confirm R4B/R5 element differences from the HL7 comparison pages but they did not cover these resources, so R4B/R5 are stated as unverified with a to-do list in `docs/FHIR-VERSIONS.md`. Not read: `Condition.abatement[x]`, `dataAbsentReason`, `hasMember`, medications. F-027. |
| 2026-12-07 | T-060 | pass | `fixtures/bundles/`: `fever-no-temperature`, `fever-recent-temperature`, `dm2-no-hba1c`, `dm2-htn`, `htn-only`, `empty` (+ `manifest.json` with `asOf` 2026-12-07 and an `expect` block per bundle). `src/runtime/bundle-check.js` (`checkBundle`): collection Bundle tagged synthetic, exactly one Patient with no identifying elements, unique ids, valid calendar dates, `Patient/<id>` subjects that resolve, SNOMED `coding[0]` on Conditions, LOINC `coding[0]` and a top-level UCUM `valueQuantity` on Observations, no `component[]`, well-formed QuestionnaireResponse accepted. Selftest: all 6 fixtures pass; manifest and folder agree; the manifest `expect` equals what each bundle holds; every code is known to the demo terminology; all conditions active; "recent" temperature is within 3 days of `asOf`, the `dm2-htn` blood pressure is over a year old; 44 bad bundles refused with the expected code. Five deliberate mutations (identifying fields allowed, patient count, unit system, dangling subject, a fixture value changed) were each confirmed to fail it. `npm test` 13/13. Not a FHIR validator (basic structure only). Codes remain unverified (T-020 caveat). F-026. |
| 2026-12-07 | T-053 | pass | `src/release/package.js`: `checkRelease` (dry run, never throws for blockers, writes nothing), `releasePackage` (writes `released/packages/<id>/<version>.json`, exclusive and read-only, status `released`, refs sorted with checksums), `readPackage`, `verifyPackages`, `listPackageVersions`, `ReleaseError` with `.blockers`. Both required blockers covered: a `proposed` (or `draft`) relationship blocks (`relationship-proposed`/`-draft`), and a form that is not released blocks (`form-not-released`; a reviewed relationship whose form is unreleased or not in the package gives `form-not-in-package`). Also blocked: retired, superseded, missing or tampered relationships, a pinned form version that differs, invalid package shape, same or lower package version. All blockers are reported together. Selftest (temp folder, ~110 assertions): happy path, dry run equals release, spec-order independence, spec never mutated, 40+ blocked cases, v1 byte-identical after v2, snapshot survives a later retire, tamper caught through the package (package file and a referenced form), stray and misnamed files. Four deliberate mutations (release ignores blockers, relationship form need not be in package, unreleased form accepted, proposed not recognised) were each confirmed to fail it. `npm test` 12/12. Nothing was released in the real repo (first real package is T-111). docs/CONTRACTS.md package section updated. Not built: attribution/audit of a package release. F-025. |
| 2026-12-07 | T-050 | pass | `src/relationships/store.js`: `createRelationship` (starts `proposed`, or `draft`; never reviewed), `updateDraft` (editable fields only, draft<->proposed), `promoteToReviewed` (proposed only; the T-012 validator decides: named reviewer, evidence, non-empty context, llm cannot self-review; written exclusively and read-only to `relationships/reviewed/<id>/<version>.json`, working copy removed), `retireRelationship` (writes version+1 `retired`, older versions untouched), `reviseRelationship` (new `proposed` version from the latest reviewed/retired one), reads, `verifyReviewed`, and the release gate `isReleasable` / `listReleasable` (latest version per id, only if verified and `reviewed`; proposed, draft, retired, tampered or hand-placed files never pass). Every successful change appends one line to `relationships/audit.jsonl` (seq, at, id, version, action, from, to, by, checksum); refused changes log nothing. Selftest (~150 assertions, temp folder, injected clock) covers the full lifecycle, 40+ refusals, v1 byte-identical after v2/retire, tamper and stray-file detection; two deliberate code mutations (gate ignores status, promote ignores proposed-only) were confirmed to fail it. `npm test` 11/11. Not built: package release (T-053), graph queries (T-051), tamper-proof audit (T-041), check that the target form exists or is released (T-053 blocks on it). F-024. |
| 2026-12-07 | T-040 | pass | `src/forms/store.js`: `saveDraft`, `publishForm`, `readReleased`, `listVersions`, `latestVersion`, `verifyReleased`, `StoreError`. Publish turns `forms/drafts/<id>.json` into `released/forms/<id>/<version>.json`: status `released`, `reviewedBy` required, `questionnaire.status` `active`, checksum re-sealed, re-validated, written exclusively (`wx`) and read-only. Refusals: same id+version (`already-released`, file byte-identical afterwards), version not higher than the latest (`version-not-newer`), no/blank reviewer, llm-origin form reviewed by its own author, missing/invalid/misnamed draft, bad id (no path traversal). `saveDraft` refuses non-drafts, invalid forms and a version that is already released. `readReleased` and `verifyReleased` re-check checksum, contract, status and file name (tamper, stray file, wrong version all caught). Selftest runs in a temp folder (about 60 assertions incl. second publish fails, new version succeeds) and also checks the real repo store is clean. `npm test` 10/10. Nothing was released in the real repo (starter drafts stay drafts; release happens in T-053/T-111). Status changes are not audited until T-041. No new F-decision. |
| 2026-12-07 | T-032 | pass | `src/forms/starters.js` (specs + `--write` + selftest) and `forms/drafts/{body-temperature,hba1c,blood-pressure}.json`, all built through the builder, `status: draft`, `origin: human`, no reviewer. Selftest: each passes `validateFormDeep`; each Questionnaire equals the hand-written T-011 fixture; every concept is known to the demo terminology; each form has 1-2 required, extractable items; the file on disk must equal the builder's current output (drift fails the test, fix with `node src/forms/starters.js --write`); drafts folder holds exactly these three. Blood-pressure `contextConcepts` also lists the BP panel `85354-9`. All codes still unverified (T-020 caveat). `npm test` 9/9. No new F-decision. |
| 2026-12-07 | T-030 | pass | `src/forms/builder.js` (`buildForm(spec)`, `createForm(header).addItem/addGroup/build`, `BuilderError`). Item types decimal, integer, boolean, date, dateTime, string, choice (inline coded options); concept as `system|code` or `{code, system?, display?}` (system defaults from the item kind, display from the demo terminology else the item text); unit (UCUM), required, `enableWhen` with the answer[x] chosen from the target item's type, `enableBehavior`; observation extract defaults on for lab/measurement, profile follows (extr-obsn if anything extracts, else base). Output key order is fixed, so the same spec in any key order gives byte-identical JSON. Every result goes through `validateFormDeep` (T-011) or the build throws. Selftest: rebuilds the 3 hand-written fixtures (body temperature, HbA1c, blood pressure) exactly, byte-identical check, all item types, 29 bad specs refused by code, 4 validator-level refusals (missing unit, system/kind mismatch, ICD-10 refused, enableBehavior missing), spec never mutated. `npm test` 8/8. **Small scope addition:** a layout-only `group` item, because the blood-pressure starter form (T-032) is a group of two items. Forms are always `draft` (release is T-040). Not built: display, text and quantity items, groups inside `enableWhen` targets. No new F-decision. |
| 2026-12-07 | T-021 | pass | `src/terminology/triggers.js` (`conditionTriggers`, `codingTriggers`): Condition codings -> sorted, de-duplicated SNOMED trigger ids; other systems (ICD-10, local, LOINC) go to `ignored` and never trigger; no SNOMED coding, free text only, or malformed input -> `insufficient-context` with a reason, no throw. Reads the diagnosis system from `mappings/item-kind-system.json` so it follows the item rule. Selftest: 9 groups incl. 16 bad inputs, mixed SNOMED+ICD gives the same triggers as SNOMED alone, input never mutated. `npm test` 7/7. Does not check Condition `clinicalStatus` (T-061 resolves active conditions). No new F-decision. |
| 2026-12-07 | T-020 + F-023 | pass | **Owner change: diagnosis → SNOMED CT, not ICD.** ICD-10 removed from `SYSTEMS` (`src/forms/schema.js`), `mappings/item-kind-system.json` (diagnosis→SNOMED), questionnaire selftest, `test-all-types` fixture (E11 → SNOMED 44054006), relationship example (ICD trigger dropped, re-sealed), `when.js` selftest, generated schemas, CONTRACTS, SDC-NOTES, NOTICE, README. New selftests refuse an ICD-10 concept and an ICD-10 item code. **T-020:** `src/terminology/index.js` (`lookup`, `search`, `demo`, `loadSnomedRf2`, `TerminologyError`) and `demo-subset.json` (10 concepts: fever, DM2, hypertension, body temperature, HbA1c, BP panel + systolic/diastolic, metformin, lisinopril). Search ranks exact, prefix, word, substring over display and synonyms. RF2 loader errors clearly and is tested on a tiny synthetic RF2 folder. Added to `npm test` (6/6). **Caveat: demo codes were NOT verified against SNOMED/LOINC/RxNorm sources (no access in this session); all are `unverified`.** T-020's "verify" sentence is only partly met: check codes before relying on them. T-021 rewritten (trigger normaliser instead of ICD equivalence). |
| 2026-12-07 | T-013 | pass | `src/relationships/when.js` (`validateWhen`, `conceptsOf`, `formsOf`): closed grammar, leaves present/absent/value/age/recency/form-completed, combinators all/any/not. Selftest refuses 46 bad conditions and 56 forbidden-key checks (14 keys, leaf and top level, two letter cases), never mutates input, and checks the wiring: a free-form `when` in a relationship is refused by default. Relationship selftest updated (`bad-when` became `free-form-expression` / `not-object`; now 37 bad relationships). Added to `npm test` (5/5). F-022. |
| 2026-12-07 | T-012 | pass | `src/relationships/schema.js` (`validateRelationship`, `validateSuggestion`, generated schemas), `docs/examples/relationship.json` (proposed, never a fake review) and `suggestion.json`, `docs/schemas/relationship|suggestion.schema.json`, CONTRACTS.md sections. Selftest refuses 35 bad relationships and 19 bad suggestions, each with the expected code, and checks schema drift; added to `npm test` (4/4). `schema.js` exports a shared `kit`; `gen-schemas.js` writes all 5 schemas. `when` is only "an object" until T-013. F-019 to F-021. |
| 2026-12-07 | T-001 | pass | Scaffold: package.json, folders per §3, README, NOTICE, DECISIONS (F-001..F-008), CHANGES, .gitattributes, .gitignore, scripts/run-tests.js. `npm test` runs and passes (empty suite, 0/0). |
| 2026-12-07 | T-011 | pass | `src/forms/questionnaire.js` (`validateQuestionnaire`, `validateFormDeep`), `docs/SDC-NOTES.md` (SDC 4.0.0 URLs confirmed from the IG, with a "not confirmed" list), `mappings/item-kind-system.json` (pulled forward from T-021; T-021 stays open for the trigger-equivalence table), 4 fixtures in `fixtures/questionnaires/`. Selftest accepts 4 fixtures and refuses 40 named bad Questionnaires. The three "starter forms" used for the accept check are hand-written fixtures; T-032 still builds the real starter forms through the builder. T-010 example form and package re-sealed with the deep-valid questionnaire. F-015 to F-018. |
| 2026-12-07 | T-010 | pass | `src/forms/schema.js` (concept, form, package validators, canonical checksum, schema generator), `docs/CONTRACTS.md`, `docs/schemas/*.schema.json` (generated), `docs/examples/*.json`. Selftest accepts 3 examples and refuses 32 named bad cases; schema-drift check included; added to `npm test` (2/2). Example form's Questionnaire is a structural placeholder until T-011. Decisions F-011 to F-014. |
| 2026-12-07 | T-003 | pass | Vendored `import-core.js` only (case app `07b64c6`, sha256 matches VCC-FHIR's copy). `scripts/vendor-copy.js` and `scripts/verify-vendor.js` adapted from VCC-FHIR; verify selftest checks sha256, header, stray files and 7 tamper cases, and is in `npm test`. REUSE-MAP Q1 (`mapResource` snippet) NOT decided: left open for T-080, nothing vendored for it. |
| 2026-12-07 | T-002 | pass | `docs/REUSE-MAP.md`: 6 repos read at pinned commits, importer input shape written (section 2), decision per file. Marketplace not re-read (Phase 9). Five open questions Q1-Q5; Q1 (what "vendored importer" means for T-003/T-080) needs an owner decision before T-003. No new F-decisions. |
| 2026-12-07 | plan | created | Initial plan written from the VCC-FHIR PLAN.md format and the 2026-12-07 scope decision. No code yet. |

---

## 9. BACKLOG (not in scope yet)

- `calculatedExpression` / FHIRPath / CQL in forms (e.g. BMI)
- Full SDC `$populate`, `$extract` and adaptive-form operations
- External ValueSet expansion via a terminology server
- Two-person review (reviewer different from author)
- SMART on FHIR launch and auth hardening
- Pathway sequencing across several forms with conditional transitions (`next-form` is defined but only stored in v1)
- Visual relationship graph (reuse the VCC-FHIR explorer once it exists)
- Medication-started and abnormal-lab triggers (Observation/MedicationRequest as triggers)
- Cohort-level suggestions ("population has no HbA1c in 12 months")
- Real clinician identity for reviewers
- Prefill: optional age cut-off per item, unit conversion table (UCUM), prefill from medications and conditions, a `/prefill` API route (decide in T-072)

---

## 10. QUICK COMMANDS FOR YOU

- `do next`: next task
- `do next small`: next `S` task
- `do task T-0xx`: specific task
- `run tests`: run `npm test`, report, no new work
- `split T-0xx`: break a task into smaller pieces
- `status`: summarise ticked/unticked per phase

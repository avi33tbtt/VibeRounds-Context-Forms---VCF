# FHIR EMR integration: what it means for this repo

Date: 2026-12-08. Master plan: `PLAN.md` in the proposed repo `VibeRounds-EMR-FHIR` (file `EMR_PLAN.md` until that repo exists). If this note and the master disagree, the master wins.
These rows are **not** part of this repo's "do next" order until the owner asks for one by id.

## The idea, so it stays intact
- **FHIR stack:** new FHIR R4 EMR, VCF, VCC-FHIR, the `fhir/` part of the Marketplace, case and cohort analytics.
- **CCIS side (already there):** EMR Enhancer, Clinical Intelligence Studio, native CCIS and `ccis-market/1`.
- **Coding:** SNOMED CT for everything except LOINC for labs (and vital signs) and RxNorm for drugs.
- **Data:** the EMR is the only writer of clinical records. It feeds de-identified rows into `fhir_*_emr` tables with the analytics apps' schema.
- **UI standard:** the case and cohort analytics apps.

## Rows for this repo
- [~] **EMR-1** Restyle `ui/*.html` to the analytics apps' tokens and layout (no CDN). Done when: each page checked at 1280px and 390px, light and dark. Built (S5.05a to e, tracked in the EMR repo): shared `ui/vcf-ui.css` and all five pages (`fill.html`, `builder.html`, `mapper.html`, `llm.html`, `preview.html`); waits for the full `npm test`.
- [~] **EMR-2** Contract test for `/suggest`, `/prefill`, `/extract` with a synthetic Bundle shaped like the EMR's. Done when: passes in `npm test`. Built (S5.04): `src/integration/emr-contract.js --selftest` passes and is registered in `scripts/run-tests.js`; fixtures in `fixtures/emr/` pinned by checksum. The full `npm test` has not been run yet.
- [ ] **EMR-3** Optional context reader for the `fhir_*_<batch>` tables (owner wants this schema). Feed rows are pseudonymous and carry no free text. Needs an owner decision, because it changes "no database in v1" and "never reads from an EMR". Released forms stay as immutable files.
- [ ] **EMR-4** Release at least one reviewed package, otherwise a non-demo start suggests nothing.

Unchanged: VCF never writes to the EMR; ICD is not used (F-023).

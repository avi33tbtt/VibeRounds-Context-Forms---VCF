# Walk-through: DM2 -> HbA1c form -> case analytics (T-082)

> Prototype. Synthetic data only. Not for clinical use. The relationship used here is **proposed**, not reviewed.

**Status:** written from the code of both apps; not yet run by hand.

## Part 1: VCF

1. `node src/server/app.js --demo`, then open `http://127.0.0.1:8080/ui/fill.html`.
2. Choose `fixtures/prefill/dm2-with-hba1c.json` (patient `pt-dm2-a`; HbA1c 6.9 % on 2026-03-10 and 8.2 % on 2026-08-20).
3. A **DEMO** card offers `hba1c`. It is offered because type 2 diabetes is active and there is no HbA1c result or completed HbA1c form in the last 90 days. The 90 days is a demo value, not a clinical recommendation.
4. **Open form**. It is prefilled with 8.2. Change it to `7.4` and submit.
5. Download **Observations (local file)**.

## Part 2: case analytics app

Repo `VibeRounds-Case-Based-Clinical-Analytics-App` (read at commit `07b64c6`). It needs Node 18+ and PostgreSQL; see its README for `.env` (`DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `IMPORT_PASSWORD`). Use a throwaway database.

1. `npm ci`, `npm start`, open `http://localhost:3056` and sign in.
2. **Import data** tab: tick the data-use confirmation, set batch name `vcf_dm2`, enter the import password.
3. Under **FHIR file**, choose both `fixtures/prefill/dm2-with-hba1c.json` and the downloaded Observations file, then **Import**.
4. **Patient Data Explorer**: choose the `vcf_dm2` scope, select `pt-dm2-a`, and open the labs in the **Record** view.

**Expect:** three HbA1c results: 6.9, 8.2 and 7.4 %, the last dated the day you submitted.

Without the Fill page, import `fixtures/bridge/dm2-hba1c-observations.json` in step 3 instead (the same value, 7.4, dated 2026-12-08).

## What the automated check covers

`node src/bridge/roundtrip.js --selftest` runs the chain in code: suggestion, prefill, response, extraction, then the case app's vendored importer and row mapping. It does not cover the database insert, the sign-in and import gates, or the Explorer screen. Part 2 is the only check of those.

## Result

| Date | By | Part 1 | Part 2 | Notes |
| --- | --- | --- | --- | --- |
| (not run yet) | | | | |

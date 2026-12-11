# Known limits

> **PROTOTYPE. Synthetic data only. Not for clinical use.** Written 2026-12-09 (T-110); refreshed 2026-12-11 (S8.15c). The list is collected from `PLAN.md`, `DECISIONS.md` and the task log; each line points to where it was recorded. It is not a complete audit.

## Content
- **Demo terminology only.** Concept lookup runs over small demo subsets of SNOMED CT, LOINC and RxNorm. The codes behind the displayed names are written from memory and are **not verified** against a release (T-020 caveat). No licensed release is loaded. See `docs/TERMINOLOGY.md` and `NOTICE.md`.
- **No clinical review yet.** The demo forms (Fever to Temperature, DM2 to HbA1c, HTN to Blood pressure) and their relationships have not been reviewed by a named clinician (programme row S5.02, owner). Relationships are reviewed in the Marketplace relation sets (`core.fever-relations`, `dm.hba1c-relations`), not in VCF. All content is labelled draft or synthetic.
- **Diagnoses are SNOMED CT only.** ICD is not a supported system (F-023). An ICD code is refused, not converted.
- **No released package yet.** `released/` holds no first package, so the Marketplace-shaped export (T-091) has nothing real to export until T-111. Packages and the export hold forms only (D-11); relationships are not released from VCF.

## Suggestions and prefill
- **Triggers come from conditions only.** Observations and medications as triggers are backlog (T-062 log). `next-form` relationships are stored but not evaluated.
- **Unknown means no guess.** A `when` that cannot be decided is reported as a gap, and unknown context gives `insufficient-context`.
- **Prefill is a same-code match** in the Bundle. It is not `$populate`, and there is no `calculatedExpression` or CQL in v1 (PLAN section 3).
- **Read-only toward the EMR.** VCF returns suggestions and files and never writes to an EMR.

## Installed Marketplace sets (S5.16)
- Install and activate on `/ui/admin.html` (or the admin API). The screen lists only a local Marketplace folder (`--market`); it does not fetch from the internet.
- All Marketplace sets are drafts, so an activated relation suggests only with `--demo`.
- Only element-to-element relations are converted; `measuredBy` form relations are left out (the form is found by concept code). A relation whose target has no matching form suggests nothing.
- There is no uninstall: switch a relation off in the admin choice.

## Fill page
- The record is chosen with a **file picker only**. A fixtures dropdown would need a server change (F-037; backlog).
- The bundle lives in memory only and is sent only to the page's own server. The default size limit is 1,000,000 bytes.
- The page uses "consider / available" wording, never order-like verbs. This is checked against the page's own fixed strings.

## AI assistance (Phase 10)
- The key and model are set **in the browser** (F-010); the server never sees a key.
- **Not run with a real key or a real model:** T-100a and T-100b are built and their selftests pass (T-101, relationship proposals, was removed in S5.09d4b2), but the owner's real-key UI-CHECK steps (AI settings 4, 12 to 17 and 26 to 28) are open, so those rows stay `[~]`.
- LLM output is always `origin: llm`, `status: draft` or `proposed`, and cannot reach a release without a named human reviewer (T-102, tested on the real form store; relationships are no longer authored in VCF).

## Pathway recommendations (S5.13c)
- `/suggest` lists `pathways` beside `suggestions`. It only names a pathway; VCF neither serves nor runs it. The pathway's own data needs (`requires`) are not checked here.
- A pathway relation whose `when` cannot be decided is not reported in `gaps` (only form relations are). A false `when` is not listed in `suppressed` either.
- CDS Hooks cards and the Fill page still show forms only; a pathway makes no card. Showing pathways in the chart is S5.14, in the admin screen S5.13d.
- Case and Cohort analytics are not recommended (the relation format cannot say it yet: S5.12c, S5.12d).

## Security (programme review `docs/SECURITY_REVIEW_S8_14.md` in the EMR repo, finding 6)
- Admin and authoring routes have **no sign-in**. With `--allow-admin` (loopback only) any program on the machine can change which relations drive suggestions. It is off by default; the stack turns it on only with `STACK_VCF_ADMIN=true`. Keep it off except when you are administering.
- The server has a Host header check but no HTTPS of its own and no sign-in on `/suggest`; the EMR calls it on the same machine.
- The AI key is set in the browser and never sent to the VCF server (F-010); how the browser keeps it was not reviewed.

## Review rules
- Form review is in VCF (the author cannot be the reviewer, case-insensitive). Relationship review is not in VCF any more (D-11); the Marketplace owns it.

## Tests
- `npm test` runs every module's selftest (38 modules, passed 38/38 on 2026-12-11). The UI checks drive a small fake DOM against the real server; the real-browser steps are in `docs/UI-CHECK.md` and are done by hand.
- T-110 found and fixed one flaky test: the stale-answer check in `src/ui/ui-check.js` used a 200 ms timer to order two answers and failed about one run in three. It now holds the first answer until the second has been drawn.

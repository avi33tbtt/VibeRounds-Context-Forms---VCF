# Known limits

> **PROTOTYPE. Synthetic data only. Not for clinical use.** Written 2026-12-09 (T-110). The list is collected from `PLAN.md`, `DECISIONS.md` and the task log; each line points to where it was recorded. It is not a complete audit.

## Content
- **Demo terminology only.** Concept lookup runs over small demo subsets of SNOMED CT, LOINC and RxNorm. The codes behind the displayed names are written from memory and are **not verified** against a release (T-020 caveat). No licensed release is loaded. See `docs/TERMINOLOGY.md` and `NOTICE.md`.
- **No clinical review yet.** The demo forms (Fever to Temperature, DM2 to HbA1c, HTN to Blood pressure) and their relationships have not been reviewed by a named clinician (programme row S5.02, owner). All content is labelled draft or synthetic.
- **Diagnoses are SNOMED CT only.** ICD is not a supported system (F-023). An ICD code is refused, not converted.
- **No released package yet.** `released/` holds no first package, so the Marketplace-shaped export (T-091) has nothing real to export until T-111.

## Suggestions and prefill
- **Triggers come from conditions only.** Observations and medications as triggers are backlog (T-062 log). `next-form` relationships are stored but not evaluated.
- **Unknown means no guess.** A `when` that cannot be decided is reported as a gap, and unknown context gives `insufficient-context`.
- **Prefill is a same-code match** in the Bundle. It is not `$populate`, and there is no `calculatedExpression` or CQL in v1 (PLAN section 3).
- **Read-only toward the EMR.** VCF returns suggestions and files and never writes to an EMR.

## Fill page
- The record is chosen with a **file picker only**. A fixtures dropdown would need a server change (F-037; backlog).
- The bundle lives in memory only and is sent only to the page's own server. The default size limit is 1,000,000 bytes.
- The page uses "consider / available" wording, never order-like verbs. This is checked against the page's own fixed strings.

## AI assistance (Phase 10)
- The key and model are set **in the browser** (F-010); the server never sees a key.
- **Not run with a real key or a real model:** T-100a, T-100b and T-101 are built and their selftests pass, but the owner's real-key UI-CHECK steps (AI settings 4 and 12 to 28) are open, so those rows stay `[~]`. With the small demo terminology, many real answers will lose proposals to "unknown code".
- LLM output is always `origin: llm`, `status: draft` or `proposed`, and cannot reach a release without a named human reviewer with evidence and context (T-102, tested on the real stores).

## Review rules
- The relationship store's "author cannot be the reviewer" check compares names after trimming only, so it is **case-sensitive**; the form store's check is not. Recorded as a backlog item (T-102 log); not changed.

## Tests
- `npm test` runs every module's selftest (34 modules). The UI checks drive a small fake DOM against the real server; the real-browser steps are in `docs/UI-CHECK.md` and are done by hand.
- T-110 found and fixed one flaky test: the stale-answer check in `src/ui/ui-check.js` used a 200 ms timer to order two answers and failed about one run in three. It now holds the first answer until the second has been drawn.

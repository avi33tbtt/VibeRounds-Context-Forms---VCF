# Changes

## Unreleased
- S12.09b (2026-12-12): a pathway recommendation in `POST /suggest` also carries `reason` (the relation's rationale) and `steps` (`[{ id, label, dueWithinHours? }]`, or `null` when not known). Installing a relation set reads the steps from the checksum-verified pathway file (`stages` of a pathway, `steps` of a trajectory definition) and writes them beside the slice as `<slice id>.pathways.json` (new `src/slices/pathway-steps.js`, self-checksummed; an edited or unreadable file gives no steps and `leftOut` says `pathway-steps-altered` or `pathway-steps-unreadable`, the pathway is still suggested). A pathway file that is not JSON still installs, without steps. Schema `docs/schemas/pathway-recommendation.schema.json` and `validatePathwayRecommendation` accept the two new fields; older answers without them stay valid. Selftests: pathway-steps, add-slice, source, suggest, schema, server; `npm test` 38/38.
- S12.03 (2026-12-11): demo mode is a switch on the admin page, no restart and no start flag needed. New `GET /admin/demo` (`{ demo, initial }`) and `PUT /admin/demo` (`{ "demo": true|false }`, 422 `bad-demo` otherwise), only with `--allow-admin`, same-origin guard as the other admin routes. Default OFF; `--demo` is only the start value. The setting is kept in memory (a restart returns to the start value). ON lets **draft** relations suggest, each labelled DEMO; reviewed relations work in both states. The admin page shows the switch and a banner while ON, and its relation list follows the switch. Server selftest section 3b.
- S5.13d (2026-12-11): the admin screen lists relations in two groups, Form relations and Pathway relations (the second says VCF only names the pathway and does not run it, and shows the pathway's name). `GET/PUT /admin/relations` entries gain `kind` (`form` or `pathway`), `target` and `targetName`; nothing else changes, and ticking and saving work the same for both. New scripted browser check `scripts/ui-check-admin.py` (1200 and 375 px).
- S5.13c3 (2026-12-11): `POST /suggest` answers with `pathways` (always present, empty when none) beside `suggestions`; new contract `validatePathwayRecommendation` and schema `docs/schemas/pathway-recommendation.schema.json` (now 6 schemas); `docs/API.md` and `docs/KNOWN-LIMITS.md` updated. CDS Hooks cards are unchanged (forms only). Server selftest covers: not activated gives none, activated DM2 gives `dm`, fever and empty give none, insufficient context carries an empty list, and no pathway card.
- S5.13c2 (2026-12-11): `suggestFromSlices` also returns `pathways: [{ pathwayId, pathwayVersion, pathwayName, relationshipId, matched, missing, reviewState, demo, text }]`, a separate list from `suggestions` (never a form). Only activated element or group to pathway relations, only for an active condition or complaint, `when` judged as for forms; drafts only in demo mode (text starts with the DEMO label). A DM2 Bundle gives the `dm` pathway only after activation; fever gives none. The forms list is unchanged. `/suggest` passes the list through as it is; its schema, docs and known limits come in S5.13c3.
- S5.13c1 (2026-12-11): `loadSlices` also returns `pathways`: activated `signals` relations from an element or group to a pathway (no form needed; the pathway must be a node of the slice, else `no-pathway-node`). Drafts are hidden outside demo mode as for forms. `/suggest` does not use them yet (S5.13c2).
- S5.13b (2026-12-11): installing a relation set that has `signals` element to pathway relations reads the pathway from the Marketplace `index.json` (type pathway, checksum verified; version from the entry, name = id) and pins it in the install record (`pathways`). Missing pathway: `no-pathway`; altered: `checksum-mismatch`; listed twice: `ambiguous-pathway`; nothing is written. The real `dm.pathway-relations` now installs, not activated; once activated the reader still leaves it out (`target-not-an-element`) until S5.13c.
- S5.13a (2026-12-11): `relationSetToSlice(set, elements, pathways)` keeps a `signals` relation from an element to a pathway when the pathway is given (`{ id: { version, name } }`); the pathway is a slice node with no codes. Without it the relation is left out as `pathway-not-given`. Nothing yet passes pathways in (S5.13b) and the reader does not yet recommend them (S5.13c).
- S5.15 (2026-12-11): a complaint also triggers suggestions. `resolveContext` reads an Observation with the local category `complaint` (the EMR's S4.08a shape), status final, amended, corrected or preliminary, valueBoolean true and a SNOMED CT code; it is listed in the new `context.complaints`, its codes join `triggers`, and it is never a condition or a measured observation (absent, entered in error or non-SNOMED: no trigger). A fever complaint with no Condition gets the temperature form once the relation is activated.
- S5.16b (2026-12-10): admin routes `GET /admin/market` and `POST /admin/market/install` (only with `--allow-admin`, loopback). New flags `--market DIR` (a local Marketplace folder; no network) and `--installed DIR` (default `<root>/market-installed`, ignored by git). An altered, unlisted or out-of-folder file is refused (422 or 404) and the installed record is unchanged. Installing does not activate (S5.16c).
- S5.11 (2026-12-10): nothing is suggested until an admin activates it. `installed.json` has `activated` (relation ids) in place of the S5.10 `off` list; no list means nothing is suggested, left-out reason `not-activated`. `PUT /admin/relations` takes `{ activated: [...] }`; the admin screen ticks are activations. The shipped demo `slices/installed.json` activates nothing.
- S5.09d4b4a/b (2026-12-10): server, `/health`, CDS Hooks and `/relationships` read installed slices only (no fallback to `relationships/`); server, CDS Hooks and UI selftests use temp slice folders.
- S5.09d4b3 (2026-12-10): review command `src/relationships/review.js` removed (and from `scripts/run-tests.js`); nothing in VCF reviews or promotes a relationship by hand any more.
- S5.09d4b2 (2026-12-10): AI page stops proposing and saving relationships (T-101 code, panel, tests and UI-CHECK steps 18 to 25 removed); `POST /authoring/relationships` removed, server selftest checks it answers 404.
- T-110 (2026-12-09): full test run 34/34 after fixing a flaky stale-answer check in src/ui/ui-check.js (test only); README tidied; docs/KNOWN-LIMITS.md added.
- Baseline 2026-12-08 (S0.03): `npm test` on main: 9 selftests, 0 failed. Run twice: without a Marketplace clone the real-clone cases are skipped; with `VCC_MARKETPLACE_DIR` set to a clone at commit 7c98b05 all pass (28 artefacts, 41 packages, 51 concepts, 67 package nodes, 175 structural edges).
- T-043: src/connectome/structural-edges.js (package -> concept and package -> package structural edges, deterministic, 175 on the real Marketplace); registered in scripts/run-tests.js; CONTRACTS.md structural-edge mapping; DECISIONS V-023.

- Deploy stub (V-022, outside the task order): src/server/app.js (/health + ui/), ui/index.html, `npm start`, docs/DEPLOY-RENDER.md. T-070 still open.

- T-042: src/marketplace/package-nodes.js (package nodes with verified source checksums + readCloneCommit); registered in scripts/run-tests.js; CONTRACTS.md package-node source note; DECISIONS V-021.

- T-041b: src/marketplace/ccis.js; schema.js package types + dotted package keys; CONTRACTS.md; regenerated docs/schemas/; coverage doc gains a CCIS section; scripts updated.

- T-041: src/marketplace/concepts.js, scripts/gen-concept-coverage.js, docs/MARKETPLACE-CONCEPT-COVERAGE.md; registered in scripts/run-tests.js; PLAN adds T-041b.

- T-040: src/marketplace/reader.js (verified Marketplace reader, local clone or HTTP); registered in scripts/run-tests.js; removed src/marketplace/.gitkeep.

- T-004: PLAN.md revised (visual Connectome explorer, Update-from-Marketplace, Reviewed-only / Show-all filter, fast-track order); DECISIONS.md V-014 to V-017.

- T-012: src/signals/rule-schema.js (signal-rule/1, signal/1, condition grammar, wording check), 2 JSON schemas, 2 examples, CONTRACTS.md sections 5-6.

- T-011: edge class rules in schema.js (type, origin, reviewer, evidence, context); CONTRACTS.md updated.

- T-010: src/connectome/schema.js (contracts + validator), scripts/gen-schemas.js, docs/CONTRACTS.md, docs/schemas/, docs/examples/.

- T-003: vendor/ (lab-ranges.js, import-core.js, patient-graph-view.js from case app 0e569a3), vendor/PROVENANCE.json, vendor/verify.js, scripts/vendor-copy.js.

- T-002: docs/REUSE-MAP.md (what to reuse from the three analytics repos).

- T-001: repo scaffold (package.json, test runner, folders, README, NOTICE, DECISIONS, ignore/attributes files).

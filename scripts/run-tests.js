#!/usr/bin/env node
'use strict';
// Runs every module's --selftest. A module is registered by adding its path to MODULES.
// Rule (PLAN §4.2): every new module gets a --selftest and is added here.
const { spawnSync } = require('child_process');
const path = require('path');

const MODULES = [
  'scripts/verify-vendor.js',   // T-003
  'src/forms/schema.js',        // T-010
  'src/forms/questionnaire.js', // T-011
  'src/relationships/schema.js',// T-012
  'src/relationships/when.js',  // T-013
  'src/terminology/index.js',   // T-020
  'src/terminology/triggers.js',// T-021
  'src/forms/builder.js',       // T-030
  'src/forms/starters.js',      // T-032
  'src/forms/store.js',         // T-040
  'src/audit.js',               // T-041 (append-only log for form and package changes)
  'src/forms/versions.js',      // T-033 (new version of a released form, diff summary)
  'src/release/package.js',     // T-053
  'src/release/export.js',      // T-091 (release -> Marketplace-shaped folder, checked by the vendored reader)
  'src/release/package-v2.js',  // S28.03 (validate and export a format v2 package)
  'src/runtime/bundle-check.js',// T-060
  'src/runtime/context.js',     // T-061
  'src/runtime/suggest.js',     // T-062
  'src/slices/source.js',       // S5.09d2
  'src/slices/suggest.js',      // S5.09d3a
  'src/market/install.js',      // S5.16a
  'src/market/to-slice.js',     // S5.16c1
  'src/market/add-slice.js',     // S5.16c2
  'src/market/add-pack.js',      // S12.08b
  'src/slices/packs.js',         // S12.08c
  'src/market/real-market-check.js', // S5.12b3 (installs the real Marketplace core.fever-relations; skipped when no Marketplace folder is found)
  'src/runtime/explain.js',     // T-063
  'src/runtime/safety.js',      // T-064
  'src/render/render-check.js', // T-036 (tests ui/renderer.js and the generated ui/preview.html)
  'src/runtime/prefill.js',     // T-071
  'src/runtime/extract.js',     // T-073a (QuestionnaireResponse -> Observation Bundle)
  'src/ui/ui-check.js',         // T-072d1 (static guard for ui/fill.html and ui/fill.js; later pieces add sections)
  'src/ui/ui-style.js',         // S5.05a (the shared look: pinned tokens, only own tokens used, contrast, fill.html links it)
  'src/ui/builder-check.js',    // T-034 (form builder page and its two authoring routes)
  'src/llm-log.js',             // T-102 (append-only log of every LLM call; the authoring route is tested against a real server)
  'src/release/llm-gate.js',    // T-102 (test-only: LLM output never reaches a release without human review)
  'src/ui/llm-check.js',        // T-100a (AI settings page: key and model kept in the browser; per-page CSP)
  'src/server/app.js',          // T-070 (HTTP API; starts temp servers on a loopback port chosen by the OS)
  'src/server/cds-hooks.js',    // T-074 (CDS Hooks patient-view -> link cards)
  'src/server/sdc-ops.js',      // S20.04a (SDC $populate and $extract as FHIR Parameters)
  'src/server/fhir-fetch.js',   // S19.06 (missing CDS Hooks prefetch, read from a listed fhirServer only)
  'src/bridge/roundtrip.js',    // T-080a (extracted Observations -> the case app's real importer code, vendored unchanged)
  'src/integration/emr-contract.js', // S5.04 (EMR-2: /suggest, /prefill, /extract with the EMR's synthetic Bundles)
];

let failed = 0;
for (const rel of MODULES) {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', rel), '--selftest'], { encoding: 'utf8' });
  const ok = r.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${rel}`);
  if (!ok) { failed++; process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); }
}
console.log(`\n${MODULES.length - failed}/${MODULES.length} modules passed${MODULES.length === 0 ? ' (empty suite)' : ''}`);
process.exit(failed ? 1 : 0);

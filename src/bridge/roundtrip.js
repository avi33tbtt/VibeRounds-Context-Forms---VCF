#!/usr/bin/env node
'use strict';
// VCF analytics bridge, round trip (T-080a). PROTOTYPE. Synthetic data only. Not for clinical use.
//
// Proves that what VCF extracts (T-073a) is read by the CASE APP's real importer code, unchanged:
//   filled starter form -> QuestionnaireResponse -> extract() -> Observation Bundle (merged into a synthetic record)
//     -> vendor/case-app/import-core.js (parseJsonText, toEntries, summarize)
//     -> vendor/case-app/map-resource.snippet.js (the case app's own mapResource: the table row it would write)
// Both vendored files are loaded as they are (the snippet is evaluated with a tiny wrapper that only adds a return; nothing in it is edited).
// T-080b adds the COHORT app: its mapping is inline in its import route, so vendor/cohort-app/observation-case.snippet.js (its helpers and its
// Observation case, as they are) is wrapped in a small function with a recording `emit`; the rows must equal the case app's, and the two helper texts must be identical.
// Not covered here: the real database insert, the API gates, the patient graph screen. F-045.
//
// T-082 adds the second demonstrator: DM2 record -> the proposed demo relationship -> HbA1c form -> new value -> the case app's rows.
//
//   node src/bridge/roundtrip.js --selftest
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');

const END = '// ---- end of vendored header ----\n';
function loadSnippet() {   // the vendored mapping, body after the header, evaluated unchanged; the wrapper only adds the return
  const text = fs.readFileSync(path.join(ROOT, 'vendor', 'case-app', 'map-resource.snippet.js'), 'utf8');
  const body = text.slice(text.indexOf(END) + END.length);
  return new Function(body + '\nreturn { mapResource, stripRef, safeDate, safeTs, safeNum };')();   // eslint-disable-line no-new-func
}
async function cohortRows(resources) {   // the cohort app's Observation case run on each resource: the [table, values] it would emit
  const text = fs.readFileSync(path.join(ROOT, 'vendor', 'cohort-app', 'observation-case.snippet.js'), 'utf8');
  const body = text.slice(text.indexOf(END) + END.length), at = body.indexOf("case 'Observation': {");
  if (at < 0) throw new Error('cohort snippet: Observation case not found');
  const run = new Function(body.slice(0, at) + "\nreturn async function (resource, resourceId, jsonContent, importBatchId, emit, importedCounts) { const resourceType = resource.resourceType; switch (resourceType) {\n" + body.slice(at) + "\n default: } };")();   // eslint-disable-line no-new-func
  const out = [], counts = { observations: 0 };
  for (const r of resources) await run(r, r.id, JSON.stringify(r), 'batch-test', async (t, v) => { out.push([t, v]); }, counts);
  return { rows: out, counts, helpers: body.slice(0, at) };
}
const importer = () => require(path.join(ROOT, 'vendor', 'case-app', 'import-core.js'));

function itemByCode(q, code) {
  const walk = it => ((it.code || []).some(c => c.code === code) && it.type !== 'group') ? it : (it.item || []).map(walk).find(Boolean);
  return (q.item || []).map(walk).find(Boolean);
}

// Merges extracted Observations into a synthetic record (a copy), runs the importer, and returns the rows the case app would write.
function importRows(record, extractedBundle) {
  const merged = JSON.parse(JSON.stringify(record));
  merged.entry = merged.entry.concat(extractedBundle.entry.map(e => ({ resource: e.resource })));
  const text = JSON.stringify(merged);
  const IC = importer(), M = loadSnippet();
  const parsed = IC.parseJsonText(text, 'record.json');
  const entries = IC.toEntries(parsed.bundle);
  const sum = IC.summarize(entries);
  const rows = entries.map(e => M.mapResource(e.resource, e.resource.id, JSON.stringify(e.resource), 'batch-test')).filter(Boolean);
  return { parsed, entries, summary: sum, rows, M };
}

async function selftest() {
  const assert = require('assert');
  const EX = require('../runtime/extract');
  const RN = require('../../ui/renderer');
  const AUTH = '2026-12-08T10:00:00.000Z';
  const read = f => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const form = id => read(`forms/drafts/${id}.json`).questionnaire;
  const patientOf = b => b.entry.map(e => e.resource).find(r => r.resourceType === 'Patient').id;
  let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

  // the vendored files are the ones PROVENANCE.json names (the full check is scripts/verify-vendor.js)
  const prov = read('vendor/PROVENANCE.json');
  for (const p of ['vendor/case-app/import-core.js', 'vendor/case-app/map-resource.snippet.js']) ok(prov.files.some(f => f.path === p), 'vendored: ' + p);
  const M0 = loadSnippet();
  ok(typeof M0.mapResource === 'function' && M0.safeTs('2026-12-08T10:00:00.000Z') === '2026-12-08 10:00:00', 'the vendored mapping loads and runs');
  ok(M0.mapResource({ resourceType: 'Basic' }, 'x', '{}', 'b') === null, 'a type the case app does not store gives null');

  // the two apps' helper functions are the same text (so equal rows are not an accident of different parsing)
  { const cs = fs.readFileSync(path.join(ROOT, 'vendor', 'case-app', 'map-resource.snippet.js'), 'utf8'), ch = fs.readFileSync(path.join(ROOT, 'vendor', 'cohort-app', 'observation-case.snippet.js'), 'utf8');
    const strip = t => t.slice(t.indexOf(END) + END.length);
    const helpersCase = strip(cs).split('\n').filter(l => /^const (stripRef|cleanStr|safeNum|safeJson) =/.test(l)).join('\n'), helpersCohort = strip(ch).split('\n').filter(l => /^const (stripRef|cleanStr|safeNum|safeJson) =/.test(l)).join('\n');
    ok(helpersCase.length > 100 && helpersCase === helpersCohort, 'one-line helpers are identical in both apps');
    const block = (t, name) => { const a = t.indexOf('const ' + name + ' ='), b = t.indexOf('\nconst ', a + 1); return t.slice(a, b); };
    ok(block(strip(cs), 'safeDate') === block(strip(ch), 'safeDate') && block(strip(cs), 'safeTs') === block(strip(ch), 'safeTs'), 'safeDate and safeTs are identical in both apps');
    const pc = read('vendor/PROVENANCE.json'); ok(pc.files.some(f => f.path === 'vendor/cohort-app/observation-case.snippet.js'), 'cohort snippet is in PROVENANCE'); }

  // fill a starter form, extract, import
  const cases = [
    { name: 'DM2 HbA1c', record: 'fixtures/bundles/dm2-no-hba1c.json', formId: 'hba1c', answers: { '4548-4': '8.2' }, want: [{ code: '4548-4', value: 8.2, unit: '%' }] },
    { name: 'DM2 + HTN blood pressure', record: 'fixtures/bundles/dm2-htn.json', formId: 'blood-pressure', answers: { '8480-6': '151', '8462-4': '95' }, want: [{ code: '8480-6', value: 151, unit: 'mm[Hg]' }, { code: '8462-4', value: 95, unit: 'mm[Hg]' }] },
    { name: 'Fever temperature', record: 'fixtures/bundles/fever-no-temperature.json', formId: 'body-temperature', answers: { '8310-5': '38.5' }, want: [{ code: '8310-5', value: 38.5, unit: 'Cel' }] }
  ];
  for (const c of cases) {
    const q = form(c.formId), record = read(c.record), pid = patientOf(record);
    const raw = {}; for (const [code, v] of Object.entries(c.answers)) { const it = itemByCode(q, code); ok(it, `${c.name}: item for ${code}`); raw[it.linkId] = v; }
    const built = RN.buildResponse(q, raw, { authored: AUTH });
    ok(built.ok, `${c.name}: response builds`);
    const ex = EX.extract(q, built.response, { subject: `Patient/${pid}` });
    ok(ex.status === 'ok' && ex.observations.length === c.want.length, `${c.name}: extracted ${c.want.length} Observation(s)`);
    const before = JSON.stringify(record);
    const r = importRows(record, ex.bundle);
    ok(JSON.stringify(record) === before, `${c.name}: the record is not mutated`);
    ok(r.summary.types.Observation === (record.entry.filter(e => e.resource.resourceType === 'Observation').length + c.want.length), `${c.name}: the importer counts the new Observations`);
    ok(r.summary.patients.has(pid), `${c.name}: the patient is the one the Observations point to`);
    const mine = r.rows.filter(m => m[0] === 'observation' && String(m[1][0]).startsWith('vcf-'));
    ok(mine.length === c.want.length, `${c.name}: one table row per extracted Observation`);
    for (const w of c.want) {
      const m = mine.find(x => x[1][3] === w.code); ok(m, `${c.name}: row for ${w.code}`);
      const [key, v, counter] = m;
      ok(key === 'observation' && counter === 'observations', `${c.name}: goes to the observation table`);
      ok(v[1] === 'Observation' && v[2] === pid, `${c.name}: patient_id is ${pid}`);
      ok(v[4] === 'http://loinc.org', `${c.name}: code_system is LOINC`);
      ok(v[5] === w.value, `${c.name}: value ${w.value}`);
      ok(v[6] === w.unit, `${c.name}: unit is the UCUM code ${w.unit} (what the lab-range table is keyed by)`);
      ok(v[7] === '2026-12-08 10:00:00', `${c.name}: effective_date is the response's authored`);
      ok(v[8] && JSON.parse(v[8]).id === v[0] && v[9] === 'batch-test', `${c.name}: json_content and batch id carried`);
    }
    // T-080b: the cohort app maps the same Observations to the same rows
    const co = await cohortRows(r.entries.map(e => e.resource).filter(x => x.resourceType === 'Observation'));
    const coMine = co.rows.filter(x => String(x[1][0]).startsWith('vcf-'));
    ok(co.rows.every(x => x[0] === 'observation') && co.counts.observations === co.rows.length, `${c.name}: cohort app writes only to its observation table`);
    ok(coMine.length === mine.length && JSON.stringify(coMine.map(x => x[1])) === JSON.stringify(mine.map(x => x[1])), `${c.name}: cohort rows equal the case app's rows`);
    // deterministic: the same response gives the same rows
    ok(JSON.stringify(importRows(record, EX.extract(q, built.response, { subject: `Patient/${pid}` }).bundle).rows) === JSON.stringify(r.rows), `${c.name}: same response, same rows`);
  }

  // sensitivity: the checks above would notice these changes (so a pass means something)
  { const q = form('hba1c'), record = read('fixtures/bundles/dm2-no-hba1c.json'), pid = patientOf(record);
    const built = RN.buildResponse(q, { [itemByCode(q, '4548-4').linkId]: '8.2' }, { authored: AUTH });
    const ex = EX.extract(q, built.response, { subject: `Patient/${pid}` });
    const rowOf = b => importRows(record, b).rows.find(m => String(m[1][0]).startsWith('vcf-'))[1];
    const base = rowOf(ex.bundle);
    const tweak = f => { const b = JSON.parse(JSON.stringify(ex.bundle)); f(b.entry[0].resource); return rowOf(b); };
    ok(tweak(o => { o.valueQuantity.unit = '°C'; })[6] === '°C' && base[6] === '%', 'a display unit instead of UCUM would show up in the row');
    ok(tweak(o => { o.subject.reference = 'Patient/other'; })[2] === 'other', 'another subject would show up');
    ok(tweak(o => { o.code.coding.reverse(); o.code.coding.unshift({ system: 'http://example.org', code: 'x' }); })[3] === 'x', 'the importer reads only coding[0]: code order matters');
    ok(tweak(o => { delete o.valueQuantity; o.component = [{ valueQuantity: { value: 8.2, unit: '%' } }]; })[5] === null, 'a value inside component[] is ignored by the importer');
  }
  // T-082: the DM2 demonstrator end to end, with the repo's own relationship, record and committed Observations file
  { const SG = require('../runtime/suggest'), CX = require('../runtime/context'), PF = require('../runtime/prefill'), RS = require('../relationships/store');
    const ASOF = '2026-12-08', record = read('fixtures/prefill/dm2-with-hba1c.json'), rel = read('fixtures/relationships/dm2-hba1c.json'), q = form('hba1c');
    const forms = [{ id: 'hba1c', version: 1, status: 'draft' }];
    ok(rel.status === 'proposed' && rel.evidence.length === 0 && !('reviewedBy' in rel), 'DM2: the demo relationship is only proposed');
    ok(SG.suggestForBundle(record, [rel], { forms, asOf: ASOF }).suggestions.length === 0, 'DM2: nothing is suggested without demo mode');
    const sug = SG.suggestForBundle(record, [rel], { forms, asOf: ASOF, demo: true }).suggestions;
    ok(sug.length === 1 && sug[0].formId === 'hba1c' && sug[0].demo === true, 'DM2: demo mode suggests the HbA1c form, labelled demo');
    const pre = PF.prefill(q, CX.resolveContext(record, { asOf: ASOF }), { authored: AUTH });
    ok(pre.prefilled.length === 1 && JSON.stringify(Object.values(pre.raw)) === '["8.2"]', 'DM2: the form prefills the latest reading, 8.2');
    const built = RN.buildResponse(q, { [itemByCode(q, '4548-4').linkId]: '7.4' }, { authored: AUTH });
    const ex = EX.extract(q, built.response, { subject: `Patient/${patientOf(record)}` });
    const file = read('fixtures/bridge/dm2-hba1c-observations.json');
    ok(JSON.stringify(ex.bundle) === JSON.stringify(file), 'DM2: the committed Observations file is what extract() gives');
    const rows = importRows(record, file).rows.filter(m => m[0] === 'observation' && m[1][3] === '4548-4').map(m => m[1]);
    ok(JSON.stringify(rows.map(v => v[5]).sort()) === '[6.9,7.4,8.2]', 'DM2: the new value reaches the importer beside the two old ones');
    const mine = rows.find(v => v[5] === 7.4);
    ok(mine[2] === 'pt-dm2-a' && mine[6] === '%' && mine[7] === '2026-12-08 10:00:00', 'DM2: patient, unit and date of the new row');
    const after = JSON.parse(JSON.stringify(record)); after.entry = after.entry.concat(file.entry.map(e => ({ resource: e.resource })));
    const again = SG.suggestForBundle(after, [rel], { forms, asOf: ASOF, demo: true });
    ok(again.suggestions.length === 0 && again.suppressed.length === 1, 'DM2: with the new value on file the form is not suggested again');
  }
  console.log(`roundtrip selftest OK (${n} checks)`);
}

module.exports = { loadSnippet, importRows, itemByCode, cohortRows };
if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/bridge/roundtrip.js --selftest');
}

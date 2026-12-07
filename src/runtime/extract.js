#!/usr/bin/env node
'use strict';
// VCF extract (T-073). PROTOTYPE. Synthetic data only. Not for clinical use.
// SIMPLE OBSERVATION-BASED EXTRACTION, not SDC `$extract` (PLAN section 3): turn a completed QuestionnaireResponse into a FHIR R4 Bundle of Observations,
// using only what the form itself declares (item code, UCUM unit, the observationExtract flag). No expressions, no conversion, nothing guessed.
//   extract(questionnaire, response, { subject? })  ->  result     (pure: no clock, no network, no randomness, inputs never mutated, result shares nothing with the inputs)
//     questionnaire  the SDC Questionnaire (form.questionnaire), in VCF's v1 subset (F-018)
//     response       a QuestionnaireResponse, e.g. from ui/renderer.js; must be `completed` or `amended`
//     subject        optional `Patient/<id>`. Used only when the response has no subject (the Fill page builds responses without one). If both exist they must agree.
// result = {
//   status: 'ok' | 'nothing-to-extract' | 'refused', code?, message?, errors?,        // refused: nothing is extracted, `code` says why
//   questionnaire: 'url|version' | null,
//   observations: [{ linkId, id, concept, value, unit }],                              // in questionnaire order
//   skipped: [{ linkId, reason, message }],                                            // every item marked for extraction that was NOT extracted, with why
//   bundle: Bundle | null                                                              // collection Bundle of Observations only (no Patient, no QuestionnaireResponse)
// }
// Shape of each Observation (F-043), written for the sibling analytics importers (docs/REUSE-MAP.md 2d):
//   - `code.coding[0]` is the item's LOINC code (the importers read only coding[0]); other item codes follow it.
//   - the value is a top-level `valueQuantity` {value, unit, system: UCUM, code}, `unit` = the UCUM code (the importers read `.unit`); never `component[]`.
//   - `subject.reference` is `Patient/<id>`, `effectiveDateTime` is the response's `authored` as written, `status` final (completed) or amended (amended).
//   - `id` = `vcf-<12 hex of sha256 of the canonical response>-<n>`: the same response always gives the same ids, a changed response gives new ones.
//   - `category` from the item's item-kind: measurement -> vital-signs, lab -> laboratory, otherwise omitted (as in fixtures/bundles/).
// Refusal codes: bad-input, unsupported-form, bad-response, wrong-form, not-final, no-subject, subject-mismatch.
// Skip reasons: type-not-extractable (only decimal and integer), no-answer, bad-answer, no-unit, no-loinc-code.
// Blood pressure comes out as two Observations (systolic 8480-6, diastolic 8462-4), never as a panel with components.
// Self-test:  node src/runtime/extract.js --selftest
// CLI:        node src/runtime/extract.js --form forms/drafts/hba1c.json --response response.json [--subject Patient/p1] [--out bundle.json]
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const R = require('../../ui/renderer.js');

const UNIT_EXT = 'http://hl7.org/fhir/StructureDefinition/questionnaire-unit';
const EXTRACT_EXT = 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-observationExtract';
const KIND_EXT = 'urn:vcf:extension:item-kind';
const UCUM = 'http://unitsofmeasure.org';
const LOINC = 'http://loinc.org';
const CATEGORY_SYSTEM = 'http://terminology.hl7.org/CodeSystem/observation-category';
const TAG = { system: 'urn:vcf:tag', code: 'synthetic', display: 'Synthetic test data, not a real patient' };
const SUBJECT_RE = /^Patient\/[A-Za-z0-9.-]{1,64}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const CATEGORY_OF = { measurement: 'vital-signs', lab: 'laboratory' };
const MESSAGES = {
  'type-not-extractable': 'only decimal and integer items are extracted',
  'no-answer': 'the item was not answered',
  'bad-answer': 'the answer is not one number of the item\'s type',
  'no-unit': 'the item declares no UCUM unit, so no unit is invented',
  'no-loinc-code': 'the item carries no LOINC code'
};

const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = x => typeof x === 'string' && x !== '';
const clone = x => JSON.parse(JSON.stringify(x));
const canon = x => Array.isArray(x) ? '[' + x.map(canon).join(',') + ']' : isObj(x) ? '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + canon(x[k])).join(',') + '}' : JSON.stringify(x);
const ext = (it, url) => (Array.isArray(it.extension) ? it.extension : []).find(e => isObj(e) && e.url === url);
const flagged = it => { const e = ext(it, EXTRACT_EXT); return !!e && e.valueBoolean === true; };
const refuse = (code, message, extra) => ({ status: 'refused', code, message, questionnaire: null, observations: [], skipped: [], bundle: null, ...extra });
const validDateTime = s => isStr(s) && DATETIME_RE.test(s) && !Number.isNaN(Date.parse(s));

function walk(items, out) { (Array.isArray(items) ? items : []).forEach(it => { if (isObj(it)) { out.push(it); walk(it.item, out); } }); return out; }

function extract(questionnaire, response, options) {
  if (arguments.length > 3) throw new TypeError('extract takes (questionnaire, response, options?)');
  const opts = options === undefined ? {} : options;
  if (!isObj(opts)) throw new TypeError('options must be an object');
  Object.keys(opts).forEach(k => { if (k !== 'subject') throw new TypeError(`unknown option "${k}"`); });
  if (opts.subject !== undefined && !(typeof opts.subject === 'string' && SUBJECT_RE.test(opts.subject))) throw new TypeError('subject must be "Patient/<id>"');

  if (!isObj(questionnaire)) return refuse('bad-input', 'the questionnaire must be an object');
  if (!isObj(response)) return refuse('bad-response', 'the response must be an object');
  const q = clone(questionnaire), qr = clone(response);
  const canonical = isStr(q.url) && isStr(q.version) ? `${q.url}|${q.version}` : null;

  if (qr.resourceType === 'QuestionnaireResponse' && canonical && isStr(qr.questionnaire) && qr.questionnaire !== canonical) {
    return refuse('wrong-form', `the response is for "${qr.questionnaire}", not for "${canonical}"`, { questionnaire: canonical });
  }
  let check;
  try { check = R.validateResponse(q, qr); } catch (e) { return refuse('unsupported-form', 'the form is outside the v1 item subset: ' + (e && e.message ? e.message : 'unreadable'), { questionnaire: canonical }); }
  if (!check.ok) return refuse('bad-response', 'the response is not valid for this form', { questionnaire: canonical, errors: check.errors.map(e => ({ code: e.code, path: e.path, message: e.message })) });
  if (qr.status !== 'completed' && qr.status !== 'amended') return refuse('not-final', `a response with status "${qr.status}" is never extracted (only completed or amended)`, { questionnaire: canonical });

  const responseSubject = isObj(qr.subject) && typeof qr.subject.reference === 'string' ? qr.subject.reference : null;
  if (responseSubject !== null && !SUBJECT_RE.test(responseSubject)) return refuse('no-subject', 'the response subject is not "Patient/<id>"', { questionnaire: canonical });
  if (responseSubject !== null && opts.subject !== undefined && responseSubject !== opts.subject) return refuse('subject-mismatch', 'the response subject and the subject option differ', { questionnaire: canonical });
  const subject = responseSubject !== null ? responseSubject : (opts.subject !== undefined ? opts.subject : null);
  if (subject === null) return refuse('no-subject', 'the response has no subject and none was given; the analytics importers need Patient/<id>', { questionnaire: canonical });
  if (!validDateTime(qr.authored)) return refuse('bad-response', 'authored must be an ISO dateTime with a time zone', { questionnaire: canonical });

  const answers = {};
  walk(qr.item, []).forEach(it => { if (isStr(it.linkId) && Array.isArray(it.answer)) answers[it.linkId] = it.answer; });
  const hash = crypto.createHash('sha256').update(canon(qr)).digest('hex').slice(0, 12);
  const obsStatus = qr.status === 'amended' ? 'amended' : 'final';

  const observations = [], skipped = [], entries = [];
  const skip = (linkId, reason) => skipped.push({ linkId, reason, message: MESSAGES[reason] });
  walk(q.item, []).filter(flagged).forEach(it => {
    if (it.type !== 'decimal' && it.type !== 'integer') return skip(it.linkId, 'type-not-extractable');
    const given = answers[it.linkId];
    if (given === undefined || given.length === 0) return skip(it.linkId, 'no-answer');
    const key = it.type === 'decimal' ? 'valueDecimal' : 'valueInteger';
    const a = given[0];
    if (given.length !== 1 || !isObj(a) || Object.keys(a).length !== 1 || typeof a[key] !== 'number' || !Number.isFinite(a[key]) || (it.type === 'integer' && !Number.isInteger(a[key]))) return skip(it.linkId, 'bad-answer');
    const u = ext(it, UNIT_EXT);
    if (!u || !isObj(u.valueCoding) || u.valueCoding.system !== UCUM || !isStr(u.valueCoding.code)) return skip(it.linkId, 'no-unit');
    const codes = (Array.isArray(it.code) ? it.code : []).filter(c => isObj(c) && isStr(c.system) && isStr(c.code));
    const ordered = codes.filter(c => c.system === LOINC).concat(codes.filter(c => c.system !== LOINC));
    if (ordered.length === 0 || ordered[0].system !== LOINC) return skip(it.linkId, 'no-loinc-code');
    const coding = ordered.map(c => ({ system: c.system, code: c.code, ...(isStr(c.display) ? { display: c.display } : {}) }));
    const kind = ext(it, KIND_EXT);
    const cat = kind && CATEGORY_OF[kind.valueCode];
    const id = `vcf-${hash}-${observations.length + 1}`;
    const unit = u.valueCoding.code;
    const obs = {
      resourceType: 'Observation', id, status: obsStatus,
      ...(cat ? { category: [{ coding: [{ system: CATEGORY_SYSTEM, code: cat }] }] } : {}),
      code: { coding }, subject: { reference: subject }, effectiveDateTime: qr.authored,
      valueQuantity: { value: a[key], unit, system: UCUM, code: unit }
    };
    observations.push({ linkId: it.linkId, id, concept: `${coding[0].system}|${coding[0].code}`, value: a[key], unit });
    entries.push({ fullUrl: `http://example.org/fhir/Observation/${id}`, resource: obs });
  });

  if (entries.length === 0) return { status: 'nothing-to-extract', questionnaire: canonical, observations: [], skipped, bundle: null };
  return { status: 'ok', questionnaire: canonical, observations, skipped, bundle: { resourceType: 'Bundle', type: 'collection', meta: { tag: [{ ...TAG }] }, entry: entries } };
}

// Structural check of an extracted Bundle: what the analytics importers and VCF's own context resolver depend on. Not a FHIR validator.
function checkExtracted(bundle) {
  const errors = [], err = (code, p, message) => errors.push({ code, path: p, message });
  if (!isObj(bundle)) { err('not-object', '$', 'a Bundle must be an object'); return { ok: false, errors }; }
  if (bundle.resourceType !== 'Bundle') err('bad-resource-type', '$.resourceType', 'resourceType must be "Bundle"');
  if (bundle.type !== 'collection') err('bad-bundle-type', '$.type', 'type must be "collection"');
  if (!Array.isArray(bundle.entry) || bundle.entry.length === 0) { err('no-entries', '$.entry', 'the Bundle needs at least one entry'); return { ok: false, errors }; }
  const seen = new Set();
  bundle.entry.forEach((e, i) => {
    const p = `$.entry[${i}].resource`, r = isObj(e) ? e.resource : null;
    if (!isObj(r) || r.resourceType !== 'Observation') return err('not-observation', p, 'only Observations are allowed');
    const allowed = ['resourceType', 'id', 'status', 'category', 'code', 'subject', 'effectiveDateTime', 'valueQuantity'];
    Object.keys(r).forEach(k => { if (!allowed.includes(k)) err(k === 'component' ? 'has-component' : 'unknown-field', `${p}.${k}`, `"${k}" is not allowed (the importers ignore component[] and unknown elements)`); });
    if (!isStr(r.id) || !/^[A-Za-z0-9.-]{1,64}$/.test(r.id)) err('bad-id', `${p}.id`, 'id must be 1-64 characters of A-Z a-z 0-9 . -');
    else if (seen.has(r.id)) err('duplicate-id', `${p}.id`, 'duplicate id'); else seen.add(r.id);
    if (r.status !== 'final' && r.status !== 'amended') err('bad-status', `${p}.status`, 'status must be final or amended');
    const c0 = isObj(r.code) && Array.isArray(r.code.coding) ? r.code.coding[0] : null;
    if (!isObj(c0) || c0.system !== LOINC || !isStr(c0.code)) err('no-loinc-first', `${p}.code.coding[0]`, 'coding[0] must be a LOINC code');
    if (!isObj(r.subject) || typeof r.subject.reference !== 'string' || !SUBJECT_RE.test(r.subject.reference)) err('bad-subject', `${p}.subject`, 'subject.reference must be "Patient/<id>"');
    if (!validDateTime(r.effectiveDateTime)) err('bad-date', `${p}.effectiveDateTime`, 'effectiveDateTime must be an ISO dateTime with a time zone');
    const v = r.valueQuantity;
    if (!isObj(v) || typeof v.value !== 'number' || !Number.isFinite(v.value)) err('bad-value', `${p}.valueQuantity.value`, 'a top-level numeric valueQuantity is required');
    else if (v.system !== UCUM || !isStr(v.code) || v.unit !== v.code) err('bad-unit', `${p}.valueQuantity`, 'unit and code must both be the UCUM code, system UCUM');
  });
  return { ok: errors.length === 0, errors };
}

module.exports = { extract, checkExtracted, MESSAGES };

// ---------------------------------------------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const { checkBundle } = require('./bundle-check');
  const { resolveContext } = require('./context');
  const ROOT = path.resolve(__dirname, '..', '..');
  const form = id => JSON.parse(fs.readFileSync(path.join(ROOT, 'forms', 'drafts', id + '.json'), 'utf8')).questionnaire;
  const bundleOf = f => JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'bundles', f + '.json'), 'utf8'));
  const AUTH = '2026-12-07T09:00:00Z';
  const mk = (q, raw, o) => { const b = R.buildResponse(q, raw, Object.assign({ authored: AUTH, subject: 'Patient/p1' }, o)); assert.ok(b.ok, JSON.stringify(b.errors)); return b.response; };
  const deepFreeze = x => { if (x && typeof x === 'object' && !Object.isFrozen(x)) { Object.freeze(x); Object.values(x).forEach(deepFreeze); } return x; };
  const obsOf = r => r.bundle.entry.map(e => e.resource);
  let checks = 0;
  const ok = (c, m) => { checks++; assert.ok(c, m); };
  const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

  // 1. temperature: one valid Observation with LOINC code, UCUM unit, value and date (the Done-when line)
  const tq = form('body-temperature');
  const t = extract(tq, mk(tq, { 'body-temperature': '38.5' }));
  eq(t.status, 'ok'); eq(t.skipped, []); eq(t.observations.length, 1);
  const to = obsOf(t)[0];
  ok(/^vcf-[0-9a-f]{12}-1$/.test(to.id), 'id ' + to.id);
  eq(to, {
    resourceType: 'Observation', id: to.id, status: 'final',
    category: [{ coding: [{ system: CATEGORY_SYSTEM, code: 'vital-signs' }] }],
    code: { coding: [{ system: LOINC, code: '8310-5', display: 'Body temperature' }] },
    subject: { reference: 'Patient/p1' }, effectiveDateTime: AUTH,
    valueQuantity: { value: 38.5, unit: 'Cel', system: UCUM, code: 'Cel' }
  });
  eq(t.observations[0], { linkId: 'body-temperature', id: to.id, concept: 'http://loinc.org|8310-5', value: 38.5, unit: 'Cel' });
  eq(t.questionnaire, 'urn:vcf:questionnaire:body-temperature|1');
  eq(t.bundle.meta.tag[0].code, 'synthetic'); eq(t.bundle.type, 'collection');
  ok(checkExtracted(t.bundle).ok, JSON.stringify(checkExtracted(t.bundle).errors));

  // 2. deterministic: same input, same bytes; changed response, new ids; no clock or randomness
  const t2 = extract(tq, mk(tq, { 'body-temperature': '38.5' }));
  eq(JSON.stringify(t2), JSON.stringify(t));
  ok(extract(tq, mk(tq, { 'body-temperature': '38.6' })).observations[0].id !== to.id, 'a changed response must give a new id');
  ok(extract(tq, mk(tq, { 'body-temperature': '38.5' }, { id: 'other' })).observations[0].id !== to.id, 'the response id is part of the hash');

  // 3. blood pressure: two Observations, no component, in questionnaire order
  const bq = form('blood-pressure');
  const bp = extract(bq, mk(bq, { systolic: '138', diastolic: '86' }));
  eq(bp.status, 'ok'); eq(bp.observations.map(o => o.concept), ['http://loinc.org|8480-6', 'http://loinc.org|8462-4']);
  eq(bp.observations.map(o => o.value), [138, 86]); eq(bp.observations.map(o => o.unit), ['mm[Hg]', 'mm[Hg]']);
  eq(obsOf(bp).map(o => o.id.slice(-2)), ['-1', '-2']);
  ok(obsOf(bp).every(o => !('component' in o) && o.valueQuantity.system === UCUM), 'no component, UCUM');
  ok(checkExtracted(bp.bundle).ok);

  // 4. HbA1c: laboratory category, unit %
  const hq = form('hba1c');
  const h = extract(hq, mk(hq, { hba1c: '8.2' }), {});
  eq(h.status, 'ok'); eq(obsOf(h)[0].category[0].coding[0].code, 'laboratory'); eq(obsOf(h)[0].valueQuantity.unit, '%'); eq(obsOf(h)[0].valueQuantity.value, 8.2);

  // 5. subject: option used only when the response has none; both must agree; a bad one is refused
  const noSubj = mk(tq, { 'body-temperature': '37.0' }, { subject: undefined });
  eq(extract(tq, noSubj).code, 'no-subject');
  eq(extract(tq, noSubj, { subject: 'Patient/abc' }).bundle.entry[0].resource.subject.reference, 'Patient/abc');
  eq(extract(tq, mk(tq, { 'body-temperature': '37.0' }), { subject: 'Patient/p1' }).status, 'ok');
  eq(extract(tq, mk(tq, { 'body-temperature': '37.0' }), { subject: 'Patient/p2' }).code, 'subject-mismatch');
  const badSubj = mk(tq, { 'body-temperature': '37.0' }); badSubj.subject = { reference: 'Patient/../x' };
  eq(extract(tq, badSubj).code, 'no-subject');
  for (const bad of ['p1', 'Patient/', 'Patient/a b', 'Patient/' + 'x'.repeat(65), 5, null]) assert.throws(() => extract(tq, noSubj, { subject: bad }), TypeError, String(bad));
  assert.throws(() => extract(tq, noSubj, { colour: 'red' }), TypeError); assert.throws(() => extract(tq, noSubj, []), TypeError);
  checks += 8;

  // 6. refusals: nothing is extracted and the reason is named
  const refused = (q, r, code, o) => { const x = extract(q, r, o); eq(x.status, 'refused', code); eq(x.code, code); eq(x.bundle, null); eq(x.observations, []); ok(typeof x.message === 'string' && x.message.length > 0); return x; };
  refused(tq, mk(tq, {}, { status: 'in-progress' }), 'not-final');
  refused(tq, mk(tq, { 'body-temperature': '38.5' }, { status: 'in-progress' }), 'not-final');
  refused(tq, mk(tq, { 'body-temperature': '38.5' }, { status: 'entered-in-error' }), 'not-final');
  refused(tq, mk(bq, { systolic: '120', diastolic: '80' }), 'wrong-form');
  refused(tq, 'text', 'bad-response'); refused(tq, null, 'bad-response'); refused(tq, [], 'bad-response');
  refused(null, mk(tq, { 'body-temperature': '38.5' }), 'bad-input'); refused([], mk(tq, { 'body-temperature': '38.5' }), 'bad-input');
  const stray = mk(tq, { 'body-temperature': '38.5' }); stray.extra = 1; refused(tq, stray, 'bad-response');
  const wrongType = mk(tq, { 'body-temperature': '38.5' }); wrongType.item[0].answer = [{ valueString: 'hot' }]; refused(tq, wrongType, 'bad-response');
  const noItem = mk(tq, { 'body-temperature': '38.5' }); noItem.item = []; refused(tq, noItem, 'bad-response');
  const rt = mk(tq, { 'body-temperature': '38.5' }); rt.resourceType = 'Other'; refused(tq, rt, 'bad-response');
  const weird = clone(tq); weird.item[0].type = 'reference'; refused(weird, mk(tq, { 'body-temperature': '38.5' }), 'unsupported-form');
  const noAuth = mk(tq, { 'body-temperature': '38.5' }); delete noAuth.authored; refused(tq, noAuth, 'bad-response');
  const amended = extract(tq, mk(tq, { 'body-temperature': '38.5' }, { status: 'amended' })); eq(amended.status, 'ok'); eq(obsOf(amended)[0].status, 'amended');

  // 7. skips: each marked item that is not extracted says why
  const variant = (_unused, raw, mut) => { const q = clone(hq); mut(q.item[0]); return extract(q, mk(q, raw)); };
  const dropExt = (it, url) => { it.extension = it.extension.filter(e => e.url !== url); };
  const s1 = variant(0, { hba1c: '7.0' }, it => dropExt(it, UNIT_EXT)); eq(s1.status, 'nothing-to-extract'); eq(s1.skipped.map(s => s.reason), ['no-unit']); eq(s1.bundle, null);
  const s2 = variant(0, { hba1c: '7.0' }, it => { it.code[0].system = 'http://snomed.info/sct'; }); eq(s2.skipped.map(s => s.reason), ['no-loinc-code']);
  const s3 = variant(0, { hba1c: '7.0' }, it => { it.extension.find(e => e.url === EXTRACT_EXT).valueBoolean = false; }); eq(s3.status, 'nothing-to-extract'); eq(s3.skipped, []);
  const s4 = variant(0, { hba1c: '7.0' }, it => dropExt(it, EXTRACT_EXT)); eq(s4.status, 'nothing-to-extract'); eq(s4.skipped, []);
  const s5 = variant(0, { hba1c: 'true' }, it => { it.type = 'boolean'; }); eq(s5.status, 'nothing-to-extract'); eq(s5.skipped.map(s => s.reason), ['type-not-extractable']);
  const s6 = variant(0, {}, it => { it.required = false; }); eq(s6.skipped.map(s => s.reason), ['no-answer']);
  const s7 = variant(0, { hba1c: '7.0' }, it => { it.extension.find(e => e.url === UNIT_EXT).valueCoding.system = 'http://example.org/units'; }); eq(s7.skipped.map(s => s.reason), ['no-unit']);
  const optBp = clone(bq); optBp.item[0].item[1].required = false;
  const s8 = extract(optBp, mk(optBp, { systolic: '120' })); eq(s8.status, 'ok'); eq(s8.observations.length, 1); eq(s8.skipped, [{ linkId: 'diastolic', reason: 'no-answer', message: MESSAGES['no-answer'] }]);
  const twoAnswers = mk(tq, { 'body-temperature': '38.5' }); twoAnswers.item[0].answer.push({ valueDecimal: 39 });
  refused(tq, twoAnswers, 'bad-response');
  const lo = clone(hq); lo.item[0].code = [{ system: 'http://snomed.info/sct', code: '1', display: 'x' }, { system: LOINC, code: '4548-4', display: 'HbA1c' }];
  eq(obsOf(extract(lo, mk(lo, { hba1c: '6.1' })))[0].code.coding.map(c => c.system), [LOINC, 'http://snomed.info/sct']);

  // 8. inputs never mutated, result shares nothing with them, frozen inputs work
  const fq = deepFreeze(clone(bq)), fr = deepFreeze(mk(bq, { systolic: '120', diastolic: '80' })), snap = JSON.stringify([fq, fr]);
  const f1 = extract(fq, fr, { subject: 'Patient/p1' }); eq(f1.status, 'ok'); eq(JSON.stringify([fq, fr]), snap);
  f1.bundle.entry[0].resource.valueQuantity.value = 999; f1.observations[0].value = 999;
  eq(JSON.stringify(extract(fq, fr, { subject: 'Patient/p1' }).bundle.entry[0].resource.valueQuantity.value), '120');

  // 9. checkExtracted refuses what the importers cannot use
  const good = () => clone(t.bundle);
  const bad = (name, mut, code) => { const b = good(); mut(b); const c = checkExtracted(b); ok(!c.ok && c.errors.some(e => e.code === code), `${name}: ${JSON.stringify(c.errors)}`); };
  bad('not collection', b => { b.type = 'transaction'; }, 'bad-bundle-type');
  bad('no entries', b => { b.entry = []; }, 'no-entries');
  bad('patient in bundle', b => { b.entry.push({ resource: { resourceType: 'Patient', id: 'p1' } }); }, 'not-observation');
  bad('component', b => { b.entry[0].resource.component = []; }, 'has-component');
  bad('unknown field', b => { b.entry[0].resource.note = []; }, 'unknown-field');
  bad('snomed first', b => { b.entry[0].resource.code.coding[0].system = 'http://snomed.info/sct'; }, 'no-loinc-first');
  bad('bad subject', b => { b.entry[0].resource.subject.reference = 'p1'; }, 'bad-subject');
  bad('no date', b => { delete b.entry[0].resource.effectiveDateTime; }, 'bad-date');
  bad('date without zone', b => { b.entry[0].resource.effectiveDateTime = '2026-12-07T09:00:00'; }, 'bad-date');
  bad('no value', b => { delete b.entry[0].resource.valueQuantity; }, 'bad-value');
  bad('NaN value', b => { b.entry[0].resource.valueQuantity.value = NaN; }, 'bad-value');
  bad('display unit', b => { b.entry[0].resource.valueQuantity.unit = '°C'; }, 'bad-unit');
  bad('wrong unit system', b => { b.entry[0].resource.valueQuantity.system = 'http://example.org'; }, 'bad-unit');
  bad('bad status', b => { b.entry[0].resource.status = 'preliminary'; }, 'bad-status');
  bad('bad id', b => { b.entry[0].resource.id = 'a b'; }, 'bad-id');
  bad('duplicate id', b => { b.entry.push(clone(b.entry[0])); }, 'duplicate-id');
  for (const junk of [null, 5, 'x', [], {}]) ok(!checkExtracted(junk).ok, 'junk');

  // 10. round trip into VCF's own reader: the extracted Observations sit in a synthetic record, pass the Bundle check and are read as the latest value
  const rec = bundleOf('fever-no-temperature');
  const pid = rec.entry.map(e => e.resource).find(r => r.resourceType === 'Patient').id;
  const rq = tq, rr = mk(rq, { 'body-temperature': '38.5' }, { subject: 'Patient/' + pid });
  const ex = extract(rq, rr);
  const merged = clone(rec); ex.bundle.entry.forEach(e => merged.entry.push(clone(e)));
  const bc = checkBundle(merged); ok(bc.ok, JSON.stringify(bc.errors));
  const ctx = resolveContext(merged, { asOf: '2026-12-08' });
  eq(ctx.status, 'ok');
  const seen = ctx.observations['http://loinc.org|8310-5'];
  ok(seen && seen.value === 38.5 && seen.unit === 'Cel', 'the context reads the extracted temperature: ' + JSON.stringify(seen));
  const mergedBp = clone(bundleOf('htn-only')); const pid2 = mergedBp.entry.map(e => e.resource).find(r => r.resourceType === 'Patient').id;
  extract(bq, mk(bq, { systolic: '151', diastolic: '95' }, { subject: 'Patient/' + pid2 })).bundle.entry.forEach(e => mergedBp.entry.push(clone(e)));
  ok(checkBundle(mergedBp).ok, JSON.stringify(checkBundle(mergedBp).errors));
  const c2 = resolveContext(mergedBp, { asOf: '2026-12-08' });
  ok(c2.observations['http://loinc.org|8480-6'].value === 151 && c2.observations['http://loinc.org|8462-4'].value === 95, 'blood pressure read back as two values');

  // 11. no network or storage code in this module, and no order-like wording in its messages
  const src = fs.readFileSync(__filename, 'utf8').split('// -----')[0];
  ok(!/require\(['"](http|https|net|child_process)['"]\)|\bfetch\(|XMLHttpRequest|Date\.now|new Date\(|Math\.random/.test(src), 'no network, clock or randomness');
  const { orderLikeWords } = require('./explain');
  Object.values(MESSAGES).forEach(m => eq(orderLikeWords(m), [], 'order-like words in: ' + m));

  console.log(`extract selftest OK (${checks} checks)`);
}

function cli(argv) {
  const get = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const formFile = get('--form'), respFile = get('--response'), out = get('--out'), subject = get('--subject');
  if (!formFile || !respFile) { console.error('usage: node src/runtime/extract.js --form FORM.json --response RESPONSE.json [--subject Patient/ID] [--out BUNDLE.json]'); process.exit(2); }
  const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  let form, resp;
  try { form = readJson(formFile); resp = readJson(respFile); } catch (e) { console.error('error: cannot read a file: ' + e.message); process.exit(2); }
  const q = form && form.resourceType === 'Questionnaire' ? form : form && form.questionnaire;
  let r;
  try { r = extract(q, resp, subject ? { subject } : {}); } catch (e) { console.error('error: ' + e.message); process.exit(2); }
  if (r.status !== 'ok') { console.error(JSON.stringify({ status: r.status, code: r.code, message: r.message, skipped: r.skipped }, null, 2)); process.exit(1); }
  const text = JSON.stringify(r.bundle, null, 2) + '\n';
  if (out) { fs.writeFileSync(out, text, { flag: 'wx' }); console.error(`wrote ${out} (${r.observations.length} Observation(s); skipped ${r.skipped.length})`); } else process.stdout.write(text);
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest(); else cli(process.argv.slice(2));
}

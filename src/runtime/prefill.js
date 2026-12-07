#!/usr/bin/env node
'use strict';
// VCF prefill (T-071). PROTOTYPE. Synthetic data only. Not for clinical use.
// SIMPLE PREFILL, not SDC `$populate` (PLAN section 3): copy the latest value of an Observation into a form item that carries the SAME code. No expressions, no CQL, no unit conversion.
//   prefill(questionnaire, context, { authored? })  ->  result        (pure: no clock, no network, inputs never mutated, result shares nothing with the inputs)
//     questionnaire  a Questionnaire in VCF's v1 subset (F-018), e.g. form.questionnaire
//     context        a resolved context from resolveContext (T-061); only context.observations and context.patient are read
//     authored       ISO dateTime with a time zone; the renderer never reads the clock, and neither does this. Without it no QuestionnaireResponse is built.
//     The response is always "in-progress": a prefilled form is never "completed"; the person confirms and submits (T-072). Any other option is refused.
// result = {
//   status: 'ok' | 'insufficient-context' | 'unsupported-form', reason?,
//   questionnaire: 'url|version' | null,
//   prefilled: [{ linkId, text?, concept, value, unit, source: { observationId, date, ageDays, viaPanel } }],     // in questionnaire order
//   leftEmpty: [{ linkId, reason, message, concept? }],       // every answerable item that was NOT filled, with why (explainability); these stay empty for the person
//   raw: { [linkId]: 'text' },                                // what ui/renderer.js takes as input (only the prefilled items)
//   response: QuestionnaireResponse | null                    // in-progress, only if `authored` was given and something was prefilled
// }
// Rules (F-034), each one a reason in `leftEmpty` when it stops an item:
//  - no-code: the item carries no code.   no-observation: none of the item's codes has an Observation in the context (the context already keeps the LATEST usable one).
//  - type-not-prefillable: only decimal, integer and quantity items are prefilled (an Observation value is a number); boolean, date, string, choice are never guessed.
//  - value-type-mismatch: the Observation value is not a number (string, coded, range, ratio, panel header...).
//  - unit-mismatch: the item's declared UCUM unit (F-017) must equal the Observation's unit exactly; no conversion (a value in mmol/mol never lands in a "%" item). Item without a unit needs an Observation without one.
//  - not-a-whole-number: an integer item never gets a rounded value.   not-representable: numbers that would print in exponent form are not copied.
//  - future-dated: an Observation dated after the context's asOf is not used.
//  - Several codes on one item: the first code (in item order) that has an Observation is used.
//  Prefilled values are PROPOSALS: `source.date` and `source.ageDays` are returned so the screen can show how old each value is (T-072). There is no age cut-off in v1 (backlog).
// Self-test:  node src/runtime/prefill.js --selftest
const path = require('path');
const { toMs } = require('./context');
const R = require('../../ui/renderer.js');

const UNIT_EXT = 'http://hl7.org/fhir/StructureDefinition/questionnaire-unit';
const NUMERIC = ['decimal', 'integer', 'quantity'];
const DAY = 86400000;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
const MESSAGES = {
  'no-code': 'the item carries no code, so there is nothing to match',
  'no-observation': 'no usable Observation with this code in the context',
  'type-not-prefillable': 'only decimal, integer and quantity items are prefilled',
  'value-type-mismatch': 'the Observation value is not a plain number',
  'unit-mismatch': 'the Observation unit is not the unit the item declares (no conversion is done)',
  'not-a-whole-number': 'the item takes a whole number and the Observation value is not one',
  'not-representable': 'the number cannot be written in plain decimal form',
  'future-dated': 'the Observation is dated after the date this context is read at',
  'not-accepted-by-form': 'the form refused the value'
};

const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clone = x => JSON.parse(JSON.stringify(x));
const unitOf = it => {
  const e = (Array.isArray(it.extension) ? it.extension : []).find(x => isObj(x) && x.url === UNIT_EXT && isObj(x.valueCoding));
  return e && typeof e.valueCoding.code === 'string' ? e.valueCoding.code : null;
};
const codesOf = it => (Array.isArray(it.code) ? it.code : []).filter(c => isObj(c) && typeof c.system === 'string' && typeof c.code === 'string').map(c => `${c.system}|${c.code}`);
const finish = (status, reason, extra) => ({ status, ...(reason ? { reason } : {}), questionnaire: null, prefilled: [], leftEmpty: [], raw: {}, response: null, ...extra });

function prefill(questionnaire, context, options) {
  const opts = options === undefined ? {} : options;
  if (!isObj(opts)) throw new TypeError('options must be an object');
  for (const k of Object.keys(opts)) if (k !== 'authored') throw new TypeError(`unknown option "${k}" (only authored is accepted)`);
  const { authored } = opts;
  if (authored !== undefined && (typeof authored !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(authored) || toMs(authored) === null)) throw new TypeError('authored must be an ISO dateTime with a time zone');

  try { R.checkSubset(questionnaire); }
  catch (e) { return finish('unsupported-form', e && e.message ? String(e.message) : 'the form is outside the supported subset'); }
  const q = questionnaire, canonical = `${q.url}|${q.version}`;
  if (!isObj(context) || context.status !== 'ok' || !isObj(context.observations)) {
    return finish('insufficient-context', isObj(context) && typeof context.reason === 'string' ? context.reason : 'no usable resolved context', { questionnaire: canonical });
  }
  const asOfMs = typeof context.asOf === 'string' ? toMs(context.asOf) : null;

  const prefilled = [], leftEmpty = [], raw = {}, items = [];
  (function walk(list) {
    for (const it of list) {
      if (it.type === 'display') continue;
      if (it.type === 'group') { walk(Array.isArray(it.item) ? it.item : []); continue; }
      items.push(it);
    }
  })(q.item);

  for (const it of items) {
    const codes = codesOf(it);
    const skip = (reason, concept) => leftEmpty.push({ linkId: it.linkId, reason, message: MESSAGES[reason], ...(concept ? { concept } : {}) });
    if (!codes.length) { skip('no-code'); continue; }
    const concept = codes.find(c => has(context.observations, c) && isObj(context.observations[c]));
    if (concept === undefined) { skip('no-observation'); continue; }
    if (!NUMERIC.includes(it.type)) { skip('type-not-prefillable', concept); continue; }
    const ob = context.observations[concept];
    const v = ob.value;
    if (!['quantity', 'integer'].includes(ob.valueType) || typeof v !== 'number' || !Number.isFinite(v)) { skip('value-type-mismatch', concept); continue; }
    const want = unitOf(it), have = typeof ob.unit === 'string' && ob.unit ? ob.unit : null;
    if (want !== have) { skip('unit-mismatch', concept); continue; }
    if (it.type === 'integer' && !Number.isInteger(v)) { skip('not-a-whole-number', concept); continue; }
    if (!PLAIN_NUMBER.test(String(v))) { skip('not-representable', concept); continue; }
    const obMs = typeof ob.date === 'string' ? toMs(ob.date) : null;
    if (asOfMs !== null && obMs !== null && obMs > asOfMs) { skip('future-dated', concept); continue; }
    raw[it.linkId] = String(v);
    prefilled.push({
      linkId: it.linkId, ...(it.text ? { text: it.text } : {}), concept, value: v, unit: have,
      source: { observationId: ob.id === undefined ? null : ob.id, date: typeof ob.date === 'string' ? ob.date : null, ageDays: asOfMs !== null && obMs !== null ? Math.floor((asOfMs - obMs) / DAY) : null, viaPanel: typeof ob.viaPanel === 'string' ? ob.viaPanel : null }
    });
  }

  let response = null;
  if (authored !== undefined && prefilled.length) {
    const subject = isObj(context.patient) && typeof context.patient.id === 'string' && context.patient.id ? `Patient/${context.patient.id}` : undefined;
    for (let guard = 0; guard <= items.length; guard++) {          // an item the form refuses moves to leftEmpty; the rest is built again
      const built = R.buildResponse(q, raw, { authored, status: 'in-progress', ...(subject ? { subject } : {}) });
      if (built.ok) { response = built.response; break; }
      const bad = new Set(built.errors.map(e => e.linkId).filter(Boolean));
      if (!bad.size) break;
      for (const id of bad) {
        const k = prefilled.findIndex(p => p.linkId === id);
        if (k >= 0) { const [p] = prefilled.splice(k, 1); delete raw[id]; leftEmpty.push({ linkId: id, reason: 'not-accepted-by-form', message: MESSAGES['not-accepted-by-form'], concept: p.concept }); }
      }
      if (!prefilled.length) break;
    }
    if (response && !response.item.length) response = null;
  }
  const order = new Map(items.map((it, i) => [it.linkId, i]));
  leftEmpty.sort((a, b) => order.get(a.linkId) - order.get(b.linkId));
  return clone({ status: 'ok', questionnaire: canonical, prefilled, leftEmpty, raw, response });
}

module.exports = { prefill, REASONS: Object.keys(MESSAGES) };

// ---- self-test --------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const { resolveContext } = require('./context');
  const { checkBundle } = require('./bundle-check');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const deepFreeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
  const man = read('fixtures/bundles/manifest.json'), ASOF = man.asOf, AUTH = `${ASOF}T10:00:00Z`;
  const bundle = f => read(f.includes('/') ? f : `fixtures/bundles/${f}.json`);
  const form = id => read(`forms/drafts/${id}.json`).questionnaire;
  const ctxOf = (f, extra) => resolveContext(bundle(f), { asOf: ASOF, ...extra });
  const run = (q, ctx, o) => prefill(q, ctx, { authored: AUTH, ...o });
  const LN = 'http://loinc.org', A1C = `${LN}|4548-4`, SYS = `${LN}|8480-6`, DIA = `${LN}|8462-4`, TEMP = `${LN}|8310-5`, PANEL = `${LN}|85354-9`;
  const mkctx = (observations, o = {}) => ({ status: 'ok', asOf: ASOF, patient: { id: 'p1', gender: 'female', birthDate: '1990-05-14', ageYears: 36 }, conditions: [], triggers: [], observations, responses: [], excluded: [], ...o });
  const ob = (value, over = {}) => ({ value, unit: '%', valueType: 'quantity', date: '2026-08-20', id: 'o1', status: 'final', count: 1, ...over });
  const qOf = (items, extra = {}) => ({ resourceType: 'Questionnaire', url: 'urn:vcf:questionnaire:t', version: '1', name: 't', status: 'draft', meta: { profile: ['http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire'] }, item: items, ...extra });
  const unitExt = code => ({ url: UNIT_EXT, valueCoding: { system: 'http://unitsofmeasure.org', code, display: code } });
  const numItem = (linkId, type, concept, unit, extra = {}) => { const [system, code] = concept.split('|'); return { linkId, text: linkId, type, extension: [{ url: 'urn:vcf:extension:item-kind', valueCode: 'measurement' }, ...(unit ? [unitExt(unit)] : [])], code: [{ system, code }], ...extra }; };
  const reasonOf = (r, id) => (r.leftEmpty.find(x => x.linkId === id) || {}).reason;

  // the new fixture is a valid synthetic Bundle and is not in the manifest (the suggestion tests count six bundles)
  assert.deepStrictEqual(checkBundle(bundle('fixtures/prefill/dm2-with-hba1c.json')).errors, []);
  assert.ok(!man.bundles.some(b => b.file.includes('with-hba1c')));

  // 1. DONE-WHEN: the HbA1c form prefills from a fixture; the latest of two readings wins
  const hbq = form('hba1c');
  let r = run(hbq, ctxOf('fixtures/prefill/dm2-with-hba1c.json'));
  assert.strictEqual(r.status, 'ok'); assert.strictEqual(r.questionnaire, 'urn:vcf:questionnaire:hba1c|1');
  assert.deepStrictEqual(r.prefilled, [{ linkId: 'hba1c', text: 'Hemoglobin A1c', concept: A1C, value: 8.2, unit: '%', source: { observationId: 'obs-a1c-latest', date: '2026-08-20', ageDays: 109, viaPanel: null } }]);
  assert.deepStrictEqual(r.leftEmpty, []); assert.deepStrictEqual(r.raw, { hba1c: '8.2' });
  assert.deepStrictEqual(r.response, { resourceType: 'QuestionnaireResponse', questionnaire: 'urn:vcf:questionnaire:hba1c|1', status: 'in-progress', subject: { reference: 'Patient/pt-dm2-a' }, authored: AUTH, item: [{ linkId: 'hba1c', text: 'Hemoglobin A1c', answer: [{ valueDecimal: 8.2 }] }] });
  assert.deepStrictEqual(R.validateResponse(hbq, r.response).errors, [], 'the response is a valid QuestionnaireResponse');
  // a prefilled response is not a completed form: the runtime does not count it as one
  const withResp = bundle('fixtures/prefill/dm2-with-hba1c.json'); withResp.entry.push({ fullUrl: 'http://example.org/fhir/QuestionnaireResponse/qr1', resource: { ...r.response, id: 'qr1' } });
  assert.strictEqual(resolveContext(withResp, { asOf: ASOF }).responses[0].completed, false, 'in-progress is never "completed"');
  // the renderer takes `raw` as is and builds the same answer
  assert.deepStrictEqual(R.buildResponse(hbq, r.raw, { authored: AUTH, status: 'in-progress', subject: 'Patient/pt-dm2-a' }).response, r.response);
  // and a person can finish it: the same raw, status completed, is valid too
  assert.strictEqual(R.buildResponse(hbq, r.raw, { authored: AUTH, status: 'completed' }).ok, true);

  // 2. DONE-WHEN: empty items stay empty
  r = run(hbq, ctxOf('dm2-no-hba1c'));
  assert.strictEqual(r.status, 'ok'); assert.deepStrictEqual(r.prefilled, []); assert.deepStrictEqual(r.raw, {}); assert.strictEqual(r.response, null, 'nothing prefilled, no response');
  assert.deepStrictEqual(r.leftEmpty, [{ linkId: 'hba1c', reason: 'no-observation', message: MESSAGES['no-observation'] }]);
  for (const f of man.bundles.map(b => b.file.replace('.json', ''))) for (const id of ['hba1c', 'blood-pressure', 'body-temperature']) {
    const x = run(form(id), ctxOf(f)); const has = x.prefilled.map(p => p.linkId).sort();
    const want = { 'fever-recent-temperature': { 'body-temperature': ['body-temperature'] }, 'dm2-htn': { 'blood-pressure': ['diastolic', 'systolic'] } }[f] || {};
    assert.deepStrictEqual(has, want[id] || [], `${f} -> ${id}: only what the bundle really holds is filled`);
    assert.strictEqual(x.prefilled.length + x.leftEmpty.length, JSON.stringify(form(id)).split('"linkId"').length - 1 - (id === 'blood-pressure' ? 1 : 0), `${f} -> ${id}: every answerable item is either filled or explained`);
  }

  // 3. blood pressure (group, two integers from two Observations) and temperature
  const bpq = form('blood-pressure');
  r = run(bpq, ctxOf('dm2-htn'));
  assert.deepStrictEqual(r.prefilled.map(p => [p.linkId, p.value, p.unit, p.source.date, p.source.ageDays]), [['systolic', 138, 'mm[Hg]', '2025-01-15', 691], ['diastolic', 86, 'mm[Hg]', '2025-01-15', 691]], 'old readings are filled WITH their age so the screen can show it');
  assert.deepStrictEqual(r.response.item, [{ linkId: 'blood-pressure', text: 'Blood pressure', item: [{ linkId: 'systolic', text: 'Systolic blood pressure', answer: [{ valueInteger: 138 }] }, { linkId: 'diastolic', text: 'Diastolic blood pressure', answer: [{ valueInteger: 86 }] }] }]);
  assert.deepStrictEqual(R.validateResponse(bpq, r.response).errors, []);
  r = run(form('body-temperature'), ctxOf('fever-recent-temperature'));
  assert.deepStrictEqual(r.prefilled.map(p => [p.linkId, p.value, p.unit, p.source.ageDays]), [['body-temperature', 38.6, 'Cel', 0]], 'the day before is 0 whole days at 10:00 asOf midnight');
  assert.deepStrictEqual(r.response.item, [{ linkId: 'body-temperature', text: 'Body temperature', answer: [{ valueDecimal: 38.6 }] }]);

  // 4. partial prefill: only systolic on file -> diastolic stays empty and says why
  const part = ctxOf('dm2-htn'); delete part.observations[DIA];
  r = run(bpq, part); assert.deepStrictEqual(r.prefilled.map(p => p.linkId), ['systolic']); assert.deepStrictEqual(r.leftEmpty.map(x => [x.linkId, x.reason]), [['diastolic', 'no-observation']]);
  assert.deepStrictEqual(r.raw, { systolic: '138' }); assert.deepStrictEqual(R.validateResponse(bpq, r.response).errors, [], 'a partial in-progress response is valid');
  // a panel reading (8480-6 lifted from a 85354-9 panel) fills the item and says which panel it came from
  const panelB = bundle('dm2-htn'); panelB.entry = panelB.entry.filter(e => e.resource.resourceType !== 'Observation');
  panelB.entry.push({ fullUrl: 'http://example.org/fhir/Observation/panel1', resource: { resourceType: 'Observation', id: 'panel1', status: 'final', code: { coding: [{ system: LN, code: '85354-9' }] }, subject: { reference: 'Patient/pt-dm2-htn' }, effectiveDateTime: '2026-12-01', component: [{ code: { coding: [{ system: LN, code: '8480-6' }] }, valueQuantity: { value: 121, unit: 'mm[Hg]', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } }, { code: { coding: [{ system: LN, code: '8462-4' }] }, valueQuantity: { value: 79, unit: 'mm[Hg]', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } }] } });
  r = run(bpq, resolveContext(panelB, { asOf: ASOF })); assert.deepStrictEqual(r.prefilled.map(p => [p.linkId, p.value, p.source.viaPanel, p.source.ageDays]), [['systolic', 121, PANEL, 6], ['diastolic', 79, PANEL, 6]]);

  // 5. every stop rule, one by one
  const one = (item, obs, o) => prefill(qOf([item]), mkctx({ [item.code[0].system + '|' + item.code[0].code]: obs }, o), { authored: AUTH });
  const hit = (item, obs, o) => { const x = one(item, obs, o); assert.strictEqual(x.prefilled.length, 1, JSON.stringify(x.leftEmpty)); return x; };
  const miss = (item, obs, reason, o) => { const x = one(item, obs, o); assert.deepStrictEqual(x.leftEmpty.map(e => e.reason), [reason], `${item.linkId}: ${reason}`); assert.deepStrictEqual(x.prefilled, []); assert.deepStrictEqual(x.raw, {}); assert.strictEqual(x.response, null); return x; };
  const D = numItem('w', 'decimal', `${LN}|X-W`, '%'), I = numItem('n', 'integer', `${LN}|X-N`, 'mm[Hg]'), Qn = numItem('qty', 'quantity', `${LN}|X-Q`, 'kg');
  hit(D, ob(8.2)); hit(I, ob(120, { unit: 'mm[Hg]' })); hit(Qn, ob(70.5, { unit: 'kg' }));
  assert.deepStrictEqual(hit(Qn, ob(70.5, { unit: 'kg' })).response.item[0].answer, [{ valueQuantity: { value: 70.5, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' } }], 'a quantity item gets the unit the form declares');
  hit(I, ob(120, { unit: 'mm[Hg]', valueType: 'integer' })); hit(D, ob(7, { valueType: 'integer' })); hit(D, ob(0)); hit(D, ob(-1.5)); hit(D, ob(8.2, { date: null }), undefined);
  assert.strictEqual(hit(D, ob(8.2, { date: null })).prefilled[0].source.ageDays, null, 'undated: filled, age unknown');
  hit(D, ob(8.2, { date: ASOF })); hit(D, ob(8.2, { date: `${ASOF}T00:00:00Z` }));
  miss(D, ob(8.2, { unit: 'mmol/mol' }), 'unit-mismatch'); miss(D, ob(8.2, { unit: null }), 'unit-mismatch'); miss(D, ob(8.2, { unit: '' }), 'unit-mismatch'); miss(D, ob(8.2, { unit: '%25' }), 'unit-mismatch');
  miss(numItem('w', 'decimal', `${LN}|X-W`, null), ob(8.2), 'unit-mismatch'); hit(numItem('w', 'decimal', `${LN}|X-W`, null), ob(8.2, { unit: null }));
  miss(I, ob(120.5, { unit: 'mm[Hg]' }), 'not-a-whole-number'); miss(I, ob(119.9999, { unit: 'mm[Hg]' }), 'not-a-whole-number');
  for (const t of ['string', 'concept', 'other', 'boolean', 'panel']) miss(D, ob(null, { valueType: t }), 'value-type-mismatch');
  for (const v of [null, NaN, Infinity, -Infinity, '8.2', undefined]) miss(D, ob(v), 'value-type-mismatch');
  miss(D, ob(1e-7), 'not-representable'); miss(D, ob(1e21), 'not-representable'); miss(D, ob(8.2, { date: '2026-12-08' }), 'future-dated'); miss(D, ob(8.2, { date: '2027-01-01T00:00:00Z' }), 'future-dated');
  for (const t of ['boolean', 'date', 'dateTime', 'string', 'text']) miss({ linkId: 'w', text: 'w', type: t, extension: [{ url: 'urn:vcf:extension:item-kind', valueCode: 'other' }], code: [{ system: LN, code: 'X-W' }] }, ob(8.2), 'type-not-prefillable');
  miss({ linkId: 'w', text: 'w', type: 'choice', extension: [{ url: 'urn:vcf:extension:item-kind', valueCode: 'other' }], code: [{ system: LN, code: 'X-W' }], answerOption: [{ valueCoding: { system: LN, code: 'a', display: 'a' } }] }, ob(8.2), 'type-not-prefillable');
  assert.strictEqual(prefill(qOf([{ ...D, code: [] }]), mkctx({}), { authored: AUTH }).leftEmpty[0].reason, 'no-code'); assert.strictEqual(prefill(qOf([{ linkId: 'w', text: 'w', type: 'string' }]), mkctx({}), { authored: AUTH }).leftEmpty[0].reason, 'no-code');
  // a unit never converts: 8.2 % is not turned into mmol/mol, and 70 kg is not turned into lb
  assert.strictEqual(miss(D, ob(66, { unit: 'mmol/mol' }), 'unit-mismatch').leftEmpty[0].concept, `${LN}|X-W`);
  // two codes on one item: the first one with an Observation is used, in item order
  const two = { ...D, code: [{ system: LN, code: 'X-A' }, { system: LN, code: 'X-B' }] };
  assert.strictEqual(prefill(qOf([two]), mkctx({ [`${LN}|X-B`]: ob(2), [`${LN}|X-A`]: ob(1) }), { authored: AUTH }).prefilled[0].concept, `${LN}|X-A`);
  assert.strictEqual(prefill(qOf([two]), mkctx({ [`${LN}|X-B`]: ob(2) }), { authored: AUTH }).prefilled[0].concept, `${LN}|X-B`);
  // a value is matched by code only: a similar code or another system does not match
  for (const key of [`${LN}|X-W `, `http://snomed.info/sct|X-W`, `${LN}|x-w`, `${LN}/|X-W`]) assert.strictEqual(prefill(qOf([D]), mkctx({ [key]: ob(1) }), { authored: AUTH }).prefilled.length, 0, key);
  // inherited or hostile keys are not observations
  const inherited = Object.create({ [`${LN}|X-W`]: ob(1) }); assert.strictEqual(prefill(qOf([D]), mkctx(inherited), { authored: AUTH }).leftEmpty[0].reason, 'no-observation');
  assert.strictEqual(prefill(qOf([D]), mkctx({ [`${LN}|X-W`]: 'not an object' }), { authored: AUTH }).leftEmpty[0].reason, 'no-observation');
  assert.strictEqual(prefill(qOf([{ ...D, linkId: '__proto__' }]), mkctx({}), { authored: AUTH }).leftEmpty[0].linkId, '__proto__');
  // no asOf in the context: no future-date check, no ages
  const noAsOf = prefill(qOf([D]), mkctx({ [`${LN}|X-W`]: ob(8.2, { date: '2099-01-01' }) }, { asOf: null }), { authored: AUTH }); assert.strictEqual(noAsOf.prefilled.length, 1); assert.strictEqual(noAsOf.prefilled[0].source.ageDays, null);

  // 6. the all-types questionnaire: of 11 answerable items only the numeric ones can be filled; the rest are explained, never guessed
  const all = read('fixtures/questionnaires/test-all-types.json'), aq = all.questionnaire || all;
  const obsAll = {}; (function walk(items) { for (const it of items) { if (it.item) walk(it.item); for (const c of it.code || []) obsAll[`${c.system}|${c.code}`] = ob(5, { unit: unitOf(it) }); } })(aq.item);
  r = prefill(aq, mkctx(obsAll), { authored: AUTH });
  assert.deepStrictEqual(r.prefilled.map(p => p.linkId), ['count', 'weight', 'qty'], 'integer, decimal and quantity only');
  assert.deepStrictEqual(r.leftEmpty.map(x => [x.linkId, x.reason]), [['has-diabetes', 'type-not-prefillable'], ['on-drug', 'type-not-prefillable'], ['seen-on', 'type-not-prefillable'], ['seen-at', 'type-not-prefillable'], ['word', 'type-not-prefillable'], ['comment', 'type-not-prefillable'], ['pick', 'type-not-prefillable'], ['follow-up', 'type-not-prefillable']]);
  assert.deepStrictEqual(R.validateResponse(aq, r.response).errors, []);

  // 7. a form refuses an answer: it moves to leftEmpty and the rest still builds (enableWhen hides an item that has a prefilled value)
  const hidden = qOf([numItem('a', 'decimal', `${LN}|X-A`, '%'), { ...numItem('b', 'decimal', `${LN}|X-B`, '%'), enableWhen: [{ question: 'a', operator: '>', answerDecimal: 100 }], enableBehavior: 'all' }]);
  r = prefill(hidden, mkctx({ [`${LN}|X-A`]: ob(5), [`${LN}|X-B`]: ob(6) }), { authored: AUTH });
  assert.deepStrictEqual(R.validateResponse(hidden, r.response).errors, [], 'whatever is returned is valid for the form'); assert.ok(r.response.item.every(i => i.linkId !== 'b'), 'a hidden item is not answered');

  // 7b. the form's own check is the last line of defence: an integer too big to be a safe integer is refused by the renderer, so it moves to leftEmpty
  //     (listed in questionnaire order) and the other answers are still built
  const big = qOf([numItem('a', 'integer', `${LN}|X-A`, 'mm[Hg]'), numItem('b', 'decimal', `${LN}|X-B`, '%'), numItem('c', 'decimal', `${LN}|X-C`, '%'), numItem('d', 'integer', `${LN}|X-D`, 'mm[Hg]')]);
  r = prefill(big, mkctx({ [`${LN}|X-A`]: ob(2 ** 60, { unit: 'mm[Hg]' }), [`${LN}|X-C`]: ob(3), [`${LN}|X-D`]: ob(2 ** 61, { unit: 'mm[Hg]' }) }), { authored: AUTH });
  assert.deepStrictEqual(r.prefilled.map(p => p.linkId), ['c']); assert.deepStrictEqual(r.leftEmpty.map(x => [x.linkId, x.reason]), [['a', 'not-accepted-by-form'], ['b', 'no-observation'], ['d', 'not-accepted-by-form']], 'questionnaire order, whatever the reason');
  assert.deepStrictEqual(r.raw, { c: '3' }); assert.deepStrictEqual(r.response.item, [{ linkId: 'c', text: 'c', answer: [{ valueDecimal: 3 }] }]); assert.deepStrictEqual(R.validateResponse(big, r.response).errors, []);
  assert.deepStrictEqual(prefill(big, mkctx({ [`${LN}|X-A`]: ob(2 ** 60, { unit: 'mm[Hg]' }) }), { authored: AUTH }).response, null, 'nothing the form accepts: no response');
  // an item hidden by enableWhen: the value is kept in `raw` (it shows when the item is enabled) but a response has no answer for a hidden item, so there is none to return
  const only = qOf([numItem('a', 'decimal', `${LN}|X-A`, '%'), { ...numItem('b', 'decimal', `${LN}|X-B`, '%'), enableWhen: [{ question: 'a', operator: '>', answerDecimal: 100 }], enableBehavior: 'all' }]);
  r = prefill(only, mkctx({ [`${LN}|X-B`]: ob(6) }), { authored: AUTH }); assert.deepStrictEqual([r.prefilled.map(p => p.linkId), r.raw, r.response], [['b'], { b: '6' }, null]);
  // a value that is a number but is typed as something else is not used (hand-built or future contexts)
  for (const t of ['string', 'concept', 'other', 'boolean', 'panel']) miss(D, ob(8.2, { valueType: t }), 'value-type-mismatch');
  // a context that says it is insufficient is believed, even if it carries observations
  r = prefill(hbq, mkctx({ [A1C]: ob(8.2) }, { status: 'insufficient-context', reason: 'several patients and no patientId' }), { authored: AUTH });
  assert.deepStrictEqual([r.status, r.reason, r.prefilled, r.response], ['insufficient-context', 'several patients and no patientId', [], null]);

  // 8. inputs: frozen inputs are fine (no mutation), the result shares nothing with them, same input same output
  const fq = deepFreeze(JSON.parse(JSON.stringify(hbq))), fc = deepFreeze(JSON.parse(JSON.stringify(ctxOf('fixtures/prefill/dm2-with-hba1c.json'))));
  const a = prefill(fq, fc, { authored: AUTH }), b = prefill(fq, fc, { authored: AUTH }); assert.deepStrictEqual(a, b); assert.deepStrictEqual(a, run(hbq, ctxOf('fixtures/prefill/dm2-with-hba1c.json')));
  a.prefilled[0].value = 0; a.response.item[0].answer[0].valueDecimal = 0; a.raw.hba1c = '0'; assert.strictEqual(fc.observations[A1C].value, 8.2); assert.deepStrictEqual(prefill(fq, fc, { authored: AUTH }), b, 'writing over a result changes nothing else');
  const shuffledEntries = bundle('fixtures/prefill/dm2-with-hba1c.json'); shuffledEntries.entry.reverse(); assert.deepStrictEqual(run(hbq, resolveContext(shuffledEntries, { asOf: ASOF })), run(hbq, ctxOf('fixtures/prefill/dm2-with-hba1c.json')), 'entry order does not matter');
  r = prefill(hbq, ctxOf('fixtures/prefill/dm2-with-hba1c.json')); assert.strictEqual(r.response, null, 'without `authored` there is no response (the clock is never read) but the values are there'); assert.deepStrictEqual(r.raw, { hba1c: '8.2' });
  for (const o of [{ status: 'completed' }, { status: 'amended' }, { authored: AUTH, status: 'completed' }, { authored: AUTH, extra: 1 }]) assert.throws(() => prefill(hbq, ctxOf('fixtures/prefill/dm2-with-hba1c.json'), o), TypeError, 'a prefilled response can never be asked to be completed: ' + JSON.stringify(o));
  r = prefill(hbq, ctxOf('fixtures/prefill/dm2-with-hba1c.json'), undefined); assert.strictEqual(r.status, 'ok');

  // 9. bad inputs never throw except bad options
  for (const c of [null, undefined, 5, 'x', [], {}, { status: 'insufficient-context', reason: 'no patient' }, { status: 'ok' }, { status: 'ok', observations: [] }, { status: 'ok', observations: null }]) {
    r = prefill(hbq, c, { authored: AUTH }); assert.strictEqual(r.status, 'insufficient-context'); assert.deepStrictEqual([r.prefilled, r.leftEmpty, r.raw, r.response], [[], [], {}, null]); assert.ok(r.reason);
  }
  assert.strictEqual(prefill(hbq, { status: 'insufficient-context', reason: 'no patient' }).reason, 'no patient');
  for (const q of [null, undefined, 5, 'x', [], {}, { resourceType: 'Bundle' }, qOf([{ linkId: 'x', type: 'attachment', text: 'x' }]), { ...hbq, item: 'x' }, { ...hbq, version: '' }]) {
    r = prefill(q, mkctx({}), { authored: AUTH }); assert.strictEqual(r.status, 'unsupported-form'); assert.ok(r.reason); assert.deepStrictEqual([r.prefilled, r.leftEmpty, r.raw, r.response], [[], [], {}, null]);
  }
  r = prefill(qOf([]), mkctx({ [A1C]: ob(8) }), { authored: AUTH }); assert.deepStrictEqual([r.status, r.prefilled, r.leftEmpty, r.response], ['ok', [], [], null], 'a form with no items has nothing to fill');
  for (const o of [null, 5, 'x', [], { authored: 'today' }, { authored: '2026-12-07' }, { authored: '2026-12-07T10:00:00' }, { authored: 5 }, { authored: '2026-13-07T10:00:00Z' }]) assert.throws(() => prefill(hbq, mkctx({}), o), TypeError, JSON.stringify(o));

  // 10. explanations: every reason has a message, and nothing in the output is order-like (T-063 wording rule)
  assert.deepStrictEqual(Object.keys(MESSAGES).sort(), module.exports.REASONS.slice().sort()); for (const m of Object.values(MESSAGES)) assert.ok(m.length > 10);
  const { orderLikeWords } = require('./explain'); for (const m of Object.values(MESSAGES)) assert.deepStrictEqual(orderLikeWords(m), [], m);
  console.log('prefill selftest OK');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest();
  else { console.error('usage: node src/runtime/prefill.js --selftest (this module is used as a library: prefill(questionnaire, context, { authored }))'); process.exit(2); }
}

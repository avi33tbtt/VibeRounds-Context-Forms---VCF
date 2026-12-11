'use strict';
// VCF context resolver (T-061): FHIR Bundle -> the facts the suggestion runtime (T-062) needs. Pure: no clock, no randomness, input never mutated.
//   resolveContext(bundle, { asOf?, patientId? })  ->  context   (never throws on bad data; throws TypeError only for a bad `asOf` or `patientId` option)
//
// context = {
//   status: 'ok' | 'insufficient-context', reason?,            // insufficient: not a Bundle, several patients and no patientId, patientId not found
//   asOf: string | null,                                       // the date the caller says "now" is (used only for age); never read from the clock
//   patient: { id, gender, birthDate, ageYears } | null,
//   conditions: [{ id, status: 'ok' | 'insufficient-context', reason?, triggers: ['system|code'...], ignored: [{system, code}], onset }],   // ACTIVE conditions only, sorted by id
//   complaints: [{ id, status, reason?, triggers, ignored, onset }],   // S5.15: reported complaints (Observation, category complaint, valueBoolean true), never diagnoses
//   triggers: ['system|code', ...],                            // sorted union of triggers of the conditions and complaints whose status is ok
//   observations: { 'system|code': { value, unit, valueType, date, id, status, count, viaPanel? } },     // the LATEST usable observation per concept
//   responses: [{ id, questionnaire, formId, formVersion, status, authored, completed }],               // QuestionnaireResponses, sorted by id
//   excluded: [{ resource: 'Type/id', code, message }]         // everything read and deliberately not used, with the reason (explainability)
// }
// Rules (F-027):
//  - A Condition is active only if clinicalStatus (system condition-clinical) is active, recurrence or relapse AND verificationStatus is absent or confirmed.
//    No clinicalStatus => not active (we cannot tell). Triggers come from conditionTriggers (T-021): SNOMED CT only; no SNOMED coding => status insufficient-context, never a guess.
//  - An Observation is usable if status is final, amended, corrected or preliminary and it has a value[x] (or components with values). It is registered under EVERY
//    coding it carries in a supported system (not only coding[0], unlike the analytics importers). Components with a valueQuantity are lifted (a BP panel gives 8480-6 and 8462-4).
//  - "Latest" = latest date (effectiveDateTime, effectiveInstant, effectivePeriod.end/start, then issued); undated loses to dated; ties go to the higher resource id.
//  - A QuestionnaireResponse "completed" means status completed or amended; entered-in-error is excluded.
//  - Only resources about the one patient are used; others are listed in `excluded`.
// Self-test:  node src/runtime/context.js --selftest
const S = require('../forms/schema');
const { conditionTriggers, codingTriggers } = require('../terminology/triggers');

const CLINICAL_SYSTEM = 'http://terminology.hl7.org/CodeSystem/condition-clinical';
const VERIFICATION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/condition-ver-status';
const ACTIVE = ['active', 'recurrence', 'relapse'];
const NOT_CONFIRMED = ['unconfirmed', 'provisional', 'differential', 'refuted', 'entered-in-error'];
const OBS_USABLE = ['final', 'amended', 'corrected', 'preliminary'];
const QR_COMPLETED = ['completed', 'amended'];
const COMPLAINT_CATEGORY = { system: 'urn:vibe-rounds:local:observation-category', code: 'complaint' };   // S5.15: how the EMR records a complaint (EMR docs/DECISIONS_S4_08a.md)
const QUESTIONNAIRE_URL = /^urn:vcf:questionnaire:([a-z0-9][a-z0-9-]{0,63})(?:\|([1-9][0-9]*))?$/;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.length > 0;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

// ms since epoch for a FHIR date or dateTime, or null if it is not a valid one
function toMs(s) {
  if (typeof s !== 'string') return null;
  const m = DATE.exec(s) || DATETIME.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  const v = DATE.test(s) ? t.getTime() : Date.parse(s);
  return Number.isFinite(v) ? v : null;
}
function ageYears(birthDate, asOf) {
  const b = DATE.exec(birthDate || ''), a = /^(\d{4})-(\d{2})-(\d{2})/.exec(asOf || '');
  if (!b || !a || toMs(birthDate) === null || toMs(asOf) === null) return null;
  let age = +a[1] - +b[1];
  if (+a[2] < +b[2] || (+a[2] === +b[2] && +a[3] < +b[3])) age--;
  return age >= 0 ? age : null;
}

// ---- subject handling -----------------------------------------------------------------------------------------------
// "Patient/x", "urn:uuid:x", "http://host/fhir/Patient/x" -> "x" (what the importers do, plus absolute URLs)
function subjectKey(ref) {
  if (!isObj(ref) || !isStr(ref.reference)) return null;
  const r = ref.reference;
  if (r.startsWith('urn:uuid:')) return r.slice(9);
  const m = /(?:^|\/)Patient\/([A-Za-z0-9][A-Za-z0-9.-]{0,63})$/.exec(r);
  return m ? m[1] : null;
}
const tag = r => `${r.resourceType}/${r.id === undefined ? '?' : r.id}`;

// ---- Conditions -----------------------------------------------------------------------------------------------------
function codeIn(cc, system) {
  const list = isObj(cc) && Array.isArray(cc.coding) ? cc.coding : [];
  const k = list.find(x => isObj(x) && x.system === system && isStr(x.code));
  return k ? k.code : undefined;
}
function resolveCondition(r, ex) {
  const clinical = codeIn(r.clinicalStatus, CLINICAL_SYSTEM);
  if (clinical === undefined) return void ex(r, 'no-clinical-status', 'no clinicalStatus coding, so it cannot be treated as active');
  if (!ACTIVE.includes(clinical)) return void ex(r, 'not-active', `clinicalStatus is "${clinical}"`);
  const ver = codeIn(r.verificationStatus, VERIFICATION_SYSTEM);
  if (ver !== undefined && NOT_CONFIRMED.includes(ver)) return void ex(r, 'not-confirmed', `verificationStatus is "${ver}"`);
  const t = conditionTriggers(r);
  const onset = isStr(r.onsetDateTime) ? r.onsetDateTime : isStr(r.recordedDate) ? r.recordedDate : null;
  const out = { id: String(r.id), status: t.status, triggers: t.triggers, ignored: t.ignored, onset };
  if (t.status !== 'ok') out.reason = t.reason;
  return out;
}

// ---- Observations ---------------------------------------------------------------------------------------------------
function obsDate(r) {
  if (isStr(r.effectiveDateTime)) return r.effectiveDateTime;
  if (isStr(r.effectiveInstant)) return r.effectiveInstant;
  if (isObj(r.effectivePeriod)) { if (isStr(r.effectivePeriod.end)) return r.effectivePeriod.end; if (isStr(r.effectivePeriod.start)) return r.effectivePeriod.start; }
  if (isStr(r.issued)) return r.issued;
  return null;
}
function valueOf(x) {
  if (isObj(x.valueQuantity) && typeof x.valueQuantity.value === 'number' && Number.isFinite(x.valueQuantity.value)) {
    const q = x.valueQuantity;
    return { value: q.value, unit: isStr(q.code) ? q.code : isStr(q.unit) ? q.unit : null, valueType: 'quantity' };
  }
  if (typeof x.valueInteger === 'number' && Number.isInteger(x.valueInteger)) return { value: x.valueInteger, unit: null, valueType: 'integer' };
  for (const [k, t] of [['valueString', 'string'], ['valueBoolean', 'boolean'], ['valueCodeableConcept', 'concept'], ['valueRange', 'other'], ['valueRatio', 'other'], ['valueDateTime', 'other'], ['valueTime', 'other']])
    if (k in x) return { value: null, unit: null, valueType: t };
  return null;
}
function conceptIds(cc) {
  const list = isObj(cc) && Array.isArray(cc.coding) ? cc.coding : [];
  const ids = new Set();
  for (const k of list) if (isObj(k) && isStr(k.system) && isStr(k.code) && S.parseConceptId(`${k.system}|${k.code}`) && S.RE.code.test(k.code)) ids.add(`${k.system}|${k.code}`);
  return [...ids].sort();
}
// Returns candidate records [{ ids, value, unit, valueType, date, id, status, viaPanel? }] for one Observation (own value and lifted components)
function resolveObservation(r, ex) {
  if (!OBS_USABLE.includes(r.status)) { ex(r, 'observation-status', `status is ${JSON.stringify(r.status)}; only ${OBS_USABLE.join(', ')} are used`); return []; }
  const date = obsDate(r), base = { date, id: String(r.id), status: r.status };
  const out = [];
  const own = valueOf(r);
  const parentIds = conceptIds(r.code);
  const comps = Array.isArray(r.component) ? r.component : [];
  const lifted = [];
  for (const cmp of comps) {
    if (!isObj(cmp)) continue;
    const v = valueOf(cmp), ids = conceptIds(cmp.code);
    if (v && ids.length) lifted.push({ ...base, ids, ...v, viaPanel: parentIds[0] || null });
  }
  if (own) out.push({ ...base, ids: parentIds, ...own });
  else if (lifted.length) out.push({ ...base, ids: parentIds, value: null, unit: null, valueType: 'panel' });
  else { ex(r, 'no-value', 'no value[x] and no component with a value'); return []; }
  if (parentIds.length === 0 && lifted.length === 0) { ex(r, 'no-supported-code', 'no coding in a supported system (SNOMED CT, LOINC, RxNorm)'); return []; }
  return out.concat(lifted);
}
function newer(a, b) {                       // is candidate a later than b?
  const ma = toMs(a.date), mb = toMs(b.date);
  if (ma === null && mb !== null) return false;
  if (ma !== null && mb === null) return true;
  if (ma !== mb && ma !== null) return ma > mb;
  return a.id > b.id;                         // equal or both undated: deterministic tie-break
}

// ---- Complaints (S5.15) ---------------------------------------------------------------------------------------------
// A complaint is an Observation with the local category `complaint`, a SNOMED CT code and valueBoolean true. It is what the patient reports, never a diagnosis:
// it is listed in `complaints`, not in `conditions`, and is not read as a measured observation. Its codes join `triggers`, so a relationship can fire on it.
const isComplaint = r => isObj(r) && r.resourceType === 'Observation' && Array.isArray(r.category) &&
  r.category.some(cc => isObj(cc) && Array.isArray(cc.coding) && cc.coding.some(k => isObj(k) && k.system === COMPLAINT_CATEGORY.system && k.code === COMPLAINT_CATEGORY.code));
function resolveComplaint(r, ex) {
  if (!OBS_USABLE.includes(r.status)) return void ex(r, 'complaint-status', `status is ${JSON.stringify(r.status)}; only ${OBS_USABLE.join(', ')} are used`);
  if (r.valueBoolean !== true) return void ex(r, 'complaint-not-reported', 'the complaint is not recorded as present (valueBoolean is not true)');
  const t = codingTriggers(r.code);                                    // SNOMED CT only; anything else is never a guess
  const onset = isObj(r.effectivePeriod) && isStr(r.effectivePeriod.start) ? r.effectivePeriod.start : isStr(r.effectiveDateTime) ? r.effectiveDateTime : isStr(r.issued) ? r.issued : null;
  const out = { id: String(r.id), status: t.status, triggers: t.triggers, ignored: t.ignored, onset };
  if (t.status !== 'ok') out.reason = t.reason;
  return out;
}

// ---- QuestionnaireResponses -----------------------------------------------------------------------------------------
function resolveResponse(r, ex) {
  if (r.status === 'entered-in-error') return void ex(r, 'response-entered-in-error', 'status is entered-in-error');
  const m = typeof r.questionnaire === 'string' ? QUESTIONNAIRE_URL.exec(r.questionnaire) : null;
  return {
    id: String(r.id), questionnaire: isStr(r.questionnaire) ? r.questionnaire : null,
    formId: m ? m[1] : null, formVersion: m && m[2] ? parseInt(m[2], 10) : null,
    status: isStr(r.status) ? r.status : null, authored: isStr(r.authored) ? r.authored : null, completed: QR_COMPLETED.includes(r.status)
  };
}

// ---- main -----------------------------------------------------------------------------------------------------------
function resolveContext(bundle, { asOf, patientId } = {}) {
  if (asOf !== undefined && toMs(asOf) === null) throw new TypeError('asOf must be a valid FHIR date or dateTime (or omitted)');
  if (patientId !== undefined && !(typeof patientId === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(patientId))) throw new TypeError('patientId must be a FHIR id (or omitted)');
  const ctx = { status: 'ok', asOf: asOf === undefined ? null : asOf, patient: null, conditions: [], complaints: [], triggers: [], observations: {}, responses: [], excluded: [] };
  const fail = reason => ({ ...ctx, status: 'insufficient-context', reason });
  if (!isObj(bundle) || bundle.resourceType !== 'Bundle') return fail('not a Bundle');
  if (!Array.isArray(bundle.entry)) return fail('Bundle has no entry list');
  const resources = bundle.entry.filter(e => isObj(e) && isObj(e.resource) && isStr(e.resource.resourceType)).map(e => e.resource);
  const ex = (r, code, message) => { ctx.excluded.push({ resource: tag(r), code, message }); };

  // which patient?
  const patients = resources.filter(r => r.resourceType === 'Patient' && isStr(r.id));
  let pid = null, patientRes = null;
  if (patientId !== undefined) {
    patientRes = patients.find(p => p.id === patientId) || null;
    if (!patientRes && !resources.some(r => subjectKey(r.subject) === patientId)) return fail(`patient "${patientId}" is not in the Bundle`);
    pid = patientId;
  } else if (patients.length === 1) { patientRes = patients[0]; pid = patientRes.id; }
  else if (patients.length > 1) return fail('the Bundle has several Patients; say which one with patientId');
  else {
    const subjects = new Set(resources.map(r => subjectKey(r.subject)).filter(Boolean));
    if (subjects.size > 1) return fail('no Patient resource and the other resources refer to several patients; say which one with patientId');
    if (subjects.size === 1) pid = [...subjects][0];
  }
  if (patientRes) ctx.patient = { id: patientRes.id, gender: isStr(patientRes.gender) ? patientRes.gender : null, birthDate: isStr(patientRes.birthDate) ? patientRes.birthDate : null, ageYears: ageYears(patientRes.birthDate, ctx.asOf) };

  const candidates = [], conds = [], comps = [], resps = [];
  for (const r of resources) {
    if (!['Condition', 'Observation', 'QuestionnaireResponse'].includes(r.resourceType)) continue;
    if (!isStr(r.id) && typeof r.id !== 'number') { ex(r, 'no-id', 'resource has no id'); continue; }
    const key = subjectKey(r.subject);
    if (key === null) { ex(r, 'no-subject', 'no usable subject reference'); continue; }
    if (pid !== null && key !== pid) { ex(r, 'other-patient', `refers to patient "${key}", not "${pid}"`); continue; }
    if (r.resourceType === 'Condition') { const c = resolveCondition(r, ex); if (c) conds.push(c); }
    else if (isComplaint(r)) { const c = resolveComplaint(r, ex); if (c) comps.push(c); }
    else if (r.resourceType === 'Observation') candidates.push(...resolveObservation(r, ex));
    else { const q = resolveResponse(r, ex); if (q) resps.push(q); }
  }

  ctx.conditions = conds.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  ctx.complaints = comps.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  ctx.triggers = [...new Set([...ctx.conditions, ...ctx.complaints].filter(c => c.status === 'ok').flatMap(c => c.triggers))].sort();
  ctx.responses = resps.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const best = new Map(), count = new Map();
  for (const cand of candidates) for (const id of cand.ids) {
    count.set(id, (count.get(id) || 0) + 1);
    if (!best.has(id) || newer(cand, best.get(id))) best.set(id, cand);
  }
  for (const id of [...best.keys()].sort()) {
    const b = best.get(id);
    const o = { value: b.value, unit: b.unit, valueType: b.valueType, date: b.date, id: b.id, status: b.status, count: count.get(id) };
    if (b.viaPanel) o.viaPanel = b.viaPanel;
    ctx.observations[id] = o;
  }
  return ctx;
}

module.exports = { resolveContext, toMs, ageYears, QUESTIONNAIRE_URL };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', '..', 'fixtures', 'bundles');
  const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const clone = x => JSON.parse(JSON.stringify(x));
  const deepFreeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
  const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc, UC = 'http://unitsofmeasure.org';
  const man = read('manifest.json');
  const ASOF = man.asOf;

  // 1. all six fixtures: frozen input (proves no mutation), result matches the manifest, deterministic
  const byName = {};
  for (const m of man.bundles) {
    const b = deepFreeze(read(m.file));
    const c = resolveContext(b, { asOf: ASOF });
    byName[m.file.replace('.json', '')] = c;
    assert.strictEqual(c.status, 'ok', m.file);
    assert.deepStrictEqual(c.excluded, [], `${m.file}: nothing excluded`);
    assert.deepStrictEqual(c.triggers, [...m.expect.conditions].sort(), `${m.file}: triggers`);
    assert.deepStrictEqual(c.conditions.map(x => x.status), c.conditions.map(() => 'ok'));
    assert.deepStrictEqual(Object.keys(c.observations), m.expect.observations.map(o => o.code).sort(), `${m.file}: observation codes`);
    for (const o of m.expect.observations) { const got = c.observations[o.code]; assert.strictEqual(got.value, o.value); assert.strictEqual(got.unit, o.unit); assert.strictEqual(got.date, o.date); assert.strictEqual(got.count, 1); }
    assert.deepStrictEqual(c.responses, []);
    assert.deepStrictEqual(resolveContext(read(m.file), { asOf: ASOF }), c, `${m.file}: same input, same output`);
  }
  // exact content for one fixture, so the output shape is pinned
  assert.deepStrictEqual(byName['fever-recent-temperature'], {
    status: 'ok', asOf: '2026-12-07', patient: { id: 'pt-fever-b', gender: 'female', birthDate: '1994-09-02', ageYears: 32 },
    conditions: [{ id: 'cond-fever-b', status: 'ok', triggers: [`${SN}|386661006`], ignored: [], onset: '2026-12-06' }], complaints: [], triggers: [`${SN}|386661006`],
    observations: { [`${LN}|8310-5`]: { value: 38.6, unit: 'Cel', valueType: 'quantity', date: '2026-12-06T14:30:00Z', id: 'obs-temp-b', status: 'final', count: 1 } },
    responses: [], excluded: []
  });
  assert.deepStrictEqual(byName['fever-no-temperature'].observations, {});
  assert.deepStrictEqual(byName['dm2-htn'].triggers, [`${SN}|38341003`, `${SN}|44054006`]);
  assert.strictEqual(byName['empty'].patient.id, 'pt-empty'); assert.deepStrictEqual(byName['empty'].conditions, []); assert.deepStrictEqual(byName['empty'].triggers, []);
  assert.strictEqual(byName['htn-only'].patient.ageYears, 54);
  assert.strictEqual(resolveContext(read('empty.json')).asOf, null); assert.strictEqual(resolveContext(read('empty.json')).patient.ageYears, null, 'no asOf, no age: the clock is never read');

  // helpers for in-memory variants (built on the fever bundle)
  const base = () => read('fever-no-temperature.json');
  const res = (b, type) => b.entry.map(e => e.resource).filter(r => r.resourceType === type);
  const add = (b, r) => { b.entry.push({ resource: r }); return b; };
  const ctxOf = (b, o) => resolveContext(b, { asOf: ASOF, ...o });
  const cond = (id, code, status = 'active', extra = {}) => ({ resourceType: 'Condition', id, clinicalStatus: { coding: [{ system: CLINICAL_SYSTEM, code: status }] }, code: { coding: [{ system: SN, code }] }, subject: { reference: 'Patient/pt-fever-a' }, ...extra });
  const obs = (id, code, value, date, extra = {}) => ({ resourceType: 'Observation', id, status: 'final', code: { coding: [{ system: LN, code }] }, subject: { reference: 'Patient/pt-fever-a' }, effectiveDateTime: date, valueQuantity: { value, unit: 'Cel', system: UC, code: 'Cel' }, ...extra });

  // 2. conditions: only active and confirmed count; every exclusion is explained
  const ex1 = ctxOf(add(add(add(add(add(base(), cond('c-res', '44054006', 'resolved')), cond('c-inact', '38341003', 'inactive')),
    cond('c-ref', '38341003', 'active', { verificationStatus: { coding: [{ system: VERIFICATION_SYSTEM, code: 'refuted' }] } })), cond('c-prov', '38341003', 'active', { verificationStatus: { coding: [{ system: VERIFICATION_SYSTEM, code: 'provisional' }] } })),
    { ...cond('c-nostatus', '38341003'), clinicalStatus: undefined }));
  assert.deepStrictEqual(ex1.triggers, [`${SN}|386661006`]);
  assert.deepStrictEqual(ex1.excluded.map(e => `${e.resource}:${e.code}`), ['Condition/c-res:not-active', 'Condition/c-inact:not-active', 'Condition/c-ref:not-confirmed', 'Condition/c-prov:not-confirmed', 'Condition/c-nostatus:no-clinical-status']);
  for (const status of ['recurrence', 'relapse']) assert.ok(ctxOf(add(base(), cond('c-x', '44054006', status))).triggers.includes(`${SN}|44054006`), status + ' counts as active');
  assert.ok(ctxOf(add(base(), cond('c-x', '44054006', 'active', { verificationStatus: { coding: [{ system: VERIFICATION_SYSTEM, code: 'confirmed' }] } }))).triggers.includes(`${SN}|44054006`));
  // clinicalStatus coded in a different system is not trusted
  assert.strictEqual(ctxOf(add(base(), { ...cond('c-x', '44054006'), clinicalStatus: { coding: [{ system: 'http://example.org/x', code: 'active' }] } })).excluded[0].code, 'no-clinical-status');

  // 3. ICD-only or unknown diagnosis: kept as insufficient-context, no trigger, never a guess (F-023)
  const icd = ctxOf(add(base(), { ...cond('c-icd', 'x'), code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11' }] } }));
  const icdC = icd.conditions.find(c => c.id === 'c-icd');
  assert.strictEqual(icdC.status, 'insufficient-context'); assert.deepStrictEqual(icdC.triggers, []); assert.deepStrictEqual(icdC.ignored, [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11' }]); assert.ok(/supported system/.test(icdC.reason));
  assert.deepStrictEqual(icd.triggers, [`${SN}|386661006`], 'the ICD condition adds no trigger');
  const mixed = ctxOf(add(base(), { ...cond('c-mix', 'x'), code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11' }, { system: SN, code: '44054006' }] } }));
  assert.ok(mixed.triggers.includes(`${SN}|44054006`)); assert.strictEqual(mixed.conditions.find(c => c.id === 'c-mix').status, 'ok');
  assert.strictEqual(ctxOf(add(base(), { ...cond('c-txt', 'x'), code: { text: 'sugar' } })).conditions.find(c => c.id === 'c-txt').status, 'insufficient-context');

  // 4. observations: latest per concept; date handling; tie-break; count
  const t = (b, list) => { list.forEach(o => add(b, o)); return ctxOf(b).observations[`${LN}|8310-5`]; };
  let o = t(base(), [obs('t1', '8310-5', 37.0, '2026-12-01T08:00:00Z'), obs('t2', '8310-5', 38.0, '2026-12-05T08:00:00Z'), obs('t3', '8310-5', 36.5, '2026-12-03T08:00:00Z')]);
  assert.strictEqual(o.id, 't2'); assert.strictEqual(o.value, 38.0); assert.strictEqual(o.count, 3);
  o = t(base(), [obs('t1', '8310-5', 37.0, '2026-12-05'), obs('t2', '8310-5', 38.0, '2026-12-05T00:00:00Z')]);
  assert.strictEqual(o.id, 't2', 'equal instant: higher id wins');
  o = t(base(), [obs('ta', '8310-5', 37.0, '2026-12-05T10:00:00+05:00'), obs('tb', '8310-5', 38.0, '2026-12-05T06:00:00Z')]);
  assert.strictEqual(o.id, 'tb', 'time zones are compared as instants (05:00Z < 06:00Z)');
  o = t(base(), [obs('t1', '8310-5', 37.0, '2026-12-01'), { ...obs('t2', '8310-5', 38.0, undefined), effectiveDateTime: undefined }]);
  assert.strictEqual(o.id, 't1', 'an undated observation loses to a dated one'); assert.strictEqual(o.count, 2);
  o = t(base(), [{ ...obs('t1', '8310-5', 37.0), effectiveDateTime: undefined, effectivePeriod: { start: '2026-12-01', end: '2026-12-04' } }, { ...obs('t2', '8310-5', 38.0), effectiveDateTime: undefined, effectiveInstant: '2026-12-02T10:00:00Z' }]);
  assert.strictEqual(o.id, 't1', 'effectivePeriod.end is used'); assert.strictEqual(o.date, '2026-12-04');
  o = t(base(), [{ ...obs('t1', '8310-5', 37.0), effectiveDateTime: undefined, issued: '2026-12-02T10:00:00Z' }]);
  assert.strictEqual(o.date, '2026-12-02T10:00:00Z', 'issued is the last fallback');
  o = t(base(), [{ ...obs('t1', '8310-5', 37.0), effectiveDateTime: undefined }]); assert.strictEqual(o.date, null);
  o = t(base(), [obs('t1', '8310-5', 37.0, 'yesterday'), obs('t2', '8310-5', 38.0, '2026-12-01')]); assert.strictEqual(o.id, 't2', 'an invalid date counts as undated');
  // status filter
  for (const status of ['entered-in-error', 'cancelled', 'registered', 'unknown', undefined]) {
    const c = ctxOf(add(base(), obs('t1', '8310-5', 37.0, '2026-12-05', { status })));
    assert.ok(!(`${LN}|8310-5` in c.observations), `status ${status} is not used`); assert.ok(c.excluded.some(e => e.code === 'observation-status'));
  }
  for (const status of ['final', 'amended', 'corrected', 'preliminary']) assert.ok(`${LN}|8310-5` in ctxOf(add(base(), obs('t1', '8310-5', 37.0, '2026-12-05', { status }))).observations);
  // an entered-in-error newer reading does not hide the good older one
  o = t(base(), [obs('t1', '8310-5', 37.0, '2026-12-01'), obs('t2', '8310-5', 99, '2026-12-06', { status: 'entered-in-error' })]); assert.strictEqual(o.id, 't1');
  // value kinds
  assert.strictEqual(ctxOf(add(base(), { ...obs('t1', '8310-5'), valueQuantity: undefined, valueString: 'warm' })).observations[`${LN}|8310-5`].valueType, 'string');
  assert.strictEqual(ctxOf(add(base(), { ...obs('t1', '8310-5'), valueQuantity: undefined, valueInteger: 38 })).observations[`${LN}|8310-5`].value, 38);
  assert.strictEqual(ctxOf(add(base(), { ...obs('t1', '8310-5'), valueQuantity: undefined })).excluded[0].code, 'no-value');
  assert.strictEqual(ctxOf(add(base(), obs('t1', '8310-5', NaN, '2026-12-05'))).excluded[0].code, 'no-value', 'a non-finite quantity is not a value');
  // unit: the UCUM code is preferred, the display unit is the fallback
  assert.strictEqual(ctxOf(add(base(), { ...obs('t1', '8310-5', 37), valueQuantity: { value: 37, unit: '°C' } })).observations[`${LN}|8310-5`].unit, '°C');
  // every supported coding registers; unsupported systems are ignored; no supported code at all is excluded
  const multi = ctxOf(add(base(), { ...obs('t1', '8310-5', 37.0, '2026-12-05'), code: { coding: [{ system: 'http://example.org/local', code: 'T' }, { system: LN, code: '8310-5' }, { system: SN, code: '386725007' }] } }));
  assert.deepStrictEqual(Object.keys(multi.observations), [`${SN}|386725007`, `${LN}|8310-5`].sort(), 'registered under each supported coding, not only coding[0]');
  assert.strictEqual(ctxOf(add(base(), { ...obs('t1', '8310-5', 37.0, '2026-12-05'), code: { coding: [{ system: 'http://example.org/local', code: 'T' }] } })).excluded[0].code, 'no-supported-code');

  // 5. a BP panel with components yields the two component concepts (the importers would miss them)
  const panel = ctxOf(add(base(), { resourceType: 'Observation', id: 'bp1', status: 'final', code: { coding: [{ system: LN, code: '85354-9' }] }, subject: { reference: 'Patient/pt-fever-a' }, effectiveDateTime: '2026-12-02T09:00:00Z',
    component: [{ code: { coding: [{ system: LN, code: '8480-6' }] }, valueQuantity: { value: 142, unit: 'mmHg', system: UC, code: 'mm[Hg]' } }, { code: { coding: [{ system: LN, code: '8462-4' }] }, valueQuantity: { value: 91, unit: 'mmHg', system: UC, code: 'mm[Hg]' } }] }));
  assert.deepStrictEqual(Object.keys(panel.observations).sort(), [`${LN}|8462-4`, `${LN}|8480-6`, `${LN}|85354-9`].sort());
  assert.deepStrictEqual(panel.observations[`${LN}|8480-6`], { value: 142, unit: 'mm[Hg]', valueType: 'quantity', date: '2026-12-02T09:00:00Z', id: 'bp1', status: 'final', count: 1, viaPanel: `${LN}|85354-9` });
  assert.strictEqual(panel.observations[`${LN}|85354-9`].valueType, 'panel'); assert.strictEqual(panel.observations[`${LN}|85354-9`].value, null);
  // a separate, newer systolic observation beats the panel's component
  const both = ctxOf(add(add(base(), { resourceType: 'Observation', id: 'bp1', status: 'final', code: { coding: [{ system: LN, code: '85354-9' }] }, subject: { reference: 'Patient/pt-fever-a' }, effectiveDateTime: '2026-12-02',
    component: [{ code: { coding: [{ system: LN, code: '8480-6' }] }, valueQuantity: { value: 142, code: 'mm[Hg]' } }] }), obs('s1', '8480-6', 150, '2026-12-05')));
  assert.strictEqual(both.observations[`${LN}|8480-6`].id, 's1'); assert.strictEqual(both.observations[`${LN}|8480-6`].count, 2); assert.ok(!('viaPanel' in both.observations[`${LN}|8480-6`]));
  assert.ok(ctxOf(add(base(), { resourceType: 'Observation', id: 'bp2', status: 'final', code: { coding: [{ system: LN, code: '85354-9' }] }, subject: { reference: 'Patient/pt-fever-a' }, component: [] })).excluded.some(e => e.code === 'no-value'), 'a panel with nothing in it is excluded');

  // 6. QuestionnaireResponses: kept with form id and version when the canonical is a VCF one; entered-in-error excluded
  const qr = (id, q, status, authored = '2026-12-05T10:00:00Z') => ({ resourceType: 'QuestionnaireResponse', id, status, questionnaire: q, authored, subject: { reference: 'Patient/pt-fever-a' } });
  const rc = ctxOf(add(add(add(add(base(), qr('q2', 'urn:vcf:questionnaire:body-temperature|1', 'completed')), qr('q1', 'urn:vcf:questionnaire:hba1c', 'in-progress')), qr('q3', 'http://example.org/Questionnaire/other', 'amended')), qr('q4', 'urn:vcf:questionnaire:blood-pressure|2', 'entered-in-error')));
  assert.deepStrictEqual(rc.responses.map(r => [r.id, r.formId, r.formVersion, r.status, r.completed]), [['q1', 'hba1c', null, 'in-progress', false], ['q2', 'body-temperature', 1, 'completed', true], ['q3', null, null, 'amended', true]]);
  assert.deepStrictEqual(rc.excluded.map(e => e.code), ['response-entered-in-error']);
  assert.strictEqual(rc.responses[1].authored, '2026-12-05T10:00:00Z');

  // 7. patient selection and subject filtering
  const other = add(add(base(), cond('c-other', '44054006', 'active', { subject: { reference: 'Patient/someone-else' } })), obs('o-other', '8310-5', 40, '2026-12-06', { subject: { reference: 'Patient/someone-else' } }));
  const oc = ctxOf(other);
  assert.deepStrictEqual(oc.triggers, [`${SN}|386661006`]); assert.deepStrictEqual(oc.observations, {}); assert.deepStrictEqual(oc.excluded.map(e => e.code), ['other-patient', 'other-patient']);
  const two = add(base(), { resourceType: 'Patient', id: 'pt-2', gender: 'male', birthDate: '1980-01-01' }); add(two, cond('c-2', '44054006', 'active', { subject: { reference: 'Patient/pt-2' } }));
  const tc = ctxOf(two); assert.strictEqual(tc.status, 'insufficient-context'); assert.ok(/several Patients/.test(tc.reason)); assert.deepStrictEqual(tc.conditions, []);
  const pick = ctxOf(two, { patientId: 'pt-2' }); assert.strictEqual(pick.status, 'ok'); assert.deepStrictEqual(pick.triggers, [`${SN}|44054006`]); assert.strictEqual(pick.patient.id, 'pt-2'); assert.strictEqual(pick.patient.ageYears, 46);
  assert.strictEqual(ctxOf(base(), { patientId: 'nobody' }).status, 'insufficient-context');
  const noPat = base(); noPat.entry = noPat.entry.filter(e => e.resource.resourceType !== 'Patient');
  const np = ctxOf(noPat); assert.strictEqual(np.status, 'ok'); assert.strictEqual(np.patient, null); assert.deepStrictEqual(np.triggers, [`${SN}|386661006`], 'no Patient resource but one subject: used');
  add(noPat, cond('c-z', '44054006', 'active', { subject: { reference: 'Patient/zzz' } })); assert.strictEqual(ctxOf(noPat).status, 'insufficient-context');
  // subject forms the importers accept
  for (const ref of ['urn:uuid:pt-fever-a', 'http://example.org/fhir/Patient/pt-fever-a', 'Patient/pt-fever-a']) assert.deepStrictEqual(ctxOf(add(base(), cond('c-x', '44054006', 'active', { subject: { reference: ref } }))).triggers, [`${SN}|386661006`, `${SN}|44054006`].sort(), ref);
  const nosub = ctxOf(add(base(), { ...cond('c-x', '44054006'), subject: undefined })); assert.deepStrictEqual(nosub.excluded.map(e => e.code), ['no-subject']);
  assert.strictEqual(ctxOf(add(base(), { ...cond('c-x', '44054006'), id: undefined })).excluded[0].code, 'no-id');

  // 8. bad input never throws and gives insufficient-context; bad options throw TypeError
  for (const bad of [null, undefined, 5, 'x', [], {}, { resourceType: 'Patient' }, { resourceType: 'Bundle' }, { resourceType: 'Bundle', entry: {} }]) {
    const c = resolveContext(bad, { asOf: ASOF }); assert.strictEqual(c.status, 'insufficient-context', JSON.stringify(bad)); assert.ok(c.reason); assert.deepStrictEqual(c.triggers, []);
  }
  const eb = resolveContext({ resourceType: 'Bundle', type: 'collection', entry: [] }, { asOf: ASOF });
  assert.strictEqual(eb.status, 'ok'); assert.strictEqual(eb.patient, null); assert.deepStrictEqual(eb.conditions, []); assert.deepStrictEqual(eb.observations, {});
  const junk = base(); junk.entry.push(null, {}, { resource: null }, { resource: { id: 'x' } }, { resource: { resourceType: 'Encounter', id: 'e' } }, { resource: { resourceType: 'Observation', id: 'o', status: 'final' } });
  assert.strictEqual(ctxOf(junk).status, 'ok', 'junk entries are skipped, not fatal');
  for (const asOf of ['yesterday', '2026-13-01', 5, null, '']) assert.throws(() => resolveContext(base(), { asOf }), TypeError);
  for (const patientId of ['', 'a b', 5, null, '../x']) assert.throws(() => resolveContext(base(), { patientId }), TypeError);
  assert.strictEqual(resolveContext(base(), { asOf: '2026-12-07T10:00:00Z' }).patient.ageYears, 36, 'asOf may be a dateTime');

  // 9. order independence: shuffling the entries gives the same context
  const dm = read('dm2-htn.json'), shuffled = clone(dm); shuffled.entry.reverse();
  assert.deepStrictEqual(resolveContext(shuffled, { asOf: ASOF }), resolveContext(dm, { asOf: ASOF }));
  // 10. dates and ages
  assert.strictEqual(toMs('2026-02-30'), null); assert.strictEqual(toMs('2024-02-29'), Date.UTC(2024, 1, 29)); assert.strictEqual(toMs('2026-12-06T14:30:00'), null);
  assert.strictEqual(ageYears('1990-12-07', '2026-12-07'), 36); assert.strictEqual(ageYears('1990-12-08', '2026-12-07'), 35); assert.strictEqual(ageYears('2030-01-01', '2026-12-07'), null); assert.strictEqual(ageYears('x', '2026-12-07'), null); assert.strictEqual(ageYears('1990-01-01', null), null);
  assert.strictEqual(ageYears('2024-02-29', '2025-02-28'), 0, 'leap-day birthday: not yet 1 on Feb 28');

  // S5.15 complaints: an Observation with category complaint and valueBoolean true triggers like a condition but is listed apart and is never a diagnosis or a measurement
  const CAT = [{ coding: [{ system: 'urn:vibe-rounds:local:observation-category', code: 'complaint' }] }];
  const noCond = () => { const b = base(); b.entry = b.entry.filter(e => e.resource.resourceType !== 'Condition'); return b; };
  const complaint = (id, extra = {}) => ({ resourceType: 'Observation', id, status: 'final', category: CAT, code: { coding: [{ system: SN, code: '386661006', display: 'Fever' }] },
    subject: { reference: 'Patient/pt-fever-a' }, issued: '2026-12-05T08:00:00Z', valueBoolean: true, effectivePeriod: { start: '2026-12-04' }, ...extra });
  let cc = resolveContext(add(noCond(), complaint('cmp-1')), { asOf: ASOF });
  assert.deepStrictEqual(cc.triggers, [`${SN}|386661006`]); assert.deepStrictEqual(cc.conditions, []); assert.deepStrictEqual(cc.observations, {}); assert.deepStrictEqual(cc.excluded, []);
  assert.deepStrictEqual(cc.complaints, [{ id: 'cmp-1', status: 'ok', triggers: [`${SN}|386661006`], ignored: [], onset: '2026-12-04' }]);
  cc = resolveContext(add(noCond(), complaint('cmp-2', { effectivePeriod: undefined, effectiveDateTime: '2026-12-06' })), { asOf: ASOF });
  assert.strictEqual(cc.complaints[0].onset, '2026-12-06', 'no onset period: the date reported');
  for (const [name, extra, code] of [['entered in error', { status: 'entered-in-error' }, 'complaint-status'], ['not present', { valueBoolean: false }, 'complaint-not-reported'], ['no value', { valueBoolean: undefined }, 'complaint-not-reported']]) {
    const r = resolveContext(add(noCond(), complaint('cmp-x', extra)), { asOf: ASOF });
    assert.deepStrictEqual(r.triggers, [], name); assert.deepStrictEqual(r.complaints, [], name); assert.deepStrictEqual(r.excluded.map(e => e.code), [code], name);
  }
  const noSnomed = resolveContext(add(noCond(), complaint('cmp-3', { code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'R50.9' }] } })), { asOf: ASOF });
  assert.deepStrictEqual(noSnomed.triggers, []); assert.strictEqual(noSnomed.complaints[0].status, 'insufficient-context', 'no SNOMED code, no guess');
  const condAndComplaint = resolveContext(add(base(), complaint('cmp-4')), { asOf: ASOF });
  assert.deepStrictEqual(condAndComplaint.triggers, [`${SN}|386661006`], 'a condition and a complaint with one code give one trigger');
  const plain = add(noCond(), complaint('cmp-5', { category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }] }));
  assert.deepStrictEqual(resolveContext(plain, { asOf: ASOF }).triggers, [], 'an ordinary Observation never triggers');

  console.log('context selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

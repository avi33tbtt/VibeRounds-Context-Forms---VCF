'use strict';
// VCF Bundle structure check (T-060): a basic, strict check of the synthetic FHIR R4 test bundles in fixtures/bundles/.
//   checkBundle(bundle)  ->  { ok, errors: [{ code, path, message }] }      pure, no clock, never mutates its input
// It is NOT a FHIR validator. It checks what VCF's runtime and the sibling analytics importers depend on (docs/REUSE-MAP.md section 2):
//   - a collection Bundle tagged synthetic, with exactly one Patient that carries no identifying elements (name, identifier, address, telecom, ...);
//   - unique ids, valid calendar dates, every subject reference `Patient/<id>` pointing at the Patient in the Bundle;
//   - Condition: SNOMED CT in coding[0] (F-023), clinicalStatus present, an onset or recorded date;
//   - Observation: LOINC in coding[0], status, a date, a top-level valueQuantity with a numeric value and the unit written as the UCUM code
//     (the importers read only coding[0], only top-level values, and `valueQuantity.unit`);
//   - QuestionnaireResponse: status, questionnaire, authored date, subject.
// Anything else (other resource types, unknown elements) is allowed only where stated; unknown resource types are refused so a stray real-world resource cannot slip in.
// Self-test:  node src/runtime/bundle-check.js --selftest
const S = require('../forms/schema');
const { collector, done } = S.kit;

const RESOURCE_TYPES = ['Patient', 'Condition', 'Observation', 'QuestionnaireResponse'];
const PATIENT_FIELDS = ['resourceType', 'id', 'meta', 'gender', 'birthDate'];            // everything else could identify a person
const GENDERS = ['male', 'female', 'other', 'unknown'];
const TAG = { system: 'urn:vcf:tag', code: 'synthetic' };
const UCUM = 'http://unitsofmeasure.org';
const QR_STATUSES = ['in-progress', 'completed', 'amended', 'stopped'];
const ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;                                              // FHIR id characters

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.trim().length > 0;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
function validDate(s) {
  if (typeof s !== 'string') return false;
  const m = DATE.exec(s) || DATETIME.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (y < 1900 || y > 2100) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function firstCoding(c, cc, path, system, what) {
  const coding = isObj(cc) && Array.isArray(cc.coding) ? cc.coding : null;
  if (!coding || coding.length === 0 || !isObj(coding[0])) { c.add('no-coding', path, `${what} needs code.coding[0]`); return null; }
  const k = coding[0];
  if (k.system !== system) c.add('wrong-system', `${path}.coding[0].system`, `coding[0] must be ${system} (the importers read only the first coding)`);
  if (!isStr(k.code)) c.add('no-code', `${path}.coding[0].code`, 'coding[0].code is required');
  return k;
}

function subjectRef(c, r, path, patientId) {
  const ref = isObj(r.subject) ? r.subject.reference : undefined;
  if (typeof ref !== 'string') return c.add('no-subject', `${path}.subject.reference`, 'subject.reference is required');
  if (!/^Patient\/[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(ref)) return c.add('bad-subject-form', `${path}.subject.reference`, 'must be "Patient/<id>" (not urn:uuid, not absolute)');
  if (patientId !== null && ref !== `Patient/${patientId}`) return c.add('dangling-subject', `${path}.subject.reference`, `"${ref}" is not the Patient in this Bundle`);
  return true;
}

function checkBundle(b) {
  const c = collector();
  if (!isObj(b)) { c.add('not-object', '$', 'a Bundle must be an object'); return done(c); }
  if (b.resourceType !== 'Bundle') c.add('not-a-bundle', '$.resourceType', 'resourceType must be "Bundle"');
  if (b.type !== 'collection') c.add('bad-bundle-type', '$.type', 'type must be "collection"');
  if (!isStr(b.id) || !ID.test(b.id)) c.add('bad-id', '$.id', 'Bundle id is required (letters, digits, "-" and ".")');
  const tags = isObj(b.meta) && Array.isArray(b.meta.tag) ? b.meta.tag : [];
  if (!tags.some(t => isObj(t) && t.system === TAG.system && t.code === TAG.code)) c.add('not-tagged-synthetic', '$.meta.tag', `Bundle must carry the tag ${TAG.system}|${TAG.code} (synthetic data only)`);
  if (!Array.isArray(b.entry)) { c.add('no-entry', '$.entry', 'entry must be a list'); return done(c); }

  const seen = new Set(), patients = [];
  const resources = [];
  b.entry.forEach((e, i) => {
    const p = `$.entry[${i}]`;
    if (!isObj(e) || !isObj(e.resource)) return c.add('no-resource', p, 'every entry needs a resource');
    const r = e.resource, rp = `${p}.resource`;
    if (!RESOURCE_TYPES.includes(r.resourceType)) return c.add('unknown-resource-type', `${rp}.resourceType`, `"${r.resourceType}" is not allowed in a fixture (${RESOURCE_TYPES.join(', ')})`);
    if (!isStr(r.id) || !ID.test(r.id)) return c.add('bad-id', `${rp}.id`, 'resource id is required (letters, digits, "-" and ".")');
    const key = `${r.resourceType}/${r.id}`;
    if (seen.has(key)) return c.add('duplicate-id', `${rp}.id`, `${key} appears twice`);
    seen.add(key);
    if ('fullUrl' in e && !(typeof e.fullUrl === 'string' && e.fullUrl.endsWith(`/${key}`))) c.add('bad-fullurl', `${p}.fullUrl`, `fullUrl must end with "${key}"`);
    if (r.resourceType === 'Patient') patients.push({ r, rp });
    resources.push({ r, rp });
  });
  if (patients.length !== 1) c.add('patient-count', '$.entry', `exactly one Patient is required (found ${patients.length})`);
  const patientId = patients.length === 1 ? patients[0].r.id : null;

  for (const { r, rp } of resources) {
    if (r.resourceType === 'Patient') {
      for (const k of Object.keys(r)) if (!PATIENT_FIELDS.includes(k)) c.add('patient-identifying-field', `${rp}.${k}`, `"${k}" is not allowed: fixtures carry no identifying elements`);
      if (!GENDERS.includes(r.gender)) c.add('bad-gender', `${rp}.gender`, `gender must be one of ${GENDERS.join(', ')}`);
      if (!DATE.test(r.birthDate || '') || !validDate(r.birthDate)) c.add('bad-date', `${rp}.birthDate`, 'birthDate must be a valid YYYY-MM-DD date');
    } else if (r.resourceType === 'Condition') {
      subjectRef(c, r, rp, patientId);
      firstCoding(c, r.code, `${rp}.code`, S.SYSTEMS.snomed, 'a Condition');
      const cs = isObj(r.clinicalStatus) && Array.isArray(r.clinicalStatus.coding) && isObj(r.clinicalStatus.coding[0]) ? r.clinicalStatus.coding[0].code : undefined;
      if (!['active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved'].includes(cs)) c.add('bad-clinical-status', `${rp}.clinicalStatus`, 'clinicalStatus.coding[0].code must be a FHIR condition-clinical code');
      const date = r.onsetDateTime !== undefined ? r.onsetDateTime : r.recordedDate;
      if (date === undefined) c.add('no-date', `${rp}.onsetDateTime`, 'a Condition needs onsetDateTime or recordedDate');
      else if (!validDate(date)) c.add('bad-date', `${rp}.${r.onsetDateTime !== undefined ? 'onsetDateTime' : 'recordedDate'}`, 'not a valid date or dateTime');
    } else if (r.resourceType === 'Observation') {
      subjectRef(c, r, rp, patientId);
      firstCoding(c, r.code, `${rp}.code`, S.SYSTEMS.loinc, 'an Observation');
      if (!isStr(r.status)) c.add('no-status', `${rp}.status`, 'status is required');
      if ('component' in r) c.add('component-not-imported', `${rp}.component`, 'the importers ignore component[]; emit separate Observations');
      if (r.effectiveDateTime === undefined) c.add('no-date', `${rp}.effectiveDateTime`, 'effectiveDateTime is required');
      else if (!validDate(r.effectiveDateTime)) c.add('bad-date', `${rp}.effectiveDateTime`, 'not a valid date or dateTime');
      const q = r.valueQuantity;
      if (!isObj(q)) c.add('no-value', `${rp}.valueQuantity`, 'a top-level valueQuantity is required');
      else {
        if (typeof q.value !== 'number' || !Number.isFinite(q.value)) c.add('bad-value', `${rp}.valueQuantity.value`, 'value must be a finite number');
        if (!isStr(q.unit)) c.add('no-unit', `${rp}.valueQuantity.unit`, 'unit is required');
        if (q.system !== UCUM) c.add('unit-not-ucum', `${rp}.valueQuantity.system`, `system must be ${UCUM}`);
        if (isStr(q.unit) && q.code !== q.unit) c.add('unit-not-ucum', `${rp}.valueQuantity.code`, 'unit and code must both be the UCUM code (e.g. "Cel", "%", "mm[Hg]")');
      }
    } else if (r.resourceType === 'QuestionnaireResponse') {
      subjectRef(c, r, rp, patientId);
      if (!QR_STATUSES.includes(r.status)) c.add('bad-status', `${rp}.status`, `status must be one of ${QR_STATUSES.join(', ')}`);
      if (!isStr(r.questionnaire)) c.add('no-questionnaire', `${rp}.questionnaire`, 'questionnaire (canonical url) is required');
      if (!validDate(r.authored)) c.add('bad-date', `${rp}.authored`, 'authored must be a valid date or dateTime');
    }
  }
  return done(c);
}

module.exports = { checkBundle, RESOURCE_TYPES, TAG };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const T = require('../terminology');
  const dir = path.join(__dirname, '..', '..', 'fixtures', 'bundles');
  const clone = x => JSON.parse(JSON.stringify(x));
  const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

  // 1. the manifest and the folder agree; the six required fixtures exist; every fixture passes
  const man = read('manifest.json');
  const files = fs.readdirSync(dir).filter(n => n !== 'manifest.json').sort();
  assert.deepStrictEqual(man.bundles.map(b => b.file).sort(), files, 'manifest lists exactly the bundle files');
  assert.deepStrictEqual(files, ['dm2-htn.json', 'dm2-no-hba1c.json', 'empty.json', 'fever-no-temperature.json', 'fever-recent-temperature.json', 'htn-only.json'], 'the six fixtures named in PLAN T-060');
  assert.ok(validDate(man.asOf));
  for (const m of man.bundles) {
    const b = read(m.file), before = JSON.stringify(b);
    const r = checkBundle(b);
    assert.deepStrictEqual(r.errors, [], `${m.file} must pass`);
    assert.strictEqual(JSON.stringify(b), before, 'input never mutated');
    // 2. what the manifest says each fixture holds is what it holds (so the descriptions cannot drift from the data)
    const res = b.entry.map(e => e.resource);
    const conds = res.filter(x => x.resourceType === 'Condition').map(x => x.code.coding[0].system + '|' + x.code.coding[0].code).sort();
    const obs = res.filter(x => x.resourceType === 'Observation').map(x => ({ code: x.code.coding[0].system + '|' + x.code.coding[0].code, value: x.valueQuantity.value, unit: x.valueQuantity.unit, date: x.effectiveDateTime })).sort((a, z) => (a.code < z.code ? -1 : 1));
    assert.deepStrictEqual(conds, m.expect.conditions, `${m.file}: conditions`);
    assert.deepStrictEqual(obs, [...m.expect.observations].sort((a, z) => (a.code < z.code ? -1 : 1)), `${m.file}: observations`);
    // 3. every code a fixture uses is known to the demo terminology, and conditions are all active
    for (const x of res) {
      if (x.resourceType === 'Patient') continue;
      const k = x.code.coding[0];
      assert.ok(T.lookup(k.system, k.code), `${m.file}: ${k.system}|${k.code} is not in the demo terminology`);
      if (x.resourceType === 'Condition') assert.strictEqual(x.clinicalStatus.coding[0].code, 'active');
    }
    assert.ok(b.entry.every(e => e.resource.resourceType !== 'QuestionnaireResponse'), 'no fixture carries a response; T-061/T-062 tests build their own');
  }
  // 4. the content each fixture is named for
  const by = Object.fromEntries(man.bundles.map(m => [m.file.replace('.json', ''), m.expect]));
  assert.deepStrictEqual(by['fever-no-temperature'].observations, []);
  assert.ok(by['fever-recent-temperature'].observations.some(o => o.code.endsWith('|8310-5')) && by['fever-recent-temperature'].conditions.length === 1);
  assert.ok(!by['dm2-no-hba1c'].observations.some(o => o.code.endsWith('|4548-4')) && by['dm2-no-hba1c'].conditions.includes('http://snomed.info/sct|44054006'));
  assert.strictEqual(by['dm2-htn'].conditions.length, 2);
  assert.deepStrictEqual(by['htn-only'].conditions, ['http://snomed.info/sct|38341003']);
  assert.deepStrictEqual(by.empty, { conditions: [], observations: [] });
  const asOfMs = Date.parse(man.asOf);
  const temp = by['fever-recent-temperature'].observations[0];
  assert.ok((asOfMs - Date.parse(temp.date)) / 86400000 < 3, 'the "recent" temperature is within 3 days of asOf');
  const oldBp = by['dm2-htn'].observations[0];
  assert.ok((asOfMs - Date.parse(oldBp.date)) / 86400000 > 365, 'the blood pressure in dm2-htn is more than a year old');

  // 5. bad bundles are refused, each with the expected code (built from a good one)
  const good = read('fever-recent-temperature.json');
  const ent = (b, type) => b.entry.map(e => e.resource).find(r => r.resourceType === type);
  const cases = [
    ['not an object', () => null, 'not-object'],
    ['a list', () => [], 'not-object'],
    ['wrong resourceType', b => { b.resourceType = 'Patient'; }, 'not-a-bundle'],
    ['wrong bundle type', b => { b.type = 'transaction'; }, 'bad-bundle-type'],
    ['no bundle id', b => { delete b.id; }, 'bad-id'],
    ['not tagged synthetic', b => { delete b.meta; }, 'not-tagged-synthetic'],
    ['wrong tag code', b => { b.meta.tag[0].code = 'real'; }, 'not-tagged-synthetic'],
    ['entry missing', b => { delete b.entry; }, 'no-entry'],
    ['entry not a list', b => { b.entry = {}; }, 'no-entry'],
    ['entry without resource', b => { b.entry[1] = {}; }, 'no-resource'],
    ['unknown resource type', b => { b.entry.push({ resource: { resourceType: 'Encounter', id: 'e1' } }); }, 'unknown-resource-type'],
    ['resource without id', b => { delete ent(b, 'Condition').id; }, 'bad-id'],
    ['resource id with a space', b => { ent(b, 'Condition').id = 'a b'; }, 'bad-id'],
    ['duplicate id', b => { b.entry.push(clone(b.entry[1])); }, 'duplicate-id'],
    ['fullUrl does not match', b => { b.entry[1].fullUrl = 'http://example.org/fhir/Condition/other'; }, 'bad-fullurl'],
    ['no patient', b => { b.entry = b.entry.filter(e => e.resource.resourceType !== 'Patient'); }, 'patient-count'],
    ['two patients', b => { b.entry.push({ resource: { resourceType: 'Patient', id: 'pt-2', gender: 'male', birthDate: '1980-01-01' } }); }, 'patient-count'],
    ['patient has a name', b => { ent(b, 'Patient').name = [{ family: 'Test' }]; }, 'patient-identifying-field'],
    ['patient has an identifier', b => { ent(b, 'Patient').identifier = [{ value: '123' }]; }, 'patient-identifying-field'],
    ['patient has an address', b => { ent(b, 'Patient').address = [{ city: 'X' }]; }, 'patient-identifying-field'],
    ['patient has a telecom', b => { ent(b, 'Patient').telecom = [{ value: '555' }]; }, 'patient-identifying-field'],
    ['bad gender', b => { ent(b, 'Patient').gender = 'M'; }, 'bad-gender'],
    ['impossible birthDate', b => { ent(b, 'Patient').birthDate = '1990-02-30'; }, 'bad-date'],
    ['birthDate with a time', b => { ent(b, 'Patient').birthDate = '1990-02-01T10:00:00Z'; }, 'bad-date'],
    ['subject dangling', b => { ent(b, 'Condition').subject.reference = 'Patient/someone-else'; }, 'dangling-subject'],
    ['subject as urn:uuid', b => { ent(b, 'Observation').subject.reference = 'urn:uuid:1234'; }, 'bad-subject-form'],
    ['subject missing', b => { delete ent(b, 'Observation').subject; }, 'no-subject'],
    ['condition coded in ICD-10', b => { ent(b, 'Condition').code.coding[0].system = 'http://hl7.org/fhir/sid/icd-10'; }, 'wrong-system'],
    ['condition coding empty', b => { ent(b, 'Condition').code.coding = []; }, 'no-coding'],
    ['condition without clinicalStatus', b => { delete ent(b, 'Condition').clinicalStatus; }, 'bad-clinical-status'],
    ['condition without a date', b => { delete ent(b, 'Condition').onsetDateTime; }, 'no-date'],
    ['condition with an impossible date', b => { ent(b, 'Condition').onsetDateTime = '2026-13-01'; }, 'bad-date'],
    ['observation coded in SNOMED', b => { ent(b, 'Observation').code.coding[0].system = 'http://snomed.info/sct'; }, 'wrong-system'],
    ['observation: LOINC only in coding[1]', b => { const k = ent(b, 'Observation').code.coding; k.unshift({ system: 'http://example.org/local', code: 'T' }); }, 'wrong-system'],
    ['observation without status', b => { delete ent(b, 'Observation').status; }, 'no-status'],
    ['observation without date', b => { delete ent(b, 'Observation').effectiveDateTime; }, 'no-date'],
    ['observation date without a time zone', b => { ent(b, 'Observation').effectiveDateTime = '2026-12-06T14:30:00'; }, 'bad-date'],
    ['observation with component', b => { ent(b, 'Observation').component = []; }, 'component-not-imported'],
    ['observation without a value', b => { delete ent(b, 'Observation').valueQuantity; }, 'no-value'],
    ['observation value is a string', b => { ent(b, 'Observation').valueQuantity.value = '38.6'; }, 'bad-value'],
    ['observation value is NaN', b => { ent(b, 'Observation').valueQuantity.value = NaN; }, 'bad-value'],
    ['observation unit missing', b => { delete ent(b, 'Observation').valueQuantity.unit; }, 'no-unit'],
    ['unit written as a display symbol', b => { const q = ent(b, 'Observation').valueQuantity; q.unit = '°C'; }, 'unit-not-ucum'],
    ['unit system not UCUM', b => { ent(b, 'Observation').valueQuantity.system = 'http://example.org/units'; }, 'unit-not-ucum']
  ];
  const names = new Set();
  for (const [name, mutate, code] of cases) {
    assert.ok(!names.has(name), 'duplicate case name: ' + name); names.add(name);
    let b = clone(good); const out = mutate(b); if (out !== undefined || mutate.length === 0) b = out;
    const r = checkBundle(b);
    assert.strictEqual(r.ok, false, `${name}: must be refused`);
    assert.ok(r.errors.some(e => e.code === code), `${name}: expected "${code}", got ${r.errors.map(e => e.code).join(', ')}`);
  }
  assert.ok(cases.length >= 10);

  // 6. QuestionnaireResponse is accepted when well formed (T-061/T-062 tests build these), refused when not
  const withQr = clone(good);
  withQr.entry.push({ resource: { resourceType: 'QuestionnaireResponse', id: 'qr-1', status: 'completed', questionnaire: 'urn:vcf:questionnaire:body-temperature|1', authored: '2026-12-06T15:00:00Z', subject: { reference: 'Patient/pt-fever-b' } } });
  assert.deepStrictEqual(checkBundle(withQr).errors, [], 'a well-formed QuestionnaireResponse is allowed');
  for (const [name, mutate, code] of [['bad status', q => { q.status = 'done'; }, 'bad-status'], ['no questionnaire', q => { delete q.questionnaire; }, 'no-questionnaire'], ['bad authored', q => { q.authored = 'yesterday'; }, 'bad-date'], ['dangling subject', q => { q.subject.reference = 'Patient/x'; }, 'dangling-subject']]) {
    const b = clone(withQr); mutate(b.entry[b.entry.length - 1].resource);
    assert.ok(checkBundle(b).errors.some(e => e.code === code), `QuestionnaireResponse ${name}: expected ${code}`);
  }
  // an entry-less Patient-only bundle is valid (the "empty" fixture); one with no entries at all has no Patient and is refused here
  assert.deepStrictEqual(checkBundle({ ...clone(good), entry: [good.entry[0]] }).errors, []);
  assert.ok(checkBundle({ ...clone(good), entry: [] }).errors.some(e => e.code === 'patient-count'));
  // dates: leap day, leap-day on a non-leap year, boundaries
  assert.ok(validDate('2024-02-29') && !validDate('2026-02-29') && !validDate('1899-12-31') && !validDate('2101-01-01') && validDate('2026-12-06T14:30:00.5+05:45'));

  console.log(`bundle-check selftest: ok (${man.bundles.length} fixtures pass, ${cases.length} bad bundles refused)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

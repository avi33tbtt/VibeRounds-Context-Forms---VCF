'use strict';
// VCF trigger normaliser (T-021, F-023): FHIR Condition -> trigger set of concept ids.
//   conditionTriggers(condition) -> { status: 'ok', triggers: ["system|code", ...], ignored: [{system, code}] }
//                                 | { status: 'insufficient-context', reason, triggers: [], ignored: [...] }
//   codingTriggers(codeableConcept, { systems }) -> same shape, for any CodeableConcept and allowed systems.
// A diagnosis is SNOMED CT only (item-kind-system.json, F-023). Codings in any other system (ICD-10, local codes, ...)
// are listed in `ignored` and never become triggers. No SNOMED coding => "insufficient context", never a guess.
// Pure: no clock, no randomness, input never mutated. Triggers are de-duplicated and sorted.
// Self-test:  node src/terminology/triggers.js --selftest
const fs = require('fs');
const path = require('path');
const S = require('../forms/schema.js');

const kinds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'mappings', 'item-kind-system.json'), 'utf8')).kinds;
const DIAGNOSIS_SYSTEMS = [kinds.diagnosis];

function codingTriggers(cc, opts = {}) {
  const systems = opts.systems || DIAGNOSIS_SYSTEMS;
  const out = { status: 'insufficient-context', reason: '', triggers: [], ignored: [] };
  const codings = cc && typeof cc === 'object' && !Array.isArray(cc) && Array.isArray(cc.coding) ? cc.coding : null;
  if (!codings || codings.length === 0) { out.reason = 'no coding present'; return out; }
  const seen = new Set(), ign = new Set();
  for (const c of codings) {
    if (!c || typeof c !== 'object' || typeof c.system !== 'string' || typeof c.code !== 'string') continue;
    const id = `${c.system}|${c.code}`;
    if (systems.includes(c.system) && S.parseConceptId(id) && S.RE.code.test(c.code)) seen.add(id);
    else if (!ign.has(id)) { ign.add(id); out.ignored.push({ system: c.system, code: c.code }); }
  }
  out.triggers = [...seen].sort();
  if (out.triggers.length) { out.status = 'ok'; delete out.reason; return out; }
  out.reason = out.ignored.length ? `no coding in a supported system (${systems.join(', ')}); ${out.ignored.length} other coding(s) ignored` : 'no usable coding present';
  return out;
}

function conditionTriggers(condition) {
  if (!condition || typeof condition !== 'object' || condition.resourceType !== 'Condition') {
    return { status: 'insufficient-context', reason: 'not a Condition resource', triggers: [], ignored: [] };
  }
  return codingTriggers(condition.code, { systems: DIAGNOSIS_SYSTEMS });
}

module.exports = { conditionTriggers, codingTriggers, DIAGNOSIS_SYSTEMS };

function selftest() {
  const assert = require('assert');
  const SN = S.SYSTEMS.snomed, ICD = 'http://hl7.org/fhir/sid/icd-10';
  const cond = coding => ({ resourceType: 'Condition', code: { coding } });
  const FEVER = `${SN}|386661006`;
  assert.deepStrictEqual(DIAGNOSIS_SYSTEMS, [SN], 'diagnosis is SNOMED only');

  // 1. a SNOMED Condition resolves to its trigger set
  assert.deepStrictEqual(conditionTriggers(cond([{ system: SN, code: '386661006', display: 'Fever' }])), { status: 'ok', triggers: [FEVER], ignored: [] });
  // 2. SNOMED plus ICD: ICD is ignored, never a trigger, and does not change the result
  const mixed = conditionTriggers(cond([{ system: ICD, code: 'R50.9' }, { system: SN, code: '386661006' }]));
  assert.deepStrictEqual(mixed.triggers, [FEVER]); assert.deepStrictEqual(mixed.ignored, [{ system: ICD, code: 'R50.9' }]);
  assert.deepStrictEqual(mixed.triggers, conditionTriggers(cond([{ system: SN, code: '386661006' }])).triggers, 'same triggers with or without ICD');
  // 3. only a non-SNOMED code => insufficient context
  for (const coding of [[{ system: ICD, code: 'R50.9' }], [{ system: 'http://example.org/local', code: 'FEV' }], [{ system: S.SYSTEMS.loinc, code: '8310-5' }]]) {
    const r = conditionTriggers(cond(coding));
    assert.strictEqual(r.status, 'insufficient-context'); assert.deepStrictEqual(r.triggers, []); assert.ok(r.ignored.length === 1 && /supported system/.test(r.reason));
  }
  // 4. several SNOMED codings: de-duplicated and sorted
  assert.deepStrictEqual(conditionTriggers(cond([{ system: SN, code: '44054006' }, { system: SN, code: '386661006' }, { system: SN, code: '44054006' }])).triggers, [`${SN}|386661006`, `${SN}|44054006`]);
  // 5. missing, empty or malformed input => insufficient context, no throw
  const bad = [null, undefined, 'x', 5, [], {}, { resourceType: 'Observation' }, { resourceType: 'Condition' }, { resourceType: 'Condition', code: {} },
    { resourceType: 'Condition', code: { text: 'fever' } }, { resourceType: 'Condition', code: { coding: [] } }, { resourceType: 'Condition', code: { coding: 'x' } },
    cond([null, 7, {}, { system: SN }, { code: '1' }, { system: SN, code: 5 }]), cond([{ system: SN, code: '' }]), cond([{ system: SN, code: 'a b' }]), cond([{ system: SN, code: 'a|b' }])];
  for (const b of bad) { const r = conditionTriggers(b); assert.strictEqual(r.status, 'insufficient-context', JSON.stringify(b)); assert.deepStrictEqual(r.triggers, []); }
  // 6. free text alone is never matched
  assert.strictEqual(conditionTriggers({ resourceType: 'Condition', code: { text: 'Fever', coding: [] } }).status, 'insufficient-context');
  // 7. the generic helper honours the systems it is given
  assert.deepStrictEqual(codingTriggers({ coding: [{ system: S.SYSTEMS.loinc, code: '8310-5' }] }, { systems: [S.SYSTEMS.loinc] }).triggers, [`${S.SYSTEMS.loinc}|8310-5`]);
  // 8. the input is never mutated
  const input = cond([{ system: ICD, code: 'R50.9' }, { system: SN, code: '386661006' }]), before = JSON.stringify(input);
  conditionTriggers(input); assert.strictEqual(JSON.stringify(input), before);
  // 9. a trigger built here is a valid relationship trigger id
  assert.ok(S.parseConceptId(FEVER));
  console.log('triggers selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

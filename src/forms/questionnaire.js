'use strict';
// VCF Questionnaire validator (T-011). Pure, no dependencies except ./schema.js and mappings/item-kind-system.json.
//   validateQuestionnaire(q)  ->  { ok, errors: [{ code, path, message }] }     a FHIR R4 Questionnaire, SDC profile declared
//   validateFormDeep(form)    ->  { ok, errors }                                 contract check (schema.js) + Questionnaire check + consistency
// What it enforces is VCF's v1 scope (PLAN section 3, "SDC scope in v1"), written down in docs/SDC-NOTES.md. It is NOT a full FHIR or
// SDC conformance validator: it does not check terminology, FHIRPath, or every FHIR invariant (see docs/SDC-NOTES.md "Not checked").
// Self-test:  node src/forms/questionnaire.js --selftest
const fs = require('fs');
const path = require('path');
const S = require('./schema');

// ---- URLs (confirmed against the SDC IG 4.0.0 pages, see docs/SDC-NOTES.md) -------------------------------------------
const URL = {
  profileBase: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire',
  profileExtractObs: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-extr-obsn',
  observationExtract: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-observationExtract',
  unit: 'http://hl7.org/fhir/StructureDefinition/questionnaire-unit',
  ucum: 'http://unitsofmeasure.org',
  itemKind: 'urn:vcf:extension:item-kind'          // VCF's own extension, not from the IG (decision F-015)
};
const SDC_PROFILES = [URL.profileBase, URL.profileExtractObs];
const EXPRESSION_EXT = /^http:\/\/hl7\.org\/fhir\/uv\/sdc\/StructureDefinition\/sdc-questionnaire-[A-Za-z]*[Ee]xpression$/;

const QUESTIONNAIRE_STATUSES = ['draft', 'active', 'retired', 'unknown'];                    // R4 PublicationStatus
const ITEM_TYPES = ['group', 'display', 'boolean', 'decimal', 'integer', 'date', 'dateTime', 'string', 'text', 'choice', 'quantity'];   // v1 subset of R4
const R4_ITEM_TYPES_ALL = ['group', 'display', 'boolean', 'decimal', 'integer', 'date', 'dateTime', 'time', 'string', 'text', 'url', 'choice', 'open-choice', 'attachment', 'reference', 'quantity'];
const OPERATORS = ['exists', '=', '!=', '>', '<', '>=', '<='];
const ANSWER_KEYS = ['answerBoolean', 'answerDecimal', 'answerInteger', 'answerDate', 'answerDateTime', 'answerString', 'answerCoding', 'answerQuantity'];
const NO_ANSWER_TYPES = ['group', 'display'];
const NUMERIC_TYPES = ['decimal', 'integer', 'quantity'];
const UNIT_KINDS = ['lab', 'measurement'];       // numeric items of these kinds need a UCUM unit (needed for observation extraction)

// ---- item-kind mapping ------------------------------------------------------------------------------------------------
function loadKinds(file = path.join(__dirname, '..', '..', 'mappings', 'item-kind-system.json')) {
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (m.format !== 'vcf/item-kind-system/1') throw new Error('item-kind-system.json: unknown format');
  for (const [k, v] of Object.entries(m.kinds || {})) if (!S.parseConceptId(v + '|x')) throw new Error(`item-kind-system.json: kind "${k}" maps to an unknown system`);
  return m.kinds;
}
const KINDS = loadKinds();

// ---- helpers ----------------------------------------------------------------------------------------------------------
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';
const nonEmpty = v => isStr(v) && v.trim().length > 0;
function collector() { const errors = []; return { errors, add(code, p, message) { errors.push({ code, path: p, message }); return false; } }; }
const exts = (x, url) => (Array.isArray(x && x.extension) ? x.extension : []).filter(e => isObj(e) && e.url === url);

// ---- the validator ----------------------------------------------------------------------------------------------------
function validateQuestionnaire(q, { kinds = KINDS } = {}) {
  const c = collector();
  if (!isObj(q)) { c.add('not-object', '$', 'a Questionnaire must be an object'); return { ok: false, errors: c.errors }; }
  if (q.resourceType !== 'Questionnaire') c.add('not-a-questionnaire', '$.resourceType', 'resourceType must be "Questionnaire"');

  // metadata: url, version, status, SDC profile
  if (!nonEmpty(q.url)) c.add('url-required', '$.url', 'url is required (SDC base profile: 1..1)');
  else if (!/^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(q.url)) c.add('bad-url', '$.url', 'url must be an absolute URI');
  if (!nonEmpty(q.version)) c.add('version-required', '$.version', 'version is required (VCF requires it so every change is a new version)');
  if (!('status' in q)) c.add('status-required', '$.status', 'status is required');
  else if (!QUESTIONNAIRE_STATUSES.includes(q.status)) c.add('bad-status', '$.status', `status must be one of: ${QUESTIONNAIRE_STATUSES.join(', ')}`);
  const profiles = isObj(q.meta) && Array.isArray(q.meta.profile) ? q.meta.profile : [];
  if (!profiles.some(p => SDC_PROFILES.includes(p))) c.add('sdc-profile-required', '$.meta.profile', `declare an SDC profile: ${SDC_PROFILES.join(' or ')}`);

  // expression extensions are out of scope in v1 (root level too)
  checkExtensions(c, q, '$', 'root');

  // collect every linkId first (enableWhen may point forward), and report duplicates
  const items = [];                                   // { item, path, parent }
  const linkIds = new Map();
  const walk = (list, base) => {
    if (!Array.isArray(list)) { c.add('not-array', base, 'item must be a list'); return; }
    list.forEach((it, i) => {
      const p = `${base}[${i}]`;
      if (!isObj(it)) { c.add('not-object', p, 'item must be an object'); return; }
      items.push({ item: it, path: p });
      if (!nonEmpty(it.linkId)) c.add('linkid-required', `${p}.linkId`, 'linkId is required');
      else if (linkIds.has(it.linkId)) c.add('duplicate-linkid', `${p}.linkId`, `linkId "${it.linkId}" is used twice (first at ${linkIds.get(it.linkId)})`);
      else linkIds.set(it.linkId, p);
      if ('item' in it) { if (it.type !== 'group') c.add('item-not-group', `${p}.item`, 'only a group item may have child items'); walk(it.item, `${p}.item`); }
    });
  };
  if (!Array.isArray(q.item) || q.item.length === 0) c.add('items-required', '$.item', 'a form needs at least one item');
  else walk(q.item, '$.item');

  let extractFlags = exts(q, URL.observationExtract).some(e => e.valueBoolean === true);
  for (const { item: it, path: p } of items) {
    checkItem(c, it, p, linkIds, kinds);
    if (exts(it, URL.observationExtract).some(e => e.valueBoolean === true) && !NO_ANSWER_TYPES.includes(it.type)) extractFlags = true;
  }
  if (profiles.includes(URL.profileExtractObs) && !extractFlags)
    c.add('extract-flag-missing', '$.meta.profile', 'the observation-extract profile is declared but nothing is marked with the observationExtract extension (valueBoolean true)');

  return { ok: c.errors.length === 0, errors: c.errors };
}

function checkExtensions(c, x, p, where) {
  const list = Array.isArray(x.extension) ? x.extension : [];
  list.forEach((e, i) => {
    const ep = `${p}.extension[${i}]`;
    if (!isObj(e) || !nonEmpty(e.url)) { c.add('bad-extension', ep, 'extension needs a url'); return; }
    if (EXPRESSION_EXT.test(e.url)) c.add('expression-not-supported', `${ep}.url`, 'FHIRPath/CQL expression extensions are not supported in VCF v1 (backlog)');
    if (e.url === URL.observationExtract) {
      if (typeof e.valueBoolean !== 'boolean') c.add('bad-observation-extract', ep, 'VCF v1 accepts only valueBoolean on the observationExtract extension');
      if (where === 'display') c.add('display-not-extractable', ep, 'a display item cannot be extracted to an Observation (sdc-obsn-1)');
    }
  });
}

function checkItem(c, it, p, linkIds, kinds) {
  // type
  if (!nonEmpty(it.type)) { c.add('type-required', `${p}.type`, 'type is required'); return; }
  if (!R4_ITEM_TYPES_ALL.includes(it.type)) { c.add('bad-item-type', `${p}.type`, `"${it.type}" is not a FHIR R4 item type`); return; }
  if (!ITEM_TYPES.includes(it.type)) { c.add('unsupported-item-type', `${p}.type`, `item type "${it.type}" is not supported in VCF v1 (supported: ${ITEM_TYPES.join(', ')})`); return; }
  checkExtensions(c, it, p, it.type === 'display' ? 'display' : 'item');
  for (const k of ['required', 'repeats', 'readOnly']) if (k in it && typeof it[k] !== 'boolean') c.add('not-boolean', `${p}.${k}`, `${k} must be true or false`);
  if (it.repeats === true) c.add('repeats-not-supported', `${p}.repeats`, 'repeating items are not supported in VCF v1 (one answer per item)');
  if (!nonEmpty(it.text) && it.type !== 'group') c.add('text-required', `${p}.text`, 'text is required');

  // enableWhen
  if ('enableWhen' in it) checkEnableWhen(c, it, p, linkIds);
  else if ('enableBehavior' in it) c.add('enable-behavior-without-enablewhen', `${p}.enableBehavior`, 'enableBehavior needs enableWhen');

  const answerable = !NO_ANSWER_TYPES.includes(it.type);
  if (!answerable) {
    if ('answerOption' in it || 'answerValueSet' in it) c.add('answer-on-non-answerable', p, `${it.type} items cannot have answer definitions`);
    return;
  }

  // coding: kind, primary code system, other codes
  const kindExt = exts(it, URL.itemKind);
  let kind = null;
  if (kindExt.length !== 1) c.add('item-kind-required', `${p}.extension`, `exactly one ${URL.itemKind} extension (valueCode) is required on an answerable item`);
  else if (!isStr(kindExt[0].valueCode) || !(kindExt[0].valueCode in kinds)) c.add('unknown-item-kind', `${p}.extension`, `item kind must be one of: ${Object.keys(kinds).join(', ')}`);
  else kind = kindExt[0].valueCode;

  if (!Array.isArray(it.code) || it.code.length === 0) c.add('code-required', `${p}.code`, 'an answerable item needs at least one code');
  else {
    it.code.forEach((cd, i) => {
      const cp = `${p}.code[${i}]`;
      if (!isObj(cd) || !nonEmpty(cd.system) || !nonEmpty(cd.code)) return c.add('bad-coding', cp, 'a code needs system and code');
      if (!S.parseConceptId(`${cd.system}|${cd.code}`)) c.add('system-not-allowed', `${cp}.system`, `system must be one of: ${Object.values(S.SYSTEMS).join(', ')}`);
      if ('display' in cd && !isStr(cd.display)) c.add('bad-coding', `${cp}.display`, 'display must be a string');
    });
    const first = it.code[0];
    if (kind && isObj(first) && nonEmpty(first.system) && first.system !== kinds[kind])
      c.add('code-system-mismatch', `${p}.code[0].system`, `an item of kind "${kind}" must have its first code from ${kinds[kind]}`);
  }

  // units
  const needsUnit = it.type === 'quantity' || (NUMERIC_TYPES.includes(it.type) && UNIT_KINDS.includes(kind));
  const unitExt = exts(it, URL.unit);
  if (unitExt.length > 1) c.add('bad-unit', `${p}.extension`, 'at most one questionnaire-unit extension');
  if (needsUnit && unitExt.length === 0) c.add('unit-required', `${p}.extension`, `a ${it.type} item${kind ? ` of kind "${kind}"` : ''} needs a questionnaire-unit extension (UCUM)`);
  for (const u of unitExt) {
    const vc = u.valueCoding;
    if (!isObj(vc) || vc.system !== URL.ucum || !nonEmpty(vc.code)) c.add('bad-unit', `${p}.extension`, `questionnaire-unit needs valueCoding with system ${URL.ucum} and a code`);
  }

  // answer definitions
  const isChoice = it.type === 'choice';
  if ('answerValueSet' in it) c.add('valueset-not-supported', `${p}.answerValueSet`, 'external ValueSets are not supported in VCF v1 (inline answerOption only)');
  if (isChoice) {
    if (!Array.isArray(it.answerOption) || it.answerOption.length === 0) { if (!('answerValueSet' in it)) c.add('answer-option-required', `${p}.answerOption`, 'a choice item needs inline answerOption entries'); }
    else it.answerOption.forEach((o, i, all) => {
      const op = `${p}.answerOption[${i}]`;
      const vc = isObj(o) ? o.valueCoding : null;
      if (!isObj(vc) || !nonEmpty(vc.system) || !nonEmpty(vc.code)) return c.add('bad-answer-option', op, 'each option needs valueCoding with system and code');
      if (!S.parseConceptId(`${vc.system}|${vc.code}`)) c.add('system-not-allowed', `${op}.valueCoding.system`, 'answer code system must be an allowed system');
      if (!nonEmpty(vc.display)) c.add('bad-answer-option', `${op}.valueCoding.display`, 'each option needs a display');
      if (all.findIndex(x => isObj(x) && isObj(x.valueCoding) && x.valueCoding.system === vc.system && x.valueCoding.code === vc.code) < i) c.add('duplicate-answer-option', op, `option code "${vc.code}" is listed twice`);
    });
  } else if ('answerOption' in it) c.add('answer-option-not-allowed', `${p}.answerOption`, 'answerOption is only for choice items');
}

function checkEnableWhen(c, it, p, linkIds) {
  const list = it.enableWhen;
  if (!Array.isArray(list) || list.length === 0) return c.add('bad-enable-when', `${p}.enableWhen`, 'enableWhen must be a non-empty list');
  if (list.length > 1 && !('enableBehavior' in it)) c.add('enable-behavior-required', `${p}.enableBehavior`, 'enableBehavior (all or any) is required when there are several enableWhen entries');
  if ('enableBehavior' in it && !['all', 'any'].includes(it.enableBehavior)) c.add('bad-enable-behavior', `${p}.enableBehavior`, 'enableBehavior must be "all" or "any"');
  list.forEach((w, i) => {
    const wp = `${p}.enableWhen[${i}]`;
    if (!isObj(w)) return c.add('bad-enable-when', wp, 'must be an object');
    if (!nonEmpty(w.question)) c.add('enable-when-question-required', `${wp}.question`, 'question (a linkId) is required');
    else if (w.question === it.linkId) c.add('enable-when-self', `${wp}.question`, 'an item cannot depend on itself');
    else if (!linkIds.has(w.question)) c.add('enable-when-unknown-target', `${wp}.question`, `no item has linkId "${w.question}"`);
    if (!OPERATORS.includes(w.operator)) c.add('bad-operator', `${wp}.operator`, `operator must be one of: ${OPERATORS.join(', ')}`);
    const answers = Object.keys(w).filter(k => k.startsWith('answer'));
    if (answers.length !== 1 || !ANSWER_KEYS.includes(answers[0])) c.add('enable-when-answer', wp, `exactly one answer[x] is required (${ANSWER_KEYS.join(', ')})`);
    else if (w.operator === 'exists' && answers[0] !== 'answerBoolean') c.add('enable-when-answer', wp, 'operator "exists" takes answerBoolean');
  });
}

// ---- form + questionnaire together --------------------------------------------------------------------------------------
function validateFormDeep(form, opts) {
  const base = S.validateForm(form);
  const errors = [...base.errors];
  if (base.errors.some(e => e.code === 'not-object')) return { ok: false, errors };
  if (form && form.questionnaire && form.questionnaire.resourceType === 'Questionnaire') {
    for (const e of validateQuestionnaire(form.questionnaire, opts).errors) errors.push({ ...e, path: e.path.replace(/^\$/, '$.questionnaire') });
    if (S.FORM_STATUSES.includes(form.status) && form.questionnaire.version !== String(form.version))
      errors.push({ code: 'version-mismatch', path: '$.questionnaire.version', message: `questionnaire.version must be "${form.version}" (the form's version as text)` });
  }
  return { ok: errors.length === 0, errors };
}

module.exports = { URL, SDC_PROFILES, ITEM_TYPES, KINDS, loadKinds, validateQuestionnaire, validateFormDeep };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const root = path.join(__dirname, '..', '..');
  const read = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const clone = x => JSON.parse(JSON.stringify(x));
  const good = {
    temp: read('fixtures/questionnaires/body-temperature.json'),
    a1c: read('fixtures/questionnaires/hba1c.json'),
    bp: read('fixtures/questionnaires/blood-pressure.json'),
    all: read('fixtures/questionnaires/test-all-types.json')
  };

  // 1. good questionnaires are accepted
  for (const [name, q] of Object.entries(good)) assert.deepStrictEqual(validateQuestionnaire(q).errors, [], `fixture ${name} must be valid`);
  // the T-010 example form is valid at both levels once its questionnaire carries the SDC profile
  const ex = read('docs/examples/form.json');
  assert.deepStrictEqual(validateFormDeep(ex).errors, [], 'T-010 example form must pass the deep check');

  // 2. bad cases: [name, which fixture, mutation (return a value to replace the whole input), expected code]
  const item = q => q.item[0];
  const flat = q => { const out = []; const go = l => (l || []).forEach(i => { out.push(i); go(i.item); }); go(q.item); return out; };
  const ext = (it, url) => it.extension.find(e => e.url === url);
  const bad = [
    ['not a Questionnaire', 'temp', q => { q.resourceType = 'Bundle'; }, 'not-a-questionnaire'],
    ['not an object', 'temp', () => null, 'not-object'],
    ['missing url', 'temp', q => { delete q.url; }, 'url-required'],
    ['relative url', 'temp', q => { q.url = 'body-temperature'; }, 'bad-url'],
    ['missing version', 'temp', q => { delete q.version; }, 'version-required'],
    ['missing status', 'temp', q => { delete q.status; }, 'status-required'],
    ['bad status', 'temp', q => { q.status = 'published'; }, 'bad-status'],
    ['no SDC profile declared', 'temp', q => { delete q.meta; }, 'sdc-profile-required'],
    ['unknown profile only', 'temp', q => { q.meta.profile = ['http://example.org/profile']; }, 'sdc-profile-required'],
    ['no items', 'temp', q => { q.item = []; }, 'items-required'],
    ['item without linkId', 'temp', q => { delete item(q).linkId; }, 'linkid-required'],
    ['duplicate linkId', 'bp', q => { q.item[0].item[1].linkId = q.item[0].item[0].linkId; }, 'duplicate-linkid'],
    ['item without type', 'temp', q => { delete item(q).type; }, 'type-required'],
    ['not an R4 item type', 'temp', q => { item(q).type = 'number'; }, 'bad-item-type'],
    ['item type outside v1 (attachment)', 'temp', q => { item(q).type = 'attachment'; }, 'unsupported-item-type'],
    ['answerable item without code', 'temp', q => { delete item(q).code; }, 'code-required'],
    ['ICD-10 item code refused (F-023)', 'temp', q => { item(q).code[0].system = 'http://hl7.org/fhir/sid/icd-10'; item(q).code[0].code = 'R50.9'; }, 'system-not-allowed'],
    ['code system not allowed', 'temp', q => { item(q).code[0].system = 'http://example.org/codes'; }, 'system-not-allowed'],
    ['code without code value', 'temp', q => { delete item(q).code[0].code; }, 'bad-coding'],
    ['lab item coded from SNOMED', 'a1c', q => { item(q).code[0].system = 'http://snomed.info/sct'; }, 'code-system-mismatch'],
    ['missing item kind', 'temp', q => { item(q).extension = item(q).extension.filter(e => e.url !== URL.itemKind); }, 'item-kind-required'],
    ['unknown item kind', 'temp', q => { ext(item(q), URL.itemKind).valueCode = 'symptom'; }, 'unknown-item-kind'],
    ['measurement without unit', 'temp', q => { item(q).extension = item(q).extension.filter(e => e.url !== URL.unit); }, 'unit-required'],
    ['unit not UCUM', 'temp', q => { ext(item(q), URL.unit).valueCoding.system = 'http://example.org/units'; }, 'bad-unit'],
    ['quantity item without unit', 'all', q => { const it = flat(q).find(i => i.type === 'quantity'); it.extension = it.extension.filter(e => e.url !== URL.unit); }, 'unit-required'],
    ['enableWhen points at a missing item', 'all', q => { flat(q).find(i => i.enableWhen).enableWhen[0].question = 'nope'; }, 'enable-when-unknown-target'],
    ['enableWhen points at itself', 'all', q => { const it = flat(q).find(i => i.enableWhen); it.enableWhen[0].question = it.linkId; }, 'enable-when-self'],
    ['enableWhen with bad operator', 'all', q => { flat(q).find(i => i.enableWhen).enableWhen[0].operator = 'contains'; }, 'bad-operator'],
    ['enableWhen without an answer', 'all', q => { const w = flat(q).find(i => i.enableWhen).enableWhen[0]; delete w.answerCoding; delete w.answerBoolean; delete w.answerString; }, 'enable-when-answer'],
    ['several enableWhen without enableBehavior', 'all', q => { const it = flat(q).find(i => i.enableWhen); it.enableWhen.push({ ...it.enableWhen[0] }); delete it.enableBehavior; }, 'enable-behavior-required'],
    ['answer option listed twice', 'all', q => { const o = flat(q).find(i => i.type === 'choice').answerOption; o.push({ ...o[0] }); }, 'duplicate-answer-option'],
    ['choice without options', 'all', q => { delete flat(q).find(i => i.type === 'choice').answerOption; }, 'answer-option-required'],
    ['choice with a ValueSet', 'all', q => { flat(q).find(i => i.type === 'choice').answerValueSet = 'http://example.org/vs'; }, 'valueset-not-supported'],
    ['answer option with unknown system', 'all', q => { flat(q).find(i => i.type === 'choice').answerOption[0].valueCoding.system = 'http://example.org'; }, 'system-not-allowed'],
    ['answerOption on a non-choice item', 'temp', q => { item(q).answerOption = [{ valueString: 'x' }]; }, 'answer-option-not-allowed'],
    ['calculatedExpression extension', 'temp', q => { item(q).extension.push({ url: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-calculatedExpression', valueExpression: { language: 'text/fhirpath', expression: '1+1' } }); }, 'expression-not-supported'],
    ['repeating item', 'temp', q => { item(q).repeats = true; }, 'repeats-not-supported'],
    ['observationExtract not boolean', 'temp', q => { q.extension = [{ url: URL.observationExtract, valueCode: 'extract' }]; }, 'bad-observation-extract'],
    ['observationExtract on a display item', 'all', q => { flat(q).find(i => i.type === 'display').extension = [{ url: URL.observationExtract, valueBoolean: true }]; }, 'display-not-extractable'],
    ['extract profile without any extract flag', 'temp', q => { q.extension = []; item(q).extension = item(q).extension.filter(e => e.url !== URL.observationExtract); }, 'extract-flag-missing'],
    ['required is not a boolean', 'temp', q => { item(q).required = 'yes'; }, 'not-boolean'],
    ['child items under a non-group', 'temp', q => { item(q).item = [{ linkId: 'x', type: 'string', text: 'x' }]; }, 'item-not-group']
  ];
  const names = new Set();
  for (const [name, which, mutate, code] of bad) {
    assert.ok(!names.has(name), 'duplicate case: ' + name); names.add(name);
    let q = clone(good[which]); const out = mutate(q); if (out !== undefined) q = out;
    const r = validateQuestionnaire(q);
    assert.strictEqual(r.ok, false, `${name}: must be refused`);
    assert.ok(r.errors.some(e => e.code === code), `${name}: expected "${code}", got ${r.errors.map(e => e.code).join(', ')}`);
  }
  assert.ok(bad.length >= 10);

  // 3. deep form check: contract errors and questionnaire errors both show, with paths under $.questionnaire
  const f1 = clone(ex); f1.questionnaire.version = '2'; f1.checksum = S.computeChecksum(f1);
  assert.ok(validateFormDeep(f1).errors.some(e => e.code === 'version-mismatch'), 'questionnaire.version must equal form.version');
  const f2 = clone(ex); delete f2.questionnaire.url; f2.checksum = S.computeChecksum(f2);
  assert.ok(validateFormDeep(f2).errors.some(e => e.code === 'url-required' && e.path === '$.questionnaire.url'));
  const f3 = clone(ex); f3.title = 'edited';
  assert.ok(validateFormDeep(f3).errors.some(e => e.code === 'checksum-mismatch'));
  assert.strictEqual(validateFormDeep(null).ok, false);

  // 4. the kinds mapping obeys the item coding rule from the plan
  assert.deepStrictEqual(KINDS, { diagnosis: S.SYSTEMS.snomed, lab: S.SYSTEMS.loinc, measurement: S.SYSTEMS.loinc, drug: S.SYSTEMS.rxnorm, other: S.SYSTEMS.snomed });
  assert.throws(() => loadKinds(path.join(root, 'package.json')), /unknown format/);

  // 5. the validator never changes its input
  const frozen = clone(good.all), before = JSON.stringify(frozen);
  validateQuestionnaire(frozen);
  assert.strictEqual(JSON.stringify(frozen), before);

  console.log(`src/forms/questionnaire.js selftest: ok (${bad.length} bad Questionnaires refused, ${Object.keys(good).length} fixtures accepted)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

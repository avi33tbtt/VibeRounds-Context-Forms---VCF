'use strict';
// VCF form builder (T-030): create a concept-bound form and emit a deterministic SDC Questionnaire wrapped as vcf/form/1.
//   buildForm(spec)    -> sealed vcf/form/1 object (status "draft"); throws BuilderError
//   createForm(header) -> small chainable wrapper: .addItem(item) / .addGroup(group) / .build()
// Spec:
//   { id, title, version = 1, createdBy, origin = 'human', source?, contextConcepts?: ["system|code"], items: [item] }
// Item (answerable):
//   { linkId, text, type, kind, concept: "system|code" | { system?, code, display? }, required?, unit?, options?, enableWhen?, enableBehavior?, extract? }
//   type: decimal | integer | boolean | date | dateTime | string | choice          kind: diagnosis | lab | measurement | drug | other
//   unit (UCUM code) is required for decimal/integer of kind lab|measurement (enforced by the validator, T-011)
//   options (choice): [ "system|code" | { system?, code, display } ]  inline codes only (T-031 adds its own checks and preview)
//   enableWhen: [ { question, operator, answer } ]  answer[x] is chosen from the target item's type; operator "exists" takes true/false
//   extract: write an Observation on extraction. Default true for lab and measurement, false otherwise.
// Group (layout only):  { type: 'group', linkId, text, items: [item] }
// Determinism: no clock, no randomness; output key order is fixed, so the same spec (in any key order) gives byte-identical JSON.
// Output is always checked with validateFormDeep (T-011); an invalid result throws instead of being returned.
// Not in v1: display items, text/quantity items, calculated or initial values, repeats, external ValueSets (see docs/SDC-NOTES.md).
// Self-test:  node src/forms/builder.js --selftest
const fs = require('fs');
const path = require('path');
const S = require('./schema');
const Q = require('./questionnaire');
const T = require('../terminology/index.js');

const TYPES = ['decimal', 'integer', 'boolean', 'date', 'dateTime', 'string', 'choice'];
const ANSWER_KEY = { boolean: 'answerBoolean', decimal: 'answerDecimal', integer: 'answerInteger', date: 'answerDate', dateTime: 'answerDateTime', string: 'answerString', choice: 'answerCoding' };
const EXTRACT_KINDS = ['lab', 'measurement'];

class BuilderError extends Error {
  constructor(code, errors) {
    super(`${code}: ` + errors.map(e => `${e.path} ${e.code}: ${e.message}`).join('; '));
    this.name = 'BuilderError'; this.code = code; this.errors = errors;
  }
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = v => typeof v === 'string' && v.trim().length > 0;
const clone = x => JSON.parse(JSON.stringify(x));

// "system|code" or { system?, code, display? } -> { system, code, display? } (null if unusable)
function toCoding(x, defaultSystem) {
  if (typeof x === 'string') { const p = S.parseConceptId(x); return p ? { system: p.system, code: p.code } : null; }
  if (!isObj(x) || !nonEmpty(x.code)) return null;
  const system = x.system === undefined ? defaultSystem : x.system;
  if (!nonEmpty(system)) return null;
  const out = { system, code: x.code };
  if (x.display !== undefined) out.display = x.display;
  return out;
}

function checkSpec(spec) {
  const errs = [];
  const add = (code, p, message) => errs.push({ code, path: p, message });
  if (!isObj(spec)) { add('not-object', '$', 'spec must be an object'); return errs; }
  if (!nonEmpty(spec.id)) add('id-required', '$.id', 'id is required');
  if (!nonEmpty(spec.title)) add('title-required', '$.title', 'title is required');
  if (!nonEmpty(spec.createdBy)) add('created-by-required', '$.createdBy', 'createdBy is required');
  if ('version' in spec && !(Number.isInteger(spec.version) && spec.version >= 1)) add('bad-version', '$.version', 'version must be a whole number from 1');
  if ('status' in spec && spec.status !== 'draft') add('status-not-draft', '$.status', 'the builder only creates drafts; release goes through the store (T-040)');
  if (!Array.isArray(spec.items) || spec.items.length === 0) { add('items-required', '$.items', 'a form needs at least one item'); return errs; }
  const seen = new Map();
  const walk = (list, base) => list.forEach((it, i) => {
    const p = `${base}[${i}]`;
    if (!isObj(it)) return add('not-object', p, 'item must be an object');
    if (!nonEmpty(it.linkId)) add('linkid-required', `${p}.linkId`, 'linkId is required');
    else if (seen.has(it.linkId)) add('duplicate-linkid', `${p}.linkId`, `linkId "${it.linkId}" is used twice`);
    else seen.set(it.linkId, it);
    if (!nonEmpty(it.text)) add('text-required', `${p}.text`, 'text is required');
    if (it.type === 'group') {
      if (!Array.isArray(it.items) || it.items.length === 0) add('group-empty', `${p}.items`, 'a group needs items');
      else walk(it.items, `${p}.items`);
      return;
    }
    if (!TYPES.includes(it.type)) return add('unsupported-type', `${p}.type`, `type must be one of: ${TYPES.join(', ')}, or group`);
    if (!(it.kind in Q.KINDS)) add('kind-required', `${p}.kind`, `kind must be one of: ${Object.keys(Q.KINDS).join(', ')}`);
    if (!toCoding(it.concept, Q.KINDS[it.kind])) add('concept-required', `${p}.concept`, 'concept must be "system|code" or { code, system?, display? }');
    if (it.type === 'choice') {
      if (!Array.isArray(it.options) || it.options.length === 0) add('options-required', `${p}.options`, 'a choice item needs options');
      else it.options.forEach((o, j) => { const c = toCoding(o, Q.KINDS[it.kind]); if (!c || !nonEmpty(c.display === undefined ? (T.lookup(`${c.system}|${c.code}`) || {}).display : c.display)) add('bad-option', `${p}.options[${j}]`, 'each option needs a code and a display'); });
    } else if ('options' in it) add('options-not-allowed', `${p}.options`, 'options are only for choice items');
    if ('unit' in it && !nonEmpty(it.unit)) add('bad-unit', `${p}.unit`, 'unit must be a UCUM code string');
    if ('unit' in it && !['decimal', 'integer'].includes(it.type)) add('unit-not-allowed', `${p}.unit`, 'unit is only for decimal and integer items');
    if ('required' in it && typeof it.required !== 'boolean') add('bad-required', `${p}.required`, 'required must be true or false');
    if ('extract' in it && typeof it.extract !== 'boolean') add('bad-extract', `${p}.extract`, 'extract must be true or false');
    if ('enableWhen' in it && (!Array.isArray(it.enableWhen) || it.enableWhen.length === 0)) add('bad-enable-when', `${p}.enableWhen`, 'enableWhen must be a non-empty list');
  });
  walk(spec.items, '$.items');
  // enableWhen targets and answers (needs all linkIds first)
  const check = (list, base) => list.forEach((it, i) => {
    const p = `${base}[${i}]`;
    if (!isObj(it)) return;
    if (it.type === 'group' && Array.isArray(it.items)) check(it.items, `${p}.items`);
    if (!Array.isArray(it.enableWhen)) return;
    it.enableWhen.forEach((w, j) => {
      const wp = `${p}.enableWhen[${j}]`;
      if (!isObj(w) || !('answer' in w)) return add('bad-enable-when', wp, 'each entry needs question, operator and answer');
      const target = seen.get(w.question);
      if (!target) return add('enable-when-unknown-target', `${wp}.question`, `no item has linkId "${w.question}"`);
      if (target.type === 'group') return add('enable-when-target-group', `${wp}.question`, 'enableWhen cannot depend on a group');
      if (w.operator !== 'exists' && !(ANSWER_KEY[target.type] && answerValue(target, w.answer) !== undefined)) add('bad-enable-answer', `${wp}.answer`, `answer does not fit the target item type "${target.type}"`);
    });
  });
  check(spec.items, '$.items');
  return errs;
}

function answerValue(target, a) {
  switch (target.type) {
    case 'boolean': return typeof a === 'boolean' ? a : undefined;
    case 'decimal': case 'integer': return typeof a === 'number' && Number.isFinite(a) && (target.type === 'decimal' || Number.isInteger(a)) ? a : undefined;
    case 'string': case 'date': case 'dateTime': return nonEmpty(a) ? a : undefined;
    case 'choice': { const c = toCoding(a, Q.KINDS[target.kind]); return c ? { system: c.system, code: c.code } : undefined; }
    default: return undefined;
  }
}

function buildItem(it, ctx) {
  if (it.type === 'group') return { linkId: it.linkId, text: it.text, type: 'group', item: it.items.map(x => buildItem(x, ctx)) };
  const coding = toCoding(it.concept, Q.KINDS[it.kind]);
  if (coding.display === undefined) { const f = T.lookup(`${coding.system}|${coding.code}`); coding.display = f ? f.display : it.text; }
  const out = { linkId: it.linkId, text: it.text, type: it.type };
  if (it.required === true) out.required = true;
  const extension = [{ url: Q.URL.itemKind, valueCode: it.kind }];
  if (it.unit !== undefined) extension.push({ url: Q.URL.unit, valueCoding: { system: Q.URL.ucum, code: it.unit, display: it.unit } });
  const extract = it.extract !== undefined ? it.extract : EXTRACT_KINDS.includes(it.kind);
  if (extract) { extension.push({ url: Q.URL.observationExtract, valueBoolean: true }); ctx.extract = true; }
  out.extension = extension;
  out.code = [{ system: coding.system, code: coding.code, display: coding.display }];
  ctx.concepts.push(`${coding.system}|${coding.code}`);
  if (it.type === 'choice') {
    out.answerOption = it.options.map(o => {
      const c = toCoding(o, Q.KINDS[it.kind]);
      return { valueCoding: { system: c.system, code: c.code, display: c.display !== undefined ? c.display : T.lookup(`${c.system}|${c.code}`).display } };
    });
  }
  if (it.enableWhen) {
    out.enableWhen = it.enableWhen.map(w => {
      const target = ctx.byId.get(w.question);
      const e = { question: w.question, operator: w.operator };
      if (w.operator === 'exists') e.answerBoolean = w.answer === true; else e[ANSWER_KEY[target.type]] = answerValue(target, w.answer);
      return e;
    });
    if (it.enableBehavior !== undefined) out.enableBehavior = it.enableBehavior;
  } else if (it.enableBehavior !== undefined) out.enableBehavior = it.enableBehavior;   // validator reports enable-behavior-without-enablewhen
  return out;
}

function buildForm(spec) {
  const errs = checkSpec(spec);
  if (errs.length) throw new BuilderError('bad-spec', errs);
  const s = clone(spec);                                              // never touch the caller's object
  const byId = new Map();
  const index = list => list.forEach(it => { byId.set(it.linkId, it); if (it.type === 'group') index(it.items); });
  index(s.items);
  const ctx = { concepts: [], extract: false, byId };
  const version = s.version === undefined ? 1 : s.version;
  const items = s.items.map(it => buildItem(it, ctx));
  const contextConcepts = s.contextConcepts !== undefined ? s.contextConcepts : [...new Set(ctx.concepts)];
  const questionnaire = {
    resourceType: 'Questionnaire',
    meta: { profile: [ctx.extract ? Q.URL.profileExtractObs : Q.URL.profileBase] },
    url: `urn:vcf:questionnaire:${s.id}`,
    version: String(version),
    name: s.id,
    title: s.title,
    status: 'draft',
    item: items
  };
  const form = {
    format: S.FORMATS.form,
    id: s.id,
    version,
    status: 'draft',
    title: s.title,
    contextConcepts,
    questionnaire,
    origin: s.origin === undefined ? 'human' : s.origin,
    provenance: { source: nonEmpty(s.source) ? s.source : 'VCF form builder (draft, synthetic)' },
    createdBy: s.createdBy
  };
  const sealed = S.seal(form);
  const v = Q.validateFormDeep(sealed);
  if (!v.ok) throw new BuilderError('invalid-form', v.errors);
  return sealed;
}

function createForm(header) {
  const spec = { ...clone(header || {}), items: [] };
  const api = {
    addItem(item) { spec.items.push(clone(item)); return api; },
    addGroup(group) { spec.items.push({ ...clone(group), type: 'group' }); return api; },
    spec: () => clone(spec),
    build: () => buildForm(spec)
  };
  return api;
}

module.exports = { buildForm, createForm, BuilderError, TYPES };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fx = n => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'fixtures', 'questionnaires', n + '.json'), 'utf8'));
  const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc;
  const tempSpec = { id: 'body-temperature', title: 'Body temperature', createdBy: 'selftest', items: [
    { linkId: 'body-temperature', text: 'Body temperature', type: 'decimal', kind: 'measurement', concept: `${LN}|8310-5`, unit: 'Cel', required: true }] };
  const hbaSpec = { id: 'hba1c', title: 'HbA1c', createdBy: 'selftest', items: [
    { linkId: 'hba1c', text: 'Hemoglobin A1c', type: 'decimal', kind: 'lab', concept: `${LN}|4548-4`, unit: '%', required: true }] };
  const bpSpec = { id: 'blood-pressure', title: 'Blood pressure', createdBy: 'selftest', items: [{ type: 'group', linkId: 'blood-pressure', text: 'Blood pressure', items: [
    { linkId: 'systolic', text: 'Systolic blood pressure', type: 'integer', kind: 'measurement', concept: `${LN}|8480-6`, unit: 'mm[Hg]', required: true },
    { linkId: 'diastolic', text: 'Diastolic blood pressure', type: 'integer', kind: 'measurement', concept: `${LN}|8462-4`, unit: 'mm[Hg]', required: true }] }] };

  // 1. the three starter shapes rebuild the hand-written fixtures exactly, and pass T-011 (also inside buildForm)
  for (const [n, spec] of [['body-temperature', tempSpec], ['hba1c', hbaSpec], ['blood-pressure', bpSpec]]) {
    const f = buildForm(spec);
    assert.deepStrictEqual(f.questionnaire, fx(n), 'matches fixture ' + n);
    assert.deepStrictEqual(Q.validateFormDeep(f).errors, []);
    assert.deepStrictEqual(S.validateForm(f).errors, []);
  }
  assert.deepStrictEqual(buildForm(tempSpec).contextConcepts, [`${LN}|8310-5`]);
  assert.deepStrictEqual(buildForm(bpSpec).contextConcepts, [`${LN}|8480-6`, `${LN}|8462-4`]);

  // 2. determinism: same input -> byte-identical output, even with spec keys in another order
  const a = JSON.stringify(buildForm(tempSpec)), b = JSON.stringify(buildForm(clone(tempSpec)));
  assert.strictEqual(a, b);
  const shuffled = { items: [{ unit: 'Cel', required: true, concept: `${LN}|8310-5`, kind: 'measurement', type: 'decimal', text: 'Body temperature', linkId: 'body-temperature' }], createdBy: 'selftest', title: 'Body temperature', id: 'body-temperature' };
  assert.strictEqual(JSON.stringify(buildForm(shuffled)), a, 'key order of the spec does not matter');
  assert.strictEqual(buildForm(tempSpec).checksum, buildForm(tempSpec).checksum);

  // 3. every v1 item type, enableWhen (each answer kind), choice options, concept given as an object, default displays
  const all = buildForm({ id: 'all-types', title: 'All types', createdBy: 'selftest', version: 3, items: [
    { linkId: 'dx', text: 'Diabetes present', type: 'boolean', kind: 'diagnosis', concept: `${SN}|44054006` },
    { linkId: 'drug', text: 'Takes metformin', type: 'boolean', kind: 'drug', concept: { code: '6809' } },
    { linkId: 'n', text: 'A count', type: 'integer', kind: 'other', concept: { system: SN, code: 'TEST-N', display: 'A count' }, enableWhen: [{ question: 'dx', operator: '=', answer: true }] },
    { linkId: 'd', text: 'A decimal', type: 'decimal', kind: 'lab', concept: `${LN}|4548-4`, unit: '%', extract: false, enableWhen: [{ question: 'n', operator: '>=', answer: 2 }, { question: 'drug', operator: 'exists', answer: true }], enableBehavior: 'all' },
    { linkId: 'dt', text: 'Date', type: 'date', kind: 'other', concept: { code: 'TEST-D', display: 'Date' } },
    { linkId: 'dtm', text: 'Date time', type: 'dateTime', kind: 'other', concept: { code: 'TEST-DT', display: 'Date time' } },
    { linkId: 's', text: 'Free text', type: 'string', kind: 'other', concept: { code: 'TEST-S', display: 'Free text' }, enableWhen: [{ question: 'pick', operator: '=', answer: `${SN}|TEST-A` }] },
    { linkId: 'pick', text: 'Pick one', type: 'choice', kind: 'other', concept: { code: 'TEST-P', display: 'Pick one' }, options: [{ code: 'TEST-A', display: 'A' }, `${SN}|386661006`] }] });
  assert.strictEqual(all.version, 3); assert.strictEqual(all.questionnaire.version, '3');
  const it = id => all.questionnaire.item.find(x => x.linkId === id);
  assert.strictEqual(it('drug').code[0].system, S.SYSTEMS.rxnorm); assert.strictEqual(it('drug').code[0].display, 'Metformin', 'display from terminology');
  assert.strictEqual(it('dx').code[0].display, 'Diabetes mellitus type 2');
  assert.deepStrictEqual(it('n').enableWhen, [{ question: 'dx', operator: '=', answerBoolean: true }]);
  assert.deepStrictEqual(it('d').enableWhen, [{ question: 'n', operator: '>=', answerInteger: 2 }, { question: 'drug', operator: 'exists', answerBoolean: true }]);
  assert.strictEqual(it('d').enableBehavior, 'all');
  assert.deepStrictEqual(it('s').enableWhen, [{ question: 'pick', operator: '=', answerCoding: { system: SN, code: 'TEST-A' } }]);
  assert.deepStrictEqual(it('pick').answerOption.map(o => o.valueCoding.code), ['TEST-A', '386661006']);
  assert.strictEqual(it('pick').answerOption[1].valueCoding.display, 'Fever');
  assert.deepStrictEqual(all.questionnaire.meta.profile, [Q.URL.profileBase], 'd is a lab but opted out (extract:false) and nothing else extracts, so the base SDC profile is declared');
  assert.ok(!JSON.stringify(it('d')).includes('observationExtract'));

  // 4. extraction flags and profile
  assert.deepStrictEqual(buildForm({ id: 'no-extract', title: 'No extract', createdBy: 'x', items: [{ linkId: 'b', text: 'B', type: 'boolean', kind: 'other', concept: { code: 'TEST-B', display: 'B' } }] }).questionnaire.meta.profile, [Q.URL.profileBase]);

  // 5. the wrapper builds the same form as buildForm
  const w = createForm({ id: tempSpec.id, title: tempSpec.title, createdBy: 'selftest' }).addItem(tempSpec.items[0]).build();
  assert.strictEqual(JSON.stringify(w), a);

  // 6. bad specs: each refused with the named code (at least 10), and nothing is returned
  const base = () => clone(tempSpec);
  const bad = [
    ['not an object', null, 'not-object'], ['no id', s => { delete s.id; }, 'id-required'], ['no title', s => { delete s.title; }, 'title-required'],
    ['no createdBy', s => { delete s.createdBy; }, 'created-by-required'], ['bad version', s => { s.version = 0; }, 'bad-version'], ['status released', s => { s.status = 'released'; }, 'status-not-draft'],
    ['no items', s => { s.items = []; }, 'items-required'], ['duplicate linkId', s => { s.items.push(clone(s.items[0])); }, 'duplicate-linkid'],
    ['no linkId', s => { delete s.items[0].linkId; }, 'linkid-required'], ['no text', s => { delete s.items[0].text; }, 'text-required'],
    ['unsupported type', s => { s.items[0].type = 'quantity'; }, 'unsupported-type'], ['no kind', s => { delete s.items[0].kind; }, 'kind-required'],
    ['unknown kind', s => { s.items[0].kind = 'banana'; }, 'kind-required'], ['no concept', s => { delete s.items[0].concept; }, 'concept-required'],
    ['concept without code', s => { s.items[0].concept = { display: 'x' }; }, 'concept-required'], ['choice without options', s => { s.items[0].type = 'choice'; delete s.items[0].unit; }, 'options-required'],
    ['options on a decimal', s => { s.items[0].options = ['http://loinc.org|1-1']; }, 'options-not-allowed'], ['option without display', s => { s.items[0].type = 'choice'; delete s.items[0].unit; s.items[0].options = [{ code: 'NOPE-1' }]; }, 'bad-option'],
    ['unit on a boolean', s => { s.items[0].type = 'boolean'; }, 'unit-not-allowed'], ['empty unit', s => { s.items[0].unit = ''; }, 'bad-unit'],
    ['required not boolean', s => { s.items[0].required = 'yes'; }, 'bad-required'], ['extract not boolean', s => { s.items[0].extract = 1; }, 'bad-extract'],
    ['enableWhen empty', s => { s.items[0].enableWhen = []; }, 'bad-enable-when'], ['enableWhen unknown target', s => { s.items[0].enableWhen = [{ question: 'ghost', operator: '=', answer: 1 }]; }, 'enable-when-unknown-target'],
    ['enableWhen wrong answer type', s => { s.items.push({ linkId: 'b', text: 'B', type: 'boolean', kind: 'other', concept: { code: 'TEST-B', display: 'B' }, enableWhen: [{ question: 'body-temperature', operator: '=', answer: 'hot' }] }); }, 'bad-enable-answer'],
    ['enableWhen integer target gets a fraction', s => { s.items.push({ linkId: 'i', text: 'I', type: 'integer', kind: 'other', concept: { code: 'TEST-I', display: 'I' } }, { linkId: 'b', text: 'B', type: 'boolean', kind: 'other', concept: { code: 'TEST-B', display: 'B' }, enableWhen: [{ question: 'i', operator: '=', answer: 1.5 }] }); }, 'bad-enable-answer'],
    ['empty group', s => { s.items.push({ type: 'group', linkId: 'g', text: 'G', items: [] }); }, 'group-empty'],
    ['enableWhen on a group', s => { s.items.push({ type: 'group', linkId: 'g', text: 'G', items: [{ linkId: 'x', text: 'X', type: 'boolean', kind: 'other', concept: { code: 'TEST-X', display: 'X' } }] }, { linkId: 'b', text: 'B', type: 'boolean', kind: 'other', concept: { code: 'TEST-B', display: 'B' }, enableWhen: [{ question: 'g', operator: 'exists', answer: true }] }); }, 'enable-when-target-group']
  ];
  assert.ok(bad.length >= 10);
  for (const [name, mut, code] of bad) {
    const s = mut === null ? null : base(); if (typeof mut === 'function') mut(s);
    assert.throws(() => buildForm(s), e => e instanceof BuilderError && e.code === 'bad-spec' && e.errors.some(x => x.code === code), `${name} -> ${code}`);
  }

  // 7. a spec that passes the builder's own checks but breaks a T-011 rule is refused by the validator, not returned
  assert.throws(() => buildForm({ ...base(), items: [{ linkId: 'u', text: 'U', type: 'decimal', kind: 'measurement', concept: `${LN}|8310-5` }] }),
    e => e.code === 'invalid-form' && e.errors.some(x => x.code === 'unit-required'));
  assert.throws(() => buildForm({ ...base(), items: [{ linkId: 'u', text: 'U', type: 'decimal', kind: 'measurement', concept: `${SN}|386661006`, unit: 'Cel' }] }),
    e => e.code === 'invalid-form' && e.errors.some(x => x.code === 'code-system-mismatch'), 'concept system must match the kind (diagnosis/other = SNOMED, measurement = LOINC)');
  assert.throws(() => buildForm({ ...base(), items: [{ linkId: 'u', text: 'U', type: 'boolean', kind: 'diagnosis', concept: { system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11', display: 'x' } }] }),
    e => e.code === 'invalid-form', 'ICD-10 is refused (F-023)');
  assert.throws(() => buildForm({ ...base(), items: base().items.concat([{ linkId: 'e', text: 'E', type: 'boolean', kind: 'other', concept: { code: 'TEST-E', display: 'E' }, enableWhen: [{ question: 'body-temperature', operator: '>', answer: 38 }, { question: 'body-temperature', operator: '<', answer: 42 }] }]) }),
    e => e.code === 'invalid-form' && e.errors.some(x => x.code === 'enable-behavior-required'));

  // 8. the caller's spec is never mutated
  const spec = clone(bpSpec), before = JSON.stringify(spec);
  buildForm(spec); assert.strictEqual(JSON.stringify(spec), before);
  console.log('builder selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

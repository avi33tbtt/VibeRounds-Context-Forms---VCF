'use strict';
// VCF starter forms (T-032): Body temperature, HbA1c, Blood pressure. Each is one small clinical interaction, built through
// the builder (T-030), validated by T-011, and stored as a draft in forms/drafts/<id>.json. DRAFT / SYNTHETIC: no clinical validity claim.
//   starterSpecs()        -> the three specs
//   buildStarters()       -> the three sealed vcf/form/1 drafts
//   node src/forms/starters.js --write      regenerate forms/drafts/*.json from the specs
//   node src/forms/starters.js --selftest   build, validate, and check the files on disk are exactly the builder's output
// Concept codes come from the demo terminology and are unverified (see src/terminology/demo-subset.json).
const fs = require('fs');
const path = require('path');
const S = require('./schema');
const Q = require('./questionnaire');
const B = require('./builder');

const DRAFTS = path.join(__dirname, '..', '..', 'forms', 'drafts');
const LN = S.SYSTEMS.loinc;
const SOURCE = 'VCF starter form (draft, synthetic, concept codes unverified)';
const base = { createdBy: 'vcf-starter-forms', origin: 'human', source: SOURCE };

function starterSpecs() {
  return [
    { ...base, id: 'body-temperature', title: 'Body temperature', items: [
      { linkId: 'body-temperature', text: 'Body temperature', type: 'decimal', kind: 'measurement', concept: `${LN}|8310-5`, unit: 'Cel', required: true }] },
    { ...base, id: 'hba1c', title: 'HbA1c', items: [
      { linkId: 'hba1c', text: 'Hemoglobin A1c', type: 'decimal', kind: 'lab', concept: `${LN}|4548-4`, unit: '%', required: true }] },
    { ...base, id: 'blood-pressure', title: 'Blood pressure', contextConcepts: [`${LN}|85354-9`, `${LN}|8480-6`, `${LN}|8462-4`], items: [
      { type: 'group', linkId: 'blood-pressure', text: 'Blood pressure', items: [
        { linkId: 'systolic', text: 'Systolic blood pressure', type: 'integer', kind: 'measurement', concept: `${LN}|8480-6`, unit: 'mm[Hg]', required: true },
        { linkId: 'diastolic', text: 'Diastolic blood pressure', type: 'integer', kind: 'measurement', concept: `${LN}|8462-4`, unit: 'mm[Hg]', required: true }] }] }
  ];
}
const buildStarters = () => starterSpecs().map(B.buildForm);
const fileText = form => JSON.stringify(form, null, 2) + '\n';

module.exports = { starterSpecs, buildStarters, DRAFTS };

if (require.main === module && process.argv.includes('--write')) {
  fs.mkdirSync(DRAFTS, { recursive: true });
  for (const f of buildStarters()) { fs.writeFileSync(path.join(DRAFTS, `${f.id}.json`), fileText(f)); console.log('wrote forms/drafts/' + f.id + '.json'); }
}

function selftest() {
  const assert = require('assert');
  const T = require('../terminology/index.js');
  const forms = buildStarters();
  assert.deepStrictEqual(forms.map(f => f.id), ['body-temperature', 'hba1c', 'blood-pressure']);
  for (const f of forms) {
    // passes T-010 and T-011, is a draft, and is one small interaction
    assert.deepStrictEqual(Q.validateFormDeep(f).errors, [], f.id);
    assert.strictEqual(f.status, 'draft'); assert.strictEqual(f.origin, 'human'); assert.strictEqual(f.version, 1);
    assert.ok(!('reviewedBy' in f), 'a draft is never reviewed');
    const answerable = []; (function w(l) { for (const i of l) { if (i.item) w(i.item); else answerable.push(i); } })(f.questionnaire.item);
    assert.ok(answerable.length >= 1 && answerable.length <= 2, 'small form: ' + f.id);
    assert.ok(answerable.every(i => i.required === true));
    // every bound concept is known to the demo terminology (all unverified) and uses a supported system
    for (const id of f.contextConcepts) { assert.ok(T.lookup(id), 'known concept ' + id); }
    for (const i of answerable) { assert.ok(T.lookup(`${i.code[0].system}|${i.code[0].code}`), 'known item code ' + i.linkId); assert.ok(i.extension.some(e => e.url === Q.URL.observationExtract && e.valueBoolean === true), 'extractable ' + i.linkId); }
    // identical to the hand-written fixture from T-011
    assert.deepStrictEqual(f.questionnaire, JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'fixtures', 'questionnaires', f.id + '.json'), 'utf8')), 'matches fixture ' + f.id);
    // stored as a draft: the file on disk is exactly what the builder produces now
    const file = path.join(DRAFTS, `${f.id}.json`);
    assert.ok(fs.existsSync(file), `missing ${file}: run node src/forms/starters.js --write`);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), fileText(f), `forms/drafts/${f.id}.json is out of date: run node src/forms/starters.js --write`);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(Q.validateFormDeep(stored).errors, []); assert.strictEqual(stored.status, 'draft');
  }
  // the three are distinct, and the drafts folder holds exactly these (no stray or ICD content)
  assert.strictEqual(new Set(forms.map(f => f.checksum)).size, 3);
  assert.deepStrictEqual(fs.readdirSync(DRAFTS).filter(n => n.endsWith('.json')).sort(), ['blood-pressure.json', 'body-temperature.json', 'hba1c.json']);
  for (const n of fs.readdirSync(DRAFTS)) assert.ok(!/icd/i.test(fs.readFileSync(path.join(DRAFTS, n), 'utf8')));
  // regeneration is stable
  assert.strictEqual(JSON.stringify(buildStarters()), JSON.stringify(buildStarters()));
  console.log('starters selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

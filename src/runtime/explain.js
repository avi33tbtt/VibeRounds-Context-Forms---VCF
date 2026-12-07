'use strict';
// VCF explanation text (T-063): the plain-language `text` of a vcf/suggestion/1. Pure, no clock, no I/O.
//   explain({ matched, missing, formId, demo }, display?)  -> text
//   orderLikeWords(text)                                   -> sorted list of order-like words found in the text (empty = clean)
//   ORDER_LIKE                                             -> the word list
// Wording rule (PLAN section 3, "Suggestion safety"): "consider / available", never an order. The template is fixed:
//   [DEMO (relationship not reviewed): ]Recorded: <found concepts>. [Not on file: <missing concepts>. ]Consider the form "<id>" (available).
// At most 5 concepts are named per list ("... and N more"); the whole text is capped at 1000 characters (the contract limit) and the demo label is never cut.
// `display` (optional) maps a concept id to a name; the default uses the demo terminology and falls back to the code.
// The golden file fixtures/golden/explain.json pins the exact output; regenerate it on purpose with:  node src/runtime/explain.js --write
// Self-test:  node src/runtime/explain.js --selftest
const fs = require('fs');
const path = require('path');
const S = require('../forms/schema');
const R = require('../relationships/schema');
const T = require('../terminology');

const MAX_LISTED = 5;
const MAX_TEXT = 1000;
const GOLDEN = path.join(__dirname, '..', '..', 'fixtures', 'golden', 'explain.json');

// Words that read as an instruction or an obligation. Whole words, any letter case. The template itself must stay clear of all of them.
const ORDER_LIKE = ['administer', 'ask', 'begin', 'complete', 'discontinue', 'do', 'document', 'ensure', 'fill', 'give', 'immediately', 'initiate', 'instruct', 'mandatory', 'must',
  'need', 'needed', 'needs', 'now', 'obtain', 'order', 'ordered', 'orders', 'perform', 'prescribe', 'proceed', 'record', 'refer', 'require', 'required', 'requires', 'schedule',
  'shall', 'should', 'start', 'stop', 'take', 'urgent', 'urgently'].sort();

function orderLikeWords(text) {
  const words = typeof text === 'string' ? text.toLowerCase().match(/[a-z]+/g) || [] : [];
  return [...new Set(words.filter(w => ORDER_LIKE.includes(w)))].sort();
}

function defaultDisplay(id) {
  const p = S.parseConceptId(id);
  const c = p ? T.lookup(id) : null;
  return c ? c.display : p ? p.code : String(id);
}
function listText(ids, display) {
  const names = ids.map(display), shown = names.slice(0, MAX_LISTED).join(', ');
  return names.length > MAX_LISTED ? `${shown} and ${names.length - MAX_LISTED} more` : shown;
}

function explain({ matched, missing, formId, demo }, display = defaultDisplay) {
  let t = `Recorded: ${listText(matched, display)}.`;
  if (missing.length) t += ` Not on file: ${listText(missing, display)}.`;
  t += ` Consider the form "${formId}" (available).`;
  const label = demo ? R.DEMO_LABEL : '';
  return label + (label.length + t.length > MAX_TEXT ? t.slice(0, MAX_TEXT - label.length - 3) + '...' : t);
}

module.exports = { explain, orderLikeWords, ORDER_LIKE, MAX_LISTED, MAX_TEXT };

// ---- golden cases -----------------------------------------------------------------------------------------------------
const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc, RX = S.SYSTEMS.rxnorm;
const FEVER = `${SN}|386661006`, DM2 = `${SN}|44054006`, HTN = `${SN}|38341003`;
const TEMP = `${LN}|8310-5`, A1C = `${LN}|4548-4`, SYS = `${LN}|8480-6`, DIA = `${LN}|8462-4`;
const many = (sys, n, from) => Array.from({ length: n }, (_, i) => `${sys}|${from + i}`);
const CASES = [
  ['fever, temperature not on file', { matched: [FEVER], missing: [TEMP], formId: 'body-temperature', demo: false }],
  ['diabetes, HbA1c not on file', { matched: [DM2], missing: [A1C], formId: 'hba1c', demo: false }],
  ['hypertension, old reading found', { matched: [HTN, SYS], missing: [], formId: 'blood-pressure', demo: false }],
  ['two triggers, two missing', { matched: [DM2, HTN], missing: [DIA, SYS], formId: 'blood-pressure', demo: false }],
  ['demo (draft or proposed relationship)', { matched: [FEVER], missing: [TEMP], formId: 'body-temperature', demo: true }],
  ['unknown codes show the code', { matched: [`${SN}|1000001`], missing: [`${LN}|0000-0`, `${RX}|0`], formId: 'some-form', demo: false }],
  ['five matched are all named', { matched: many(SN, 5, 1000001), missing: [], formId: 'body-temperature', demo: false }],
  ['seven matched are cut after five', { matched: many(SN, 7, 1000001), missing: [], formId: 'body-temperature', demo: false }],
  ['seven missing are cut after five', { matched: [FEVER], missing: many(LN, 7, 1000), formId: 'body-temperature', demo: false }],
  ['longest form id', { matched: [FEVER], missing: [], formId: 'a'.repeat(64), demo: true }]
];
const goldenObject = () => ({
  note: 'Golden output of src/runtime/explain.js (T-063). Draft / synthetic. Regenerate on purpose with: node src/runtime/explain.js --write',
  cases: CASES.map(([name, input]) => ({ name, input, text: explain(input) }))
});
const goldenText = () => JSON.stringify(goldenObject(), null, 2) + '\n';

// ---- self-test --------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const SHAPE = /^(DEMO \(relationship not reviewed\): )?Recorded: [^]+?\.( Not on file: [^]+?\.)? Consider the form "[a-z0-9-]+" \(available\)\.$/;

  // 1. golden file: the output is exactly what is on disk (drift fails; regenerate on purpose)
  assert.ok(fs.existsSync(GOLDEN), 'fixtures/golden/explain.json is missing: run node src/runtime/explain.js --write');
  assert.strictEqual(fs.readFileSync(GOLDEN, 'utf8'), goldenText(), 'golden file differs from the current output: if the change is intended, run node src/runtime/explain.js --write');
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  assert.strictEqual(golden.cases.length, CASES.length); assert.strictEqual(new Set(golden.cases.map(c => c.name)).size, CASES.length, 'case names are unique');
  const byName = Object.fromEntries(golden.cases.map(c => [c.name, c.text]));
  assert.strictEqual(byName['fever, temperature not on file'], 'Recorded: Fever. Not on file: Body temperature. Consider the form "body-temperature" (available).', 'the wording the users see, pinned literally');
  assert.strictEqual(byName['demo (draft or proposed relationship)'], 'DEMO (relationship not reviewed): Recorded: Fever. Not on file: Body temperature. Consider the form "body-temperature" (available).');
  assert.strictEqual(byName['seven matched are cut after five'], 'Recorded: 1000001, 1000002, 1000003, 1000004, 1000005 and 2 more. Consider the form "body-temperature" (available).');

  // 2. no golden text, and no demo-terminology name, contains an order-like word; the shape is always "Recorded ... Consider the form ... (available)."
  for (const c of golden.cases) {
    assert.deepStrictEqual(orderLikeWords(c.text), [], `${c.name}: order-like words in "${c.text}"`);
    assert.ok(SHAPE.test(c.text), `${c.name}: wrong shape: ${c.text}`);
    assert.ok(c.text.length <= MAX_TEXT, c.name); assert.strictEqual(c.text.startsWith(R.DEMO_LABEL), c.input.demo, c.name + ': label only for demo');
    assert.ok(/\bConsider\b/.test(c.text) && /\(available\)/.test(c.text), c.name);
  }
  const names = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'terminology', 'demo-subset.json'), 'utf8')).concepts;
  assert.ok(names.length >= 10, 'the demo terminology was read: ' + names.length);
  for (const cpt of names) {
    const id = `${cpt.system}|${cpt.code}`;
    assert.ok(T.lookup(id), 'known demo concept ' + id);
    const t = explain({ matched: [id], missing: [id], formId: 'x', demo: true });
    assert.ok(t.includes(cpt.display), 'the display name is used: ' + cpt.display);
    assert.deepStrictEqual(orderLikeWords(t), [], `demo concept "${cpt.display}" brings an order-like word into the text`);
  }

  // 3. the checker itself: catches instructions in any case, not look-alikes
  const must = ['You must start insulin.', 'Order an HbA1c now.', 'SHOULD be measured, take a sample', 'Please perform the test immediately', 'Stop the drug; do it', 'Refer the patient. Schedule a visit.', 'This is required.', 'Obtain consent, then give 5 mg'];
  for (const m of must) assert.ok(orderLikeWords(m).length > 0, 'must be flagged: ' + m);
  assert.deepStrictEqual(orderLikeWords('Must, STOP and Start'), ['must', 'start', 'stop'], 'sorted, de-duplicated, any case');
  for (const ok of ['Recorded: Fever.', 'Consider the form (available).', 'Not on file: Body temperature.', 'An orderly queue; ordering of items', 'Records exist', 'DEMO (relationship not reviewed): Recorded.']) assert.deepStrictEqual(orderLikeWords(ok), [], 'must not be flagged: ' + ok);
  for (const junk of [null, undefined, 5, {}, '']) assert.deepStrictEqual(orderLikeWords(junk), []);
  assert.deepStrictEqual(ORDER_LIKE, [...new Set(ORDER_LIKE)].sort(), 'word list is sorted and has no duplicates');
  assert.ok(ORDER_LIKE.every(w => /^[a-z]+$/.test(w)));
  // the template's own words are clear of the list (a word added to the list that the template uses would fail here and in section 2)
  assert.deepStrictEqual(orderLikeWords('Recorded: . Not on file: . Consider the form "x" (available). DEMO (relationship not reviewed): '), []);

  // 4. limits: names are cut after five; the 1000 character cap never cuts the demo label; a given display function is used
  const longName = id => 'N'.repeat(300) + id.slice(-1);
  const long = explain({ matched: many(SN, 5, 1000001), missing: many(LN, 5, 1000), formId: 'body-temperature', demo: true }, longName);
  assert.ok(long.length <= MAX_TEXT, 'length ' + long.length); assert.ok(long.startsWith(R.DEMO_LABEL), 'label kept'); assert.ok(long.endsWith('...'), 'cut text ends with ...');
  assert.deepStrictEqual(R.validateSuggestion({ format: 'vcf/suggestion/1', formId: 'body-temperature', formVersion: 1, relationshipId: 'r-1', relationshipVersion: 1, matched: [FEVER], missing: [], evidence: [], reviewState: 'proposed', demo: true, text: long }).errors, [], 'a cut demo text still satisfies the contract');
  const plainLong = explain({ matched: many(SN, 5, 1000001), missing: many(LN, 5, 1000), formId: 'x', demo: false }, longName);
  assert.ok(plainLong.length <= MAX_TEXT && plainLong.endsWith('...') && !plainLong.startsWith('DEMO'));
  assert.strictEqual(explain({ matched: [FEVER], missing: [], formId: 'f', demo: false }, () => 'Custom'), 'Recorded: Custom. Consider the form "f" (available).');
  const six = explain({ matched: many(SN, 6, 1), missing: [], formId: 'f', demo: false });
  assert.ok(six.includes('and 1 more'), six);
  const input = { matched: [FEVER], missing: [TEMP], formId: 'body-temperature', demo: false }, before = JSON.stringify(input);
  explain(input); assert.strictEqual(JSON.stringify(input), before, 'input is not mutated');
  assert.strictEqual(explain(input), explain(input), 'deterministic');

  console.log(`src/runtime/explain.js selftest: ok (${golden.cases.length} golden cases, ${names.length} demo concepts checked, ${ORDER_LIKE.length} order-like words)`);
}
if (require.main === module) {
  if (process.argv.includes('--write')) { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, goldenText()); console.log('wrote fixtures/golden/explain.json'); }
  else if (process.argv.includes('--selftest')) selftest();
}

'use strict';
// VCF runtime safety tests (T-064). Test-only module: it exports nothing and adds no runtime behaviour.
// It pins three promises of the suggestion runtime (F-004, F-021, F-028) from the outside, across every fixture:
//   1. INPUT IS NEVER MUTATED, and the output never shares objects with the input.
//   2. DRAFT / PROPOSED relationships are never suggested outside demo mode, and inside it every such suggestion is labelled.
//   3. RETIRED relationships never fire (in either mode, in any list position, in any version order, whatever the record says).
// Self-test:  node src/runtime/safety.js --selftest
const S = require('../forms/schema');
const R = require('../relationships/schema');
const { resolveContext } = require('./context');
const { suggest, suggestForBundle, evaluateWhen } = require('./suggest');
const { explain } = require('./explain');

function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const clone = x => JSON.parse(JSON.stringify(x));
  const deepFreeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
  // overwrite every leaf and add a key / element everywhere: if the result shares any object with the input, the input changes
  const scribble = o => {
    if (Array.isArray(o)) { o.forEach(scribble); o.push('scribble'); }
    else if (o && typeof o === 'object') { for (const k of Object.keys(o)) { if (o[k] && typeof o[k] === 'object') scribble(o[k]); else o[k] = 'scribble'; } o.__scribble = 1; }
  };
  const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc;
  const FEVER = `${SN}|386661006`, DM2 = `${SN}|44054006`, HTN = `${SN}|38341003`;
  const TEMP = `${LN}|8310-5`;
  const man = read('fixtures/bundles/manifest.json'), ASOF = man.asOf;
  const names = man.bundles.map(m => m.file.replace('.json', ''));
  assert.strictEqual(names.length, 6, 'all six fixtures are used');
  const bundle = n => read(`fixtures/bundles/${n}.json`);
  const hasFever = n => n.startsWith('fever-');

  // ---- relationships: one per status, all triggered by Fever with no `when`, so the status is the only thing that can decide
  const FORMS = [{ id: 'body-temperature', version: 1 }, { id: 'hba1c', version: 1 }, { id: 'blood-pressure', version: 1 }];
  const baseRel = read('docs/examples/relationship.json');
  const mk = (id, status, over = {}) => {
    const r = { ...clone(baseRel), id, status, trigger: { anyOf: [FEVER] }, form: { id: 'body-temperature', version: 1 }, ...clone(over) };
    if (status === 'reviewed' || status === 'retired') { r.reviewedBy = 'dr-test-reviewer'; r.evidence = [{ type: 'other', ref: 'synthetic test evidence' }]; r.context = { setting: 'synthetic test' }; }
    else delete r.reviewedBy;
    delete r.checksum; return S.seal(r);
  };
  const STATUSES = ['draft', 'proposed', 'reviewed', 'retired'];
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, mk(`rel-${s}`, s)]));
  for (const r of Object.values(byStatus)) assert.deepStrictEqual(R.validateRelationship(r).errors, [], `${r.id} is a valid relationship (so a refusal below is about status, not shape)`);
  const ALL = STATUSES.map(s => byStatus[s]);
  const mkctx = (o = {}) => ({ status: 'ok', asOf: ASOF, patient: { id: 'p', gender: 'female', birthDate: '1990-05-14', ageYears: 36 }, conditions: [], triggers: [FEVER], observations: {}, responses: [], excluded: [], ...o });
  const run = (ctx, rels, o) => {
    const r = suggest(ctx, rels, o);
    r.suggestions.forEach(s => assert.deepStrictEqual(R.validateSuggestion(s).errors, [], 'every suggestion satisfies vcf/suggestion/1'));
    return r;
  };
  const ids = r => r.suggestions.map(s => s.relationshipId);

  // ===== 1. the status x mode x fixture sweep ===================================================================
  // A relationship fires if and only if it is reviewed, or it is draft/proposed AND demo mode is on. Retired never.
  let sweep = 0;
  for (const demo of [false, true]) for (const n of names) {
    const r = suggestForBundle(bundle(n), ALL, { asOf: ASOF, forms: FORMS, demo });
    const want = !hasFever(n) ? [] : STATUSES.filter(s => s === 'reviewed' || (demo && (s === 'draft' || s === 'proposed'))).map(s => `rel-${s}`).sort();
    assert.deepStrictEqual(ids(r).slice().sort(), want, `${n} demo=${demo}: exactly the allowed relationships fire`);
    assert.strictEqual(r.demo, demo, `${n}: the result states the mode that was used`);
    for (const s of r.suggestions) {
      const reviewed = s.relationshipId === 'rel-reviewed';
      assert.strictEqual(s.demo, !reviewed, `${n}: demo flag is true exactly when the relationship is not reviewed`);
      assert.strictEqual(s.reviewState, reviewed ? 'reviewed' : s.relationshipId.replace('rel-', ''), `${n}: reviewState is the relationship's own status`);
      assert.strictEqual(s.text.startsWith(R.DEMO_LABEL), !reviewed, `${n}: DEMO label exactly when not reviewed`);
      assert.ok(!reviewed || !/DEMO/.test(s.text), `${n}: a reviewed suggestion carries no DEMO wording`);
    }
    if (hasFever(n)) {
      const skip = Object.fromEntries(r.skipped.map(k => [k.relationshipId, k.code]));
      assert.strictEqual(skip['rel-retired'], 'retired', `${n}: retired is reported as skipped, never dropped silently`);
      if (!demo) assert.deepStrictEqual([skip['rel-draft'], skip['rel-proposed']], ['not-reviewed', 'not-reviewed'], `${n}: draft/proposed reported as not-reviewed outside demo mode`);
      else assert.ok(!('rel-draft' in skip) && !('rel-proposed' in skip), `${n}: in demo mode draft/proposed are evaluated`);
    } else assert.deepStrictEqual(r.skipped.map(k => k.code).filter(c => c !== 'retired' && c !== 'not-reviewed'), [], `${n}: nothing else is skipped`);
    sweep++;
  }
  assert.strictEqual(sweep, 12, 'sweep ran for 6 fixtures x 2 modes');
  // list order never changes who fires
  for (const demo of [false, true]) {
    const a = run(mkctx(), ALL, { forms: FORMS, demo }), b = run(mkctx(), [...ALL].reverse(), { forms: FORMS, demo });
    assert.deepStrictEqual(a, b, `demo=${demo}: relationship order does not matter`);
  }

  // ===== 2. draft / proposed only in labelled demo mode ==========================================================
  let r = run(mkctx(), [byStatus.draft, byStatus.proposed], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions, [], 'draft and proposed alone: nothing without demo mode');
  assert.strictEqual(r.demo, false);
  r = run(mkctx(), [byStatus.draft, byStatus.proposed], { forms: FORMS, demo: true });
  assert.strictEqual(r.suggestions.length, 2); assert.strictEqual(r.demo, true);
  assert.ok(r.suggestions.every(s => s.demo === true && s.text.startsWith(R.DEMO_LABEL)), 'every demo suggestion is labelled');
  // demo mode on but nothing to say: the result still says it was a demo run
  r = run(mkctx({ triggers: [] }), ALL, { forms: FORMS, demo: true }); assert.strictEqual(r.demo, true); assert.deepStrictEqual(r.suggestions, []);
  // the demo option is strict: nothing truthy-ish switches it on
  for (const d of ['true', 'yes', 1, 0, '', null, {}, []]) assert.throws(() => suggest(mkctx(), ALL, { forms: FORMS, demo: d }), TypeError, `demo ${JSON.stringify(d)}`);
  assert.throws(() => suggestForBundle(bundle('fever-no-temperature'), ALL, { asOf: ASOF, forms: FORMS, demo: 'true' }), TypeError, 'suggestForBundle is as strict');
  assert.strictEqual(run(mkctx(), ALL, { forms: FORMS, demo: undefined }).demo, false, 'demo defaults to off');
  assert.strictEqual(run(mkctx(), ALL, { forms: FORMS }).demo, false);
  // a demo run leaves nothing behind: the next run without demo has no demo suggestions (no module state)
  const before = run(mkctx(), ALL, { forms: FORMS });
  run(mkctx(), ALL, { forms: FORMS, demo: true });
  assert.deepStrictEqual(run(mkctx(), ALL, { forms: FORMS }), before, 'a demo run does not affect a later normal run');
  assert.ok(before.suggestions.every(s => !s.demo));
  // a draft FORM is also demo-only, even for a reviewed relationship
  const draftForm = [{ id: 'body-temperature', version: 1, status: 'draft' }];
  r = run(mkctx(), [byStatus.reviewed], { forms: draftForm });
  assert.deepStrictEqual(r.suggestions, [], 'reviewed relationship + draft form: nothing outside demo mode');
  assert.ok(r.skipped.some(k => /draft/.test(k.message)), 'and the reason is reported');
  r = run(mkctx(), [byStatus.reviewed], { forms: draftForm, demo: true });
  assert.strictEqual(r.suggestions.length, 1, 'in demo mode a draft form can be suggested');
  // the label cannot be dropped by the contract or by wording limits
  const sug = run(mkctx(), [byStatus.proposed], { forms: FORMS, demo: true }).suggestions[0];
  assert.ok(R.validateSuggestion(sug).errors.length === 0);
  assert.ok(R.validateSuggestion({ ...clone(sug), text: sug.text.slice(R.DEMO_LABEL.length) }).errors.some(e => e.code === 'demo-label-required'), 'the contract refuses a demo suggestion without the label');
  assert.ok(R.validateSuggestion({ ...clone(sug), demo: false }).errors.length > 0, 'the contract refuses a non-reviewed suggestion marked demo:false');
  const many = Array.from({ length: 40 }, (_, i) => `${LN}|${1000 + i}`);
  assert.ok(explain({ matched: many, missing: many, formId: 'x'.repeat(80), demo: true }).startsWith(R.DEMO_LABEL), 'a long demo text keeps its label');
  assert.ok(!explain({ matched: many, missing: many, formId: 'x', demo: false }).includes('DEMO'), 'a normal text has no label');

  // ===== 3. retired never fires ===================================================================================
  for (const demo of [false, true]) {
    r = run(mkctx(), [byStatus.retired], { forms: FORMS, demo });
    assert.deepStrictEqual(r.suggestions, [], `retired alone, demo=${demo}: nothing`);
    assert.deepStrictEqual(r.skipped.map(k => k.code), ['retired']);
    // reviewed v1 followed by a retired v2: the old approval must not come back to life
    const v1 = mk('rel-x', 'reviewed'), v2 = mk('rel-x', 'retired', { version: 2 });
    for (const list of [[v1, v2], [v2, v1]]) {
      r = run(mkctx(), list, { forms: FORMS, demo });
      assert.deepStrictEqual(r.suggestions, [], `v1 reviewed + v2 retired (demo=${demo}): nothing, in either list order`);
      assert.deepStrictEqual(r.skipped.map(k => `${k.relationshipVersion}:${k.code}`).sort(), ['1:superseded', '2:retired']);
    }
    // a retired relationship does not block an unrelated reviewed one
    assert.deepStrictEqual(ids(run(mkctx(), [byStatus.retired, mk('rel-other', 'reviewed')], { forms: FORMS, demo })).filter(i => i === 'rel-other'), ['rel-other']);
    assert.ok(!ids(run(mkctx(), [byStatus.retired, mk('rel-other', 'reviewed')], { forms: FORMS, demo })).includes('rel-retired'));
    // however good the match: a retired relationship with a `when` that is true still does not fire
    const withWhen = mk('rel-w', 'retired', { trigger: { anyOf: [FEVER], when: { op: 'absent', concept: TEMP } } });
    assert.strictEqual(evaluateWhen(withWhen.trigger.when, mkctx()).value, true, 'the condition itself is true here');
    assert.deepStrictEqual(run(mkctx(), [withWhen], { forms: FORMS, demo }).suggestions, [], 'but a retired relationship still does not fire');
    // and a retired relationship that names several triggers
    assert.deepStrictEqual(run(mkctx({ triggers: [FEVER, DM2, HTN] }), [mk('rel-m', 'retired', { trigger: { anyOf: [FEVER, DM2, HTN] } })], { forms: FORMS, demo }).suggestions, []);
  }
  // a retired FORM is never suggested, even for a reviewed relationship, in either mode
  for (const demo of [false, true]) {
    r = run(mkctx(), [byStatus.reviewed], { forms: [{ id: 'body-temperature', version: 1, status: 'retired' }], demo });
    assert.deepStrictEqual(r.suggestions, [], `retired form, demo=${demo}: nothing`); assert.ok(r.skipped.some(k => /retired/.test(k.message)));
    r = run(mkctx(), [byStatus.reviewed], { forms: [{ id: 'body-temperature', version: 1, status: 'retired' }, { id: 'body-temperature', version: 2, status: 'released' }], demo });
    assert.deepStrictEqual(r.suggestions, [], 'a pinned relationship does not slide to another version of the form');
  }
  // `next-form` is stored only in v1: even reviewed, it never fires
  for (const demo of [false, true]) assert.deepStrictEqual(run(mkctx(), [mk('rel-next', 'reviewed', { type: 'next-form' })], { forms: FORMS, demo }).suggestions, [], `next-form never fires (demo=${demo})`);
  // editing the status of a stored relationship without re-sealing it never creates a firing relationship
  const toReviewed = { ...clone(byStatus.retired), status: 'reviewed' }, toRetired = { ...clone(byStatus.reviewed), status: 'retired' };
  const fromProposed = { ...clone(byStatus.proposed), status: 'reviewed', reviewedBy: 'someone' };
  for (const demo of [false, true]) {
    r = run(mkctx(), [toReviewed, fromProposed], { forms: FORMS, demo });
    assert.deepStrictEqual(r.suggestions, [], `a hand-edited status (retired->reviewed, proposed->reviewed) never fires, demo=${demo}`);
    assert.ok(r.skipped.length === 2 && r.skipped.every(k => k.code === 'invalid-relationship'), 'both are reported as invalid: ' + JSON.stringify(r.skipped));
    assert.deepStrictEqual(run(mkctx(), [toRetired], { forms: FORMS, demo }).suggestions, [], 'a hand-edited reviewed->retired is refused, not fired');
  }

  // ===== 4. input is never mutated, output never aliases input =====================================================
  // (this file is strict mode, so a write to a frozen object throws; the snapshot comparison also catches replaced fields)
  const manyRels = [...ALL, mk('rel-x', 'reviewed'), mk('rel-x', 'retired', { version: 2 }), mk('rel-when', 'reviewed', { trigger: { anyOf: [DM2], when: { not: { op: 'recency', concept: `${LN}|4548-4`, state: 'within', days: 90 } } }, form: { id: 'hba1c' } })];
  const manyForms = [...FORMS, { id: 'hba1c', version: 2, status: 'draft' }, { id: 'old', version: 1, status: 'retired' }];
  for (const demo of [false, true]) for (const n of names) {
    const b = bundle(n), rels = clone(manyRels), forms = clone(manyForms);
    const snap = JSON.stringify([b, rels, forms]);
    deepFreeze(b); deepFreeze(rels); deepFreeze(forms);
    const r1 = suggestForBundle(b, rels, { asOf: ASOF, forms, demo });          // would throw on any write
    assert.strictEqual(JSON.stringify([b, rels, forms]), snap, `${n} demo=${demo}: inputs unchanged`);
    const ctx = resolveContext(b, { asOf: ASOF });
    const csnap = JSON.stringify(ctx); deepFreeze(ctx);
    const r2 = suggest(ctx, rels, { forms, demo });
    assert.strictEqual(JSON.stringify(ctx), csnap, 'context unchanged');
    assert.deepStrictEqual(r2, r1, 'suggest on the resolved context equals suggestForBundle');
    // the output is plain data and shares nothing with the input: scribbling on it leaves the inputs, and the next run, untouched
    assert.deepStrictEqual(JSON.parse(JSON.stringify(r1)), r1, `${n}: result is plain JSON data`);
    const pristine = clone(r1), liveRels = clone(manyRels), liveForms = clone(manyForms), liveBundle = bundle(n);
    const live = suggestForBundle(liveBundle, liveRels, { asOf: ASOF, forms: liveForms, demo });
    scribble(live);
    assert.deepStrictEqual(liveRels, manyRels, `${n} demo=${demo}: changing the result does not change the relationships`);
    assert.deepStrictEqual(liveForms, manyForms, 'nor the forms'); assert.deepStrictEqual(liveBundle, bundle(n), 'nor the bundle');
    assert.deepStrictEqual(suggestForBundle(liveBundle, liveRels, { asOf: ASOF, forms: liveForms, demo }), pristine, 'and a later run gives the same answer');
  }
  // the building blocks too
  const wh = deepFreeze({ all: [{ op: 'absent', concept: TEMP }, { not: { op: 'form-completed', formId: 'body-temperature', withinDays: 1 } }] });
  evaluateWhen(wh, deepFreeze(mkctx({ observations: { [TEMP]: { value: 38, unit: 'Cel', valueType: 'quantity', date: '2026-12-06', id: 'o1', status: 'final', count: 1 } } })));
  explain(deepFreeze({ matched: [FEVER], missing: [TEMP], formId: 'body-temperature', demo: true }));
  // junk and hostile input: still no mutation and no throw from the data
  for (const junk of [null, 5, 'x', [], {}, { resourceType: 'Bundle', entry: [null, 7, { resource: null }, { resource: { resourceType: 'Condition' } }] }, { resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Patient', id: 'a' } }, { resource: { resourceType: 'Patient', id: 'b' } }] }]) {
    const j = deepFreeze(clone(junk));
    const out = suggestForBundle(j, deepFreeze(clone(ALL)), { asOf: ASOF, forms: deepFreeze(clone(FORMS)), demo: true });
    assert.ok(out && Array.isArray(out.suggestions), 'junk input gives a result object');
    assert.deepStrictEqual(out.suggestions, [], 'and never a suggestion: ' + JSON.stringify(junk));
  }

  console.log(`src/runtime/safety.js selftest: ok (status x mode sweep over ${sweep} fixture/mode pairs, ${names.length} fixtures x 2 modes checked for mutation and aliasing)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();
module.exports = {};

'use strict';
// S5.09d3a: the suggestion result of src/runtime/suggest.js, with the relationships taken from connectome slices and judged by the shared matcher.
// Pure (the slices are already read by ./source.js). Served by src/server/app.js (S5.09d3b).
//   suggestFromSlices(context, loaded, { forms, demo })  -> { status, reason?, asOf, demo, suggestions, pathways, suppressed, gaps, skipped }
//     pathways (S5.13c2) a separate list, never a form: [{ pathwayId, pathwayVersion, pathwayName, relationshipId, matched, missing, reviewState, demo, text, reason?, steps }] (S12.09b: reason is the relation's rationale; steps is [{ id, label, dueWithinHours? }] or null), from
//              activated element/group -> pathway relations (loaded.pathways) whose trigger is an ACTIVE condition or complaint and whose `when` holds
//     context  from resolveContext: only ACTIVE conditions are passed to the matcher (it does not judge condition status), with the latest observations,
//              the evaluation date and the filled forms
//     loaded   loadSlices(...) result; forms: [{ id, version, status }] as for suggest()
//   A slice version "a.b.c" is given as the whole number a*10000 + b*100 + c, because vcf/suggestion/1 needs one (0.1.0 is 100).
// Self-test:  node src/slices/suggest.js --selftest
const R = require('../relationships/schema');
const { explain } = require('../runtime/explain');
const { normaliseForms, pickForm } = require('../runtime/suggest');
const { match } = require('../../vendor/vcc/matcher');
const { evaluateWhen } = require('../../vendor/vcc/when');

const T = require('../terminology'), SC = require('../forms/schema');
const displayOf = id => { const c = SC.parseConceptId(id) ? T.lookup(id) : null; return c ? c.display : String(id); };
// S20.04b3: the matcher's value shape ({ number, comparator?, unit }) from a context observation. Only a plain quantity gives a number; a coded, text or panel value gives null (unknown, never guessed).
const valueOf = o => (o && (o.valueType === 'quantity' || o.valueType === 'integer') && typeof o.value === 'number' && Number.isFinite(o.value)
  ? { number: o.value, unit: typeof o.unit === 'string' && o.unit ? o.unit : null, ...(o.comparator ? { comparator: o.comparator } : {}) } : null);
const versionNumber = v => { const m = /^(\d+)\.(\d{1,2})\.(\d{1,2})$/.exec(v); return m ? +m[1] * 10000 + +m[2] * 100 + +m[3] : null; };
const cmp = (...keys) => (a, b) => { for (const k of keys) if (a[k] !== b[k]) return String(a[k]) < String(b[k]) ? -1 : 1; return 0; };

function suggestFromSlices(context, loaded, { forms, demo = false } = {}) {
  const formList = normaliseForms(forms);
  const res = { status: 'ok', asOf: context && typeof context.asOf === 'string' ? context.asOf : null, demo, suggestions: [], pathways: [], suppressed: [], gaps: [], skipped: [] };
  const insufficient = reason => ({ status: 'insufficient-context', reason, asOf: res.asOf, demo, suggestions: res.suggestions, pathways: res.pathways, suppressed: res.suppressed, gaps: res.gaps, skipped: res.skipped });
  if (!context || context.status !== 'ok') return insufficient((context && context.reason) || 'the context is insufficient');

  const items = [...context.triggers.map(id => ({ type: 'Condition', concepts: [id] })),
    ...Object.entries(context.observations).map(([id, o]) => ({ type: 'Observation', concepts: [id], date: o.date, value: valueOf(o) }))];
  const m = match(loaded.merged, items, { demo, asOf: context.asOf, responses: context.responses });
  const rels = new Map(loaded.relationships.map(r => [r.id, r]));
  const triggered = r => r.triggers.filter(id => context.triggers.includes(id));
  const skip = (r, code, message) => res.skipped.push({ relationshipId: r.id, relationshipVersion: versionNumber(r.version), code, message });

  for (const id of m.results.filter(x => x.kind === 'suggested').flatMap(x => x.relations)) {
    const r = rels.get(id);
    if (!r || !triggered(r).length) continue;                         // VCF fires on an active condition only
    const form = pickForm(formList, { id: r.formId }, demo);
    if (form.problem) { skip(r, 'form-unavailable', form.problem); continue; }
    const matched = new Set(triggered(r)), missing = new Set();
    if (r.when) for (const t of evaluateWhen(r.when, { asOf: context.asOf, observations: context.observations, responses: context.responses }).trace) {
      if (t.concept) (context.observations[t.concept] ? matched : missing).add(t.concept);
    }
    const source = loaded.merged.relations.find(x => x.id === id);
    const reviewed = r.reviewState === 'reviewed';
    const sug = { format: R.FORMATS.suggestion, formId: r.formId, formVersion: form.version, relationshipId: r.id, relationshipVersion: versionNumber(r.version),
      matched: [...matched].sort(), missing: [...missing].filter(x => !matched.has(x)).sort(),
      evidence: typeof source.evidence === 'string' && source.evidence ? [{ type: 'other', ref: source.evidence.slice(0, 500) }] : [],
      reviewState: reviewed ? 'reviewed' : 'draft', demo: !reviewed };
    sug.text = explain({ matched: sug.matched, missing: sug.missing, formId: sug.formId, demo: sug.demo });
    if (!R.validateSuggestion(sug).ok) { skip(r, 'invalid-suggestion', 'the slice relation does not make a valid suggestion'); continue; }
    res.suggestions.push(sug);
  }
  // S5.13c2: pathway recommendations (a separate list, never a form). Only the relations the reader activated (loaded.pathways), only on an active condition or complaint.
  const prels = new Map((loaded.pathways || []).map(r => [r.id, r]));
  for (const id of m.results.filter(x => x.kind === 'suggested' && x.target.startsWith('pathway:')).flatMap(x => x.relations)) {
    const r = prels.get(id);
    if (!r || !triggered(r).length) continue;
    const matched = new Set(triggered(r)), missing = new Set();
    if (r.when) for (const t of evaluateWhen(r.when, { asOf: context.asOf, observations: context.observations, responses: context.responses }).trace) {
      if (t.concept) (context.observations[t.concept] ? matched : missing).add(t.concept);
    }
    const reviewed = r.reviewState === 'reviewed';
    const p = { pathwayId: r.pathwayId, pathwayVersion: r.pathwayVersion, pathwayName: r.pathwayName, relationshipId: r.id,
      matched: [...matched].sort(), missing: [...missing].filter(x => !matched.has(x)).sort(), reviewState: reviewed ? 'reviewed' : 'draft', demo: !reviewed,
      reason: typeof r.rationale === 'string' ? r.rationale.slice(0, 1000) : undefined, steps: Array.isArray(r.steps) ? r.steps : null };   // S12.09b: why (the relation's own words) and the pathway's steps; null: not known
    if (p.reason === undefined) delete p.reason;
    p.text = (p.demo ? R.DEMO_LABEL : '') + `Recorded: ${p.matched.map(displayOf).join(', ')}.` + (p.missing.length ? ` Not on file: ${p.missing.map(displayOf).join(', ')}.` : '') + ` Consider the pathway "${p.pathwayName}" (available).`;
    res.pathways.push(p);
  }
  res.pathways.sort(cmp('pathwayId', 'relationshipId'));
  for (const [list, add] of [[m.suppressed, (r, x) => res.suppressed.push({ relationshipId: r.id, relationshipVersion: versionNumber(r.version), formId: r.formId, code: 'when-false', message: 'trigger matched but the "when" condition is false', trace: x.trace })],
    [m.gaps, (r, x) => res.gaps.push({ source: `relationship:${r.id}@${versionNumber(r.version)}`, code: 'when-undecided', message: 'the "when" condition could not be decided: ' + x.trace.filter(t => t.result === null).map(t => t.detail).join('; ') })]]) {
    for (const x of list) { const r = rels.get(x.relation); if (r && triggered(r).length) add(r, x); }
  }
  for (const c of context.conditions) if (c && c.status !== 'ok') res.gaps.push({ source: `Condition/${c.id}`, code: 'unsupported-condition-code', message: typeof c.reason === 'string' ? c.reason : 'the condition has no SNOMED CT code' });

  res.suggestions.sort(cmp('formId', 'relationshipId'));
  res.suppressed.sort(cmp('formId', 'relationshipId'));
  res.gaps.sort(cmp('source', 'code'));
  res.skipped.sort(cmp('relationshipId', 'code'));
  if (!res.suggestions.length && res.gaps.length) return insufficient('nothing could be suggested and part of the record could not be interpreted: ' + res.gaps.map(g => `${g.source} (${g.code})`).join(', '));
  return res;
}

// the /relationships view of a slice relation, in the shape of a vcf/relationship/1 entry (read-only: no checksum, no author)
function relationshipView(r, merged) {
  const source = merged.relations.find(x => x.id === r.id);
  return { reviewState: r.reviewState, demo: r.demo, slice: r.slice, relationship: { id: r.id, version: versionNumber(r.version), status: r.reviewState, type: 'suggests-form',
    trigger: { anyOf: r.triggers, ...(r.when ? { when: r.when } : {}) }, form: { id: r.formId }, rationale: source.rationale, evidence: source.evidence ? [{ type: 'other', ref: String(source.evidence).slice(0, 500) }] : [] } };
}

module.exports = { suggestFromSlices, relationshipView };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { resolveContext } = require('../runtime/context');
  const { suggest } = require('../runtime/suggest');
  const { loadSlices, INSTALLED } = require('./source');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const forms = ['body-temperature', 'hba1c', 'blood-pressure'].map(n => read(`forms/drafts/${n}.json`));
  const own = ['fever-temperature', 'dm2-hba1c'].map(n => read(`fixtures/relationships/${n}.json`));
  const slice = read('fixtures/slices/fever-dm2.slice.json');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-slices-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.slice.json'), JSON.stringify(slice));
    fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ format: INSTALLED, slices: [slice.id], activated: ['fever-signals-body-temperature', 'type-2-diabetes-signals-hba1c'] }));
    const loaded = loadSlices({ dir, forms, demo: true });
    // the same answers as VCF's own two relationships, on the four S1.05 Bundles, one date a day for 200 days
    const view = r => ({ status: r.status, suggestions: r.suggestions.map(s => [s.formId, s.formVersion, s.matched, s.missing, s.demo, s.text]),
      suppressed: r.suppressed.map(s => [s.formId, s.trace]), gaps: r.gaps.length });
    const names = fs.readdirSync(path.join(root, 'fixtures', 'emr')).filter(n => /^pt-.*\.json$/.test(n));
    assert.strictEqual(names.length, 4);
    let compared = 0, suggested = 0;
    for (const n of names) for (let d = 0; d < 200; d++) {
      const asOf = new Date(Date.UTC(2026, 7, 1) + d * 86400000).toISOString().slice(0, 10);
      const context = resolveContext(read(`fixtures/emr/${n}`), { asOf });
      const a = suggestFromSlices(context, loaded, { forms, demo: true });
      assert.deepStrictEqual(view(a), view(suggest(context, own, { forms, demo: true })), `${n} ${asOf}`);
      for (const s of a.suggestions) assert.ok(s.demo && s.reviewState === 'draft' && s.relationshipVersion === 100);
      compared++; suggested += a.suggestions.length;
    }
    assert.ok(compared === 800 && suggested > 0);
    // a resolved condition does not fire; outside demo mode drafts say nothing
    const bundle = read('fixtures/emr/pt-dm2-a.json');
    const ctx = resolveContext(bundle, { asOf: '2026-12-07' });
    assert.strictEqual(suggestFromSlices(ctx, loaded, { forms, demo: true }).suggestions.length, 1);
    for (const e of bundle.entry) if (e.resource.resourceType === 'Condition') e.resource.clinicalStatus.coding[0].code = 'resolved';
    const gone = suggestFromSlices(resolveContext(bundle, { asOf: '2026-12-07' }), loaded, { forms, demo: true });
    assert.deepStrictEqual([gone.suggestions, gone.suppressed], [[], []]);
    assert.deepStrictEqual(suggestFromSlices(ctx, loadSlices({ dir, forms }), { forms }).suggestions, []);
    assert.deepStrictEqual(suggestFromSlices(ctx, loaded, { forms: [], demo: true }).skipped.map(s => s.code), ['form-unavailable']);
    assert.strictEqual(suggestFromSlices({ status: 'insufficient-context', reason: 'x' }, loaded, { forms }).status, 'insufficient-context');
    // S5.15: a fever COMPLAINT (no Condition) also gets the temperature form; a complaint recorded as absent or entered in error does not
    const fb = read('fixtures/bundles/fever-no-temperature.json');
    const own1 = suggestFromSlices(resolveContext(fb, { asOf: '2026-12-07' }), loaded, { forms, demo: true }).suggestions.map(x => x.formId);
    const cond = fb.entry.find(e => e.resource.resourceType === 'Condition').resource;
    const fromComplaint = extra => { const b = JSON.parse(JSON.stringify(fb)); b.entry = b.entry.filter(e => e.resource.resourceType !== 'Condition');
      b.entry.push({ resource: { resourceType: 'Observation', id: 'cmp-fever', status: 'final', category: [{ coding: [{ system: 'urn:vibe-rounds:local:observation-category', code: 'complaint' }] }],
        code: cond.code, subject: cond.subject, issued: '2026-12-05T08:00:00Z', valueBoolean: true, effectivePeriod: { start: '2026-12-04' }, ...extra } });
      return suggestFromSlices(resolveContext(b, { asOf: '2026-12-07' }), loaded, { forms, demo: true }); };
    assert.ok(own1.includes('body-temperature'), 'the condition gets the temperature form (control)');
    const viaComplaint = fromComplaint({});
    assert.deepStrictEqual(viaComplaint.suggestions.map(x => x.formId), own1, 'a fever complaint gets the same form');
    assert.ok(viaComplaint.suggestions.every(x => x.demo && x.reviewState === 'draft'));
    assert.deepStrictEqual(fromComplaint({ valueBoolean: false }).suggestions, []);
    assert.deepStrictEqual(fromComplaint({ status: 'entered-in-error' }).suggestions, []);
    assert.deepStrictEqual(suggestFromSlices(resolveContext(fb, { asOf: '2026-12-07' }), loadSlices({ dir, forms }), { forms }).suggestions, [], 'nothing before activation or outside demo');
    // S20.04b3: a `value` condition on the slice path (value and unit passed to the matcher); outcomes as VCF's own value leaf. pt-dm2-a: HbA1c 8.2 %
    {
      const A1C = 'http://loinc.org|4548-4', sl2 = require('../../vendor/vcc/slice');
      const vdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-val-'));
      try {
        const vctx = resolveContext(read('fixtures/emr/pt-dm2-a.json'), { asOf: '2026-12-07' });
        const run = lim => {
          const c = JSON.parse(JSON.stringify(slice)); c.relations.find(r => r.id === 'type-2-diabetes-signals-hba1c').when = { op: 'value', concept: A1C, ...lim }; c.checksum = sl2.sliceChecksum(c);
          fs.writeFileSync(path.join(vdir, 'a.slice.json'), JSON.stringify(c));
          fs.writeFileSync(path.join(vdir, 'installed.json'), JSON.stringify({ format: INSTALLED, slices: [c.id], activated: ['type-2-diabetes-signals-hba1c'] }));
          return suggestFromSlices(vctx, loadSlices({ dir: vdir, forms, demo: true }), { forms, demo: true });
        };
        assert.strictEqual(run({ cmp: 'gt', value: 8, unit: '%' }).suggestions.length, 1, 'above the limit: suggested');
        const below = run({ cmp: 'gt', value: 8.2, unit: '%' });
        assert.deepStrictEqual([below.suggestions.length, below.suppressed.map(x => x.code)], [0, ['when-false']], 'not above the limit: suppressed');
        const wrong = run({ cmp: 'gt', value: 8, unit: 'mmol/mol' });
        assert.deepStrictEqual([wrong.suggestions.length, wrong.suppressed.length, wrong.gaps.map(x => x.code)], [0, 0, ['when-undecided']], 'wrong unit: a gap, never a guess');
        assert.match(wrong.gaps[0].message, /no conversion/);
      } finally { fs.rmSync(vdir, { recursive: true, force: true }); }
    }
    // S5.13c2: pathway recommendations: only after activation, only on an active condition, never a form; fever gives none
    const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-pw-'));
    try {
      const sl = require('../../vendor/vcc/slice');
      const ps = { ...slice, id: 'p.slice', relations: [{ id: 'dm2-signals-dm-pathway', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'pathway', id: 'dm' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' }] };
      ps.nodes = [slice.nodes.find(n => n.id === 'dm.type-2-diabetes'), { kind: 'pathway', id: 'dm', version: '0.1.0', name: 'dm' }];
      ps.concepts = slice.concepts.filter(c => c.element === 'dm.type-2-diabetes'); ps.requirements = []; ps.checksum = sl.sliceChecksum(ps);
      fs.writeFileSync(path.join(pdir, 'p.slice.json'), JSON.stringify(ps));
      const put = act => fs.writeFileSync(path.join(pdir, 'installed.json'), JSON.stringify({ format: INSTALLED, slices: [ps.id], ...(act ? { activated: ['dm2-signals-dm-pathway'] } : {}) }));
      const dmCtx = resolveContext(read('fixtures/emr/pt-dm2-a.json'), { asOf: '2026-12-07' }), feverCtx = resolveContext(fb, { asOf: '2026-12-07' });
      put(false);
      assert.deepStrictEqual(suggestFromSlices(dmCtx, loadSlices({ dir: pdir, forms, demo: true }), { forms, demo: true }).pathways, [], 'not activated: nothing');
      put(true);
      const pl = loadSlices({ dir: pdir, forms, demo: true });
      const dmR = suggestFromSlices(dmCtx, pl, { forms, demo: true });
      assert.deepStrictEqual(dmR.pathways.map(x => [x.pathwayId, x.pathwayVersion, x.relationshipId, x.reviewState, x.demo, x.matched, x.missing]), [['dm', '0.1.0', 'dm2-signals-dm-pathway', 'draft', true, ['http://snomed.info/sct|44054006'], []]]);
      assert.ok(dmR.pathways[0].text.startsWith('DEMO') && dmR.pathways[0].text.includes('pathway "dm"') && dmR.suggestions.length === 0, 'text says pathway; no form listed');
      // S12.09b: reason is the relation's rationale; steps null without a steps file, the steps with one
      assert.deepStrictEqual([dmR.pathways[0].steps, typeof dmR.pathways[0].reason], [null, 'string'], 'no steps file: steps null');
      fs.writeFileSync(path.join(pdir, require('./pathway-steps').sidecarName('p.slice')), require('./pathway-steps').buildSidecar('p.slice', [{ id: 'dm', version: '0.1.0', steps: [{ id: 'documentation', label: 'Documentation' }] }]));
      assert.deepStrictEqual(suggestFromSlices(dmCtx, loadSlices({ dir: pdir, forms, demo: true }), { forms, demo: true }).pathways[0].steps, [{ id: 'documentation', label: 'Documentation' }], 'steps file: the steps are listed');
      assert.deepStrictEqual(suggestFromSlices(feverCtx, pl, { forms, demo: true }).pathways, [], 'fever gives no pathway');
      assert.deepStrictEqual(suggestFromSlices(dmCtx, loadSlices({ dir: pdir, forms }), { forms }).pathways, [], 'draft hidden outside demo');
      const b = read('fixtures/emr/pt-dm2-a.json');
      for (const e of b.entry) if (e.resource.resourceType === 'Condition') e.resource.clinicalStatus.coding[0].code = 'resolved';
      assert.deepStrictEqual(suggestFromSlices(resolveContext(b, { asOf: '2026-12-07' }), pl, { forms, demo: true }).pathways, [], 'resolved condition: none');
      assert.deepStrictEqual(suggestFromSlices(dmCtx, { ...pl, pathways: undefined }, { forms, demo: true }).pathways, [], 'older loaded result without pathways');
    } finally { fs.rmSync(pdir, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/suggest.js selftest: ok (800 results the same as src/runtime/suggest.js)');
}

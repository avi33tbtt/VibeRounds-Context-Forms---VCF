'use strict';
// S5.09d3a: the suggestion result of src/runtime/suggest.js, with the relationships taken from connectome slices and judged by the shared matcher.
// Pure (the slices are already read by ./source.js). Served by src/server/app.js (S5.09d3b).
//   suggestFromSlices(context, loaded, { forms, demo })  -> { status, reason?, asOf, demo, suggestions, suppressed, gaps, skipped }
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

const versionNumber = v => { const m = /^(\d+)\.(\d{1,2})\.(\d{1,2})$/.exec(v); return m ? +m[1] * 10000 + +m[2] * 100 + +m[3] : null; };
const cmp = (...keys) => (a, b) => { for (const k of keys) if (a[k] !== b[k]) return String(a[k]) < String(b[k]) ? -1 : 1; return 0; };

function suggestFromSlices(context, loaded, { forms, demo = false } = {}) {
  const formList = normaliseForms(forms);
  const res = { status: 'ok', asOf: context && typeof context.asOf === 'string' ? context.asOf : null, demo, suggestions: [], suppressed: [], gaps: [], skipped: [] };
  const insufficient = reason => ({ status: 'insufficient-context', reason, asOf: res.asOf, demo, suggestions: res.suggestions, suppressed: res.suppressed, gaps: res.gaps, skipped: res.skipped });
  if (!context || context.status !== 'ok') return insufficient((context && context.reason) || 'the context is insufficient');

  const items = [...context.triggers.map(id => ({ type: 'Condition', concepts: [id] })),
    ...Object.entries(context.observations).map(([id, o]) => ({ type: 'Observation', concepts: [id], date: o.date }))];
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
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/suggest.js selftest: ok (800 results the same as src/runtime/suggest.js)');
}

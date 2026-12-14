// VENDORED FILE. DO NOT EDIT BY HAND.
// Source repo: https://github.com/avi33tbtt/VibeRounds-Clinical-Connectome-VCC-FHIR
// Source path: src/connectome/matcher.js
// Source commit: 38cc396c7886f8838445adec65597bf02493b04c
// Source sha256: 02b05573dd2d0314024832dfcefa282dde4947c644fb0623347bd69ffecca768
// Its own --selftest needs VCC fixtures and is not run here. Prototype, synthetic data only. See vendor/PROVENANCE.json.
// ---- end of vendored header ----
'use strict';
// Shared matcher, S6.14 (program/CONNECTOME_SLICES.md in the EMR repo, docs/SLICES.md). Pure, no dependencies, no clock, no network. By code, no LLM.
//   (items of type Observation also carry `value`: { number, comparator, unit } or null; the latest one per code is what a `value` condition reads)
//   match(merged, items, { demo, asOf, responses })  -> { format, demo, status, results, suppressed, gaps, matchedElements }
//     merged  the result of mergeSlices (nodes, relations, concepts, requirements)
//     items   patient items as from src/fhir/extract.js extractBundle().items: { type, concepts: ["system|code"], date }. Nothing else is read; nothing is kept.
//     asOf    the evaluation date for `when` (the clock is never read); responses: forms already filled, [{ formId, completed, authored }], none when left out
//     demo    false (default): draft relations are ignored, as if they were not there. true: they are used and every result that rests on one says draft: true.
// Result kinds:
//   suggested         an element or pathway the patient's elements point at (signals), whose data is there (a pathway) or which the patient lacks (an element)
//   not-enough-data   something is triggered or held, but data it requires is missing: `missing` says which element and why
//   no-match          overall status when nothing above applies
//   matchSpecs(merged, items, { demo }) -> { format, demo, status, specs, matchedElements }   (S3.08a) which analytics-specs (a profile or template) suit the data:
//     an analytics-spec `requires` elements; it suits when the patient holds all of them (fit complete), partly when some (fit partial, with matched and missing),
//     and is left out when none. status: suits | partly | no-matching-profile. Same draft rule as match().
// Rules: a patient element is one whose code is in `concepts`. `signals` from an element (or a group the element is memberOf) fires when the patient has it.
// signals -> element: suggested when the patient lacks that element. signals -> pathway: the pathway's `requires` are checked;
// all met -> suggested, else not-enough-data. `requires` from an element the patient has: checked too (one reading is enough).
// A package's requires (from a pathway, rule or analytics-spec) use the slice's `requirements` for that element: minReadings, and maxIntervalHours between
// the newest minReadings readings.
// `when` on a signals relation (S5.09c3, judged by ./when.js; only items of type Observation count for recency and value): it REPLACES "the patient lacks the element",
// so an old reading can be asked for again. true: as above (a pathway's requires still apply). false: listed in `suppressed`. unknown: listed in `gaps`, never guessed.
// Self-test:  node src/connectome/matcher.js --selftest

const { evaluateWhen } = require('./when');

const FORMAT = 'vcc-fhir/match/1';
const PACKAGE_KINDS = ['pathway', 'rule', 'analytics-spec'];

// value and unit of an item for the `value` leaf of `when` (S20.04b2). Only a plain number counts; a coded or missing value gives no number (unknown, never guessed).
// A panel's parts are items of their own with componentOf set; the panel's own item has no value, so a limit on the panel code is unknown.
function numberOf(v) {
  if (!v || typeof v.number !== 'number' || !Number.isFinite(v.number)) return { value: null, unit: null };
  return { value: v.number, unit: typeof v.unit === 'string' && v.unit ? v.unit : null, ...(v.comparator ? { comparator: v.comparator } : {}) };
}

function match(merged, items, opts = {}) {
  const demo = opts.demo === true;
  const relations = (merged.relations || []).filter(r => demo || r.reviewStatus !== 'draft');
  const key = e => `${e.kind}:${e.id}`;

  const codeToElement = new Map();
  for (const c of merged.concepts || []) for (const x of c.codes) codeToElement.set(`${x.system}|${x.code}`, c.element);
  const readings = new Map();   // element -> [date or null]
  for (const it of items || []) for (const code of it.concepts || []) {
    const el = codeToElement.get(code);
    if (!el) continue;
    if (!readings.has(el)) readings.set(el, []);
    readings.get(el).push(it.date || null);
  }
  const have = new Set(readings.keys());

  // the latest observation per code, for `when`: a dated one beats an undated one
  const observations = {};
  const time = d => { const t = Date.parse(d); return Number.isNaN(t) ? -Infinity : t; };
  for (const it of items || []) if (it.type === 'Observation') for (const code of it.concepts || []) {
    if (!observations[code] || time(it.date) > time(observations[code].date)) observations[code] = { date: it.date || null, ...numberOf(it.value) };
  }
  const context = { asOf: opts.asOf, observations, responses: opts.responses === undefined ? [] : opts.responses };
  const suppressed = [], gaps = [];
  const requirement = new Map((merged.requirements || []).map(q => [q.element, q]));

  // groups the patient is in, through memberOf
  const inGroup = new Set(relations.filter(r => r.relationType === 'memberOf' && r.from.kind === 'element' && have.has(r.from.id)).map(r => `group:${r.to.id}`));
  const holds = e => (e.kind === 'element' && have.has(e.id)) || (e.kind === 'group' && inGroup.has(key(e)));

  // does the patient's data meet a requirement for an element? null when met, else { element, reason, have?, need? }
  const lack = (el, pkg) => {
    const dates = readings.get(el) || [];
    const q = pkg ? requirement.get(el) : null;
    const need = q ? q.minReadings : 1;
    if (!dates.length) return { element: el, reason: 'absent' };
    if (dates.length < need) return { element: el, reason: 'too-few-readings', have: dates.length, need };
    if (q && q.maxIntervalHours) {
      const t = dates.map(d => Date.parse(d)).sort((a, b) => b - a).slice(0, need);
      if (t.some(Number.isNaN)) return { element: el, reason: 'no-date' };
      for (let i = 1; i < t.length; i++) if ((t[i - 1] - t[i]) / 3600000 > q.maxIntervalHours) return { element: el, reason: 'interval-too-long', maxIntervalHours: q.maxIntervalHours };
    }
    return null;
  };

  const out = new Map();
  const put = (kind, target, rel, missing) => {
    const k = `${kind}|${target}`;
    if (!out.has(k)) out.set(k, { kind, target, because: [], relations: [], missing: [], draft: false });
    const r = out.get(k);
    if (!r.relations.includes(rel.id)) { r.relations.push(rel.id); r.because.push(key(rel.from)); }
    if (rel.reviewStatus === 'draft') r.draft = true;
    for (const m of missing || []) if (!r.missing.some(x => x.element === m.element && x.reason === m.reason)) r.missing.push(m);
  };

  for (const r of relations) {
    if (r.relationType === 'signals' && holds(r.from)) {
      if (r.when !== undefined) {
        const w = evaluateWhen(r.when, context);
        if (w.value !== true) {
          (w.value === false ? suppressed : gaps).push({ target: key(r.to), relation: r.id, because: key(r.from), draft: r.reviewStatus === 'draft', trace: w.trace });
          continue;
        }
      }
      if (r.to.kind === 'element') { if (r.when !== undefined || !have.has(r.to.id)) put('suggested', key(r.to), r); }
      else if (r.to.kind === 'pathway') {
        const needs = relations.filter(x => x.relationType === 'requires' && key(x.from) === key(r.to)).map(x => lack(x.to.id, true)).filter(Boolean);
        put(needs.length ? 'not-enough-data' : 'suggested', key(r.to), r, needs);
      }
    } else if (r.relationType === 'requires' && r.from.kind === 'element' && have.has(r.from.id)) {
      const miss = lack(r.to.id, false);
      if (miss) put('not-enough-data', key(r.from), r, [miss]);
    }
  }

  const results = [...out.values()].map(x => ({ ...x, because: [...new Set(x.because)].sort(), relations: x.relations.sort(), missing: x.missing.sort((a, b) => a.element < b.element ? -1 : 1) }))
    .sort((a, b) => a.kind === b.kind ? (a.target < b.target ? -1 : 1) : (a.kind < b.kind ? -1 : 1));
  const byRelation = (a, b) => (a.relation < b.relation ? -1 : 1);
  // an undecided condition is never reported as "nothing to say"
  const status = results.some(x => x.kind === 'suggested') ? 'suggested' : results.length || gaps.length ? 'not-enough-data' : 'no-match';
  return { format: FORMAT, demo, status, results, suppressed: suppressed.sort(byRelation), gaps: gaps.sort(byRelation), matchedElements: [...have].sort() };
}

function matchSpecs(merged, items, opts = {}) {
  const demo = opts.demo === true;
  const codeToElement = new Map();
  for (const c of merged.concepts || []) for (const x of c.codes) codeToElement.set(`${x.system}|${x.code}`, c.element);
  const have = new Set();
  for (const it of items || []) for (const code of it.concepts || []) if (codeToElement.has(code)) have.add(codeToElement.get(code));
  const bySpec = new Map();
  for (const r of merged.relations || []) {
    if (r.relationType !== 'requires' || r.from.kind !== 'analytics-spec' || r.to.kind !== 'element') continue;
    if (!demo && r.reviewStatus === 'draft') continue;
    if (!bySpec.has(r.from.id)) bySpec.set(r.from.id, { elements: new Set(), relations: [], draft: false });
    const b = bySpec.get(r.from.id);
    b.elements.add(r.to.id); b.relations.push(r.id);
    if (r.reviewStatus === 'draft') b.draft = true;
  }
  const specs = [];
  for (const [spec, b] of bySpec) {
    const all = [...b.elements].sort();
    const matched = all.filter(e => have.has(e)), missing = all.filter(e => !have.has(e));
    if (!matched.length) continue;
    specs.push({ spec, fit: missing.length ? 'partial' : 'complete', matched, missing, relations: b.relations.sort(), draft: b.draft });
  }
  specs.sort((a, b) => a.fit === b.fit ? (a.spec < b.spec ? -1 : 1) : (a.fit === 'complete' ? -1 : 1));
  const status = specs.some(x => x.fit === 'complete') ? 'suits' : specs.length ? 'partly' : 'no-matching-profile';
  return { format: FORMAT, demo, status, specs, matchedElements: [...have].sort() };
}

module.exports = { FORMAT, match, matchSpecs };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const { mergeSlices, validateSlice, sliceChecksum } = require('./slice');
  const { extractBundle } = require('../fhir/extract');
  const root = path.join(__dirname, '..', '..');
  const slices = [path.join('docs', 'examples', 'slice-fever.json'), path.join('fixtures', 'slices', 'fever-profile.slice.json'), path.join('fixtures', 'slices', 'dm2-htn.slice.json')]
    .map(f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')));
  for (const s of slices) assert.deepStrictEqual(validateSlice(s).errors, [], s.id);
  const merged = mergeSlices(slices);
  assert.deepStrictEqual(merged.conflicts, []);
  const run = (name, demo) => match(merged, extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', `${name}.json`), 'utf8'))).items, { demo });
  const sum = r => r.results.map(x => `${x.kind}:${x.target}`);

  // outside demo mode every draft relation is hidden: nothing is said, for any patient
  for (const n of ['pt-dm2-a', 'pt-dm2-missing-a1c', 'pt-dm2htn-c', 'pt-fever-d', 'pt-htn-b', 'pt-empty']) {
    const r = run(n, false);
    assert.deepStrictEqual([r.status, r.results], ['no-match', []], n);
  }
  // demo mode: draft relations used, and every result rests on one so says draft
  const miss = run('pt-dm2-missing-a1c', true);
  assert.strictEqual(miss.status, 'suggested');
  assert.deepStrictEqual(sum(miss), ['not-enough-data:element:dm.type-2-diabetes', 'suggested:element:core.blood-pressure', 'suggested:element:core.body-mass-index', 'suggested:element:dm.hba1c']);
  assert.deepStrictEqual(miss.results[0].missing, [{ element: 'dm.hba1c', reason: 'absent' }]);
  assert.ok(miss.results.every(x => x.draft === true));
  assert.deepStrictEqual(sum(run('pt-dm2-a', true)), ['suggested:element:core.blood-pressure', 'suggested:element:core.body-mass-index']);
  assert.deepStrictEqual(sum(run('pt-dm2-stale-a1c', true)), sum(run('pt-dm2-a', true)));   // recency is not judged here
  assert.deepStrictEqual(sum(run('pt-htn-b', true)), ['suggested:element:core.body-mass-index', 'suggested:element:dm.hba1c']);
  const both = run('pt-dm2htn-c', true);
  assert.deepStrictEqual(sum(both), ['suggested:element:core.body-mass-index']);
  assert.deepStrictEqual(both.results[0].because, ['element:dm.type-2-diabetes', 'element:htn.hypertension']);
  assert.deepStrictEqual(run('pt-empty', true).status, 'no-match');
  // fever: one temperature reading, the chart needs two six hours apart -> not enough data, and it says what is missing
  const fever = run('pt-fever-d', true);
  assert.deepStrictEqual(sum(fever), ['not-enough-data:pathway:fever.six-hourly-chart']);
  assert.deepStrictEqual(fever.results[0].missing, [{ element: 'core.body-temperature', reason: 'too-few-readings', have: 1, need: 2 }]);
  // two readings 5 h apart -> suggested; 8 h apart -> interval too long; undated -> no-date
  const temp = d => d.map(date => ({ concepts: ['http://loinc.org|8310-5'], date }));
  const fv = { concepts: ['http://snomed.info/sct|386661006'], date: '2026-12-06' };
  const at = ds => match(merged, [fv, ...temp(ds)], { demo: true });
  assert.strictEqual(at(['2026-12-07T08:00:00Z', '2026-12-07T13:00:00Z']).results[0].kind, 'suggested');
  assert.deepStrictEqual(at(['2026-12-07T05:00:00Z', '2026-12-07T13:00:00Z']).results[0].missing[0].reason, 'interval-too-long');
  assert.deepStrictEqual(at([null, '2026-12-07T13:00:00Z']).results[0].missing[0].reason, 'no-date');
  // a reviewed relation is used outside demo mode, and carries no draft label
  const rev = JSON.parse(JSON.stringify(slices[2]));
  Object.assign(rev.relations[0], { reviewStatus: 'reviewed', reviewer: 'Test reviewer', evidence: 'Test evidence' });
  rev.checksum = sliceChecksum(rev);
  assert.deepStrictEqual(validateSlice(rev).errors, []);
  const m2 = mergeSlices([slices[0], slices[1], rev]);
  const r2 = match(m2, extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'pt-dm2-missing-a1c.json'), 'utf8'))).items, { demo: false });
  assert.deepStrictEqual(sum(r2), ['suggested:element:dm.hba1c']);
  assert.strictEqual(r2.results[0].draft, false);
  // the same input gives the same answer, and the input is not changed
  const before = JSON.stringify(merged);
  assert.strictEqual(JSON.stringify(run('pt-dm2htn-c', true)), JSON.stringify(run('pt-dm2htn-c', true)));
  assert.strictEqual(JSON.stringify(merged), before);
  // no patient data in the result: only element ids, relation ids, counts
  assert.ok(!/2026|Patient|obs-/.test(JSON.stringify(run('pt-dm2htn-c', true))));
  // `when` (S5.09c3): the two conditions VCF holds, on the four S1.05 Bundles and two variants; expected outcomes are VCF suggest's
  {
    const ws = JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'when', 'fever-dm2.slice.json'), 'utf8'));
    assert.deepStrictEqual(validateSlice(ws).errors, []);
    const wm = mergeSlices([ws]);
    const items = n => extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', `${n}.json`), 'utf8'))).items;
    const go = (n, extra) => match(wm, items(n), { demo: true, asOf: '2026-12-07', ...extra });
    const out = r => [r.status, r.results.map(x => x.target), r.suppressed.map(x => x.target), r.gaps.map(x => x.target)];
    const A1C = 'element:dm.hba1c', TEMP = 'element:core.body-temperature';
    assert.deepStrictEqual(out(go('pt-dm2-a')), ['suggested', [A1C], [], []]);         // HbA1c 109 days old
    assert.deepStrictEqual(out(go('pt-dm2-a', { asOf: '2026-11-18' })), ['no-match', [], [A1C], []]);   // exactly 90 days: still recent
    assert.deepStrictEqual(out(go('pt-dm2-a', { asOf: '2026-11-19' })), ['suggested', [A1C], [], []]);  // 91 days: asked again although on record
    assert.deepStrictEqual(out(go('pt-dm2htn-c')), ['no-match', [], [A1C], []]);
    assert.deepStrictEqual(out(go('pt-fever-d')), ['no-match', [], [TEMP], []]);
    assert.deepStrictEqual(out(go('pt-htn-b')), ['no-match', [], [], []]);
    assert.deepStrictEqual(out(go('pt-dm2-missing-a1c')), ['suggested', [A1C], [], []]);
    assert.deepStrictEqual(out(go('pt-dm2-missing-a1c', { responses: [{ formId: 'hba1c', completed: true, authored: '2026-12-01' }] })), ['no-match', [], [A1C], []]);
    assert.deepStrictEqual(out(go('pt-dm2-a', { asOf: undefined })), ['not-enough-data', [], [], [A1C]]);
    assert.deepStrictEqual(out(go('pt-dm2-a', { demo: false })), ['no-match', [], [], []]);
    assert.ok(go('pt-dm2-missing-a1c').results[0].draft);
  }
  // `value` (S20.04b2): the latest result against a limit in a stated unit, on the real fixture Bundles; outcomes as VCF's value leaf
  {
    const ws = JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'when', 'fever-dm2.slice.json'), 'utf8'));
    const vm = when => { const c = JSON.parse(JSON.stringify(ws)); c.relations.find(r => r.id === 'type-2-diabetes-signals-hba1c').when = when; c.checksum = sliceChecksum(c); assert.deepStrictEqual(validateSlice(c).errors, [], JSON.stringify(when)); return mergeSlices([c]); };
    const items = n => extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', `${n}.json`), 'utf8'))).items;
    const A1C = 'http://loinc.org|4548-4', A1CEL = 'element:dm.hba1c';
    const lim = (cmp, value, unit = '%', concept = A1C) => ({ op: 'value', concept, cmp, value, unit });
    const out = (when, n, extra) => { const r = match(vm(when), items(n), { demo: true, asOf: '2026-12-07', ...extra }); return [r.status, r.results.map(x => x.target), r.suppressed.map(x => x.target), r.gaps.map(x => x.target)]; };
    // pt-dm2-a: HbA1c 8.2 % on 2026-08-20 is the latest (an older 8.9 is ignored)
    assert.deepStrictEqual(out(lim('gt', 8), 'pt-dm2-a'), ['suggested', [A1CEL], [], []]);
    assert.deepStrictEqual(out(lim('gt', 8.2), 'pt-dm2-a'), ['no-match', [], [A1CEL], []]);
    assert.deepStrictEqual(out(lim('gte', 8.2), 'pt-dm2-a'), ['suggested', [A1CEL], [], []]);
    assert.deepStrictEqual(out(lim('lt', 8), 'pt-dm2-a'), ['no-match', [], [A1CEL], []]);
    // another unit is never compared: a gap, not a guess
    const g = match(vm(lim('gt', 8, 'mmol/mol')), items('pt-dm2-a'), { demo: true, asOf: '2026-12-07' });
    assert.deepStrictEqual([g.status, g.results, g.suppressed.length, g.gaps.map(x => x.target)], ['not-enough-data', [], 0, [A1CEL]]);
    assert.match(g.gaps[0].trace[0].detail, /in "%", not "mmol\/mol" \(no conversion\)/);
    // no HbA1c on file is false (suppressed); the value test does not need asOf
    assert.deepStrictEqual(out(lim('gt', 8), 'pt-dm2-missing-a1c'), ['no-match', [], [A1CEL], []]);
    assert.deepStrictEqual(out(lim('gt', 8), 'pt-dm2-a', { asOf: undefined }), ['suggested', [A1CEL], [], []]);
    // a blood pressure panel's own item has no number: unknown
    assert.deepStrictEqual(out(lim('gt', 140, 'mm[Hg]', 'http://loinc.org|85354-9'), 'pt-dm2htn-c'), ['not-enough-data', [], [], [A1CEL]]);
    // the latest value of one code only: pt-dm2htn-c has 7.4 %
    assert.deepStrictEqual(out(lim('lte', 7.4), 'pt-dm2htn-c'), ['suggested', [A1CEL], [], []]);
    // an inexact result (a comparator) is unknown, and a draft relation is still hidden outside demo mode
    const cmpItems = [{ type: 'Observation', concepts: ['http://snomed.info/sct|44054006'], date: '2026-01-01' }, { type: 'Observation', concepts: [A1C], date: '2026-12-01', value: { number: 9.5, comparator: '>', unit: '%' } }];
    assert.deepStrictEqual(match(vm(lim('gt', 9)), cmpItems, { demo: true, asOf: '2026-12-07' }).gaps.map(x => x.target), [A1CEL]);
    assert.strictEqual(match(vm(lim('gt', 8)), items('pt-dm2-a'), { demo: false, asOf: '2026-12-07' }).status, 'no-match');
  }
  // matchSpecs: which analytics profiles suit the data (S3.08a)
  {
    const { matchSpecs } = module.exports;
    const specSlices = ['dm2', 'htn', 'dm2-htn'].map(k => JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'slices', `case-profile-${k}.slice.json`), 'utf8')));
    for (const s of specSlices) assert.deepStrictEqual(validateSlice(s).errors, [], s.id);
    const sm = mergeSlices([...specSlices, slices[2]]);
    assert.deepStrictEqual(sm.conflicts, []);
    const sp = (name, demo) => matchSpecs(sm, extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', `${name}.json`), 'utf8'))).items, { demo });
    const line = r => r.specs.map(x => `${x.spec}:${x.fit}`);
    assert.deepStrictEqual(line(sp('pt-dm2-a', true)), ['case.profile.dm2:complete', 'case.profile.dm2-htn:partial']);
    assert.deepStrictEqual(sp('pt-dm2-a', true).specs[1].missing, ['core.blood-pressure', 'htn.hypertension']);
    assert.deepStrictEqual(line(sp('pt-dm2htn-c', true)), ['case.profile.dm2:complete', 'case.profile.dm2-htn:complete', 'case.profile.htn:complete']);
    assert.deepStrictEqual(line(sp('pt-htn-b', true)), ['case.profile.htn:complete', 'case.profile.dm2-htn:partial']);
    const m = sp('pt-dm2-missing-a1c', true);
    assert.deepStrictEqual([m.status, line(m)], ['partly', ['case.profile.dm2:partial', 'case.profile.dm2-htn:partial']]);
    assert.deepStrictEqual(m.specs[0].missing, ['dm.hba1c']);
    assert.ok(m.specs.every(x => x.draft === true));
    // fever and empty: no matching profile; outside demo mode drafts are hidden
    for (const n of ['pt-fever-d', 'pt-empty']) assert.deepStrictEqual([sp(n, true).status, sp(n, true).specs], ['no-matching-profile', []], n);
    for (const n of ['pt-dm2-a', 'pt-dm2htn-c', 'pt-htn-b']) assert.deepStrictEqual([sp(n, false).status, sp(n, false).specs], ['no-matching-profile', []], n);
    assert.strictEqual(JSON.stringify(sp('pt-dm2htn-c', true)), JSON.stringify(sp('pt-dm2htn-c', true)));
    assert.ok(!/2026|Patient|obs-/.test(JSON.stringify(sp('pt-dm2htn-c', true))));
  }
  // Cohort disease modules: the same matcher over cohort.module.* slices (S3.09a)
  {
    const { matchSpecs } = module.exports;
    const mods = ['dm2', 'htn', 'dm2-htn'].map(k => JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'slices', `cohort-module-${k}.slice.json`), 'utf8')));
    for (const s of mods) assert.deepStrictEqual(validateSlice(s).errors, [], s.id);
    const both = mergeSlices([...mods, ...['dm2', 'htn', 'dm2-htn'].map(k => JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'slices', `case-profile-${k}.slice.json`), 'utf8'))), slices[2]]);
    assert.deepStrictEqual(both.conflicts, [], 'module and profile slices share elements without conflict');
    const cm = mergeSlices([...mods, slices[2]]);
    assert.deepStrictEqual(cm.conflicts, []);
    const sp = (name, demo) => matchSpecs(cm, extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', `${name}.json`), 'utf8'))).items, { demo });
    const line = r => r.specs.map(x => `${x.spec}:${x.fit}`);
    assert.deepStrictEqual(line(sp('pt-dm2-a', true)), ['cohort.module.dm2:complete', 'cohort.module.dm2-htn:partial']);
    assert.deepStrictEqual(line(sp('pt-dm2htn-c', true)), ['cohort.module.dm2:complete', 'cohort.module.dm2-htn:complete', 'cohort.module.htn:complete']);
    assert.deepStrictEqual(line(sp('pt-htn-b', true)), ['cohort.module.htn:complete', 'cohort.module.dm2-htn:partial']);
    for (const n of ['pt-fever-d', 'pt-empty']) assert.deepStrictEqual([sp(n, true).status, sp(n, true).specs], ['no-matching-profile', []], n);
    for (const n of ['pt-dm2-a', 'pt-dm2htn-c', 'pt-htn-b']) assert.strictEqual(sp(n, false).status, 'no-matching-profile', n);
  }
  // S5.12c2a: an element's signal to an analytics-spec is knowledge for the Case app, never a suggestion here; the patient's result is unchanged
  { const sig = { id: 'dm2-signals-hba1c-recency', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'analytics-spec', id: 'dm.hba1c-recency' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' };
    const withSpec = { ...merged, nodes: [...merged.nodes, { kind: 'analytics-spec', id: 'dm.hba1c-recency', version: '0.1.0', name: 'HbA1c recency' }], relations: [...merged.relations, sig] };
    const items = extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'pt-dm2-a.json'), 'utf8'))).items;
    assert.deepStrictEqual(match(withSpec, items, { demo: true }), run('pt-dm2-a', true)); }
  // S5.12d2: likewise an element's signal to a Cohort disease module (kind module) gives no suggestion here
  { const sig = { id: 'dm2-signals-dm2-module', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'module', id: 'dm2' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' };
    const withMod = { ...merged, nodes: [...merged.nodes, { kind: 'module', id: 'dm2', version: '0.1.0', name: 'Type 2 diabetes' }], relations: [...merged.relations, sig] };
    const items = extractBundle(JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'pt-dm2-a.json'), 'utf8'))).items;
    assert.deepStrictEqual(match(withMod, items, { demo: true }), run('pt-dm2-a', true)); }
  console.log('matcher selftest passed');
}

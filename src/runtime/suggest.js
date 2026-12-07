'use strict';
// VCF suggestion runtime (T-062): resolved context + relationships -> vcf/suggestion/1 objects.
// Pure: no clock, no randomness, no I/O, inputs never mutated. Deterministic and explainable (F-004, F-028, F-029).
//   suggest(context, relationships, { forms, demo? })                         -> result
//   suggestForBundle(bundle, relationships, { forms, demo?, asOf?, patientId? }) -> result     (resolveContext + suggest)
//   evaluateWhen(when, context)                                               -> { value: true|false|null, trace, matched, missing }
//
// result = {
//   status: 'ok' | 'insufficient-context', reason?,
//   asOf, demo,                               // the evaluation date taken from the context; the mode that was asked for
//   suggestions: [vcf/suggestion/1],          // sorted by formId, then relationshipId
//   suppressed: [{ relationshipId, relationshipVersion, formId, code: 'when-false', message, trace }],   // trigger matched, `when` is false
//   gaps: [{ source, code, message }],        // things that could not be decided: 'Condition/<id>' (no SNOMED CT code), 'relationship:<id>@<v>' (`when` undecided)
//   skipped: [{ relationshipId, relationshipVersion, code, message }]   // relationships that were not evaluated, and why
// }
// Rules:
//  - Only `reviewed` relationships fire. `draft` and `proposed` fire only with demo: true, and then every such suggestion is labelled (demo: true, DEMO text).
//    `retired` never fires. Every relationship is re-validated (contract + checksum) before use; an invalid one never fires.
//  - Only the highest version of a relationship id counts (older versions are `superseded`, even if the newest is retired or invalid). The same id@version listed twice is refused.
//  - Only `suggests-form` relationships are evaluated; `next-form` is stored only in v1.
//  - A relationship fires only if one of its trigger codes is among the context's active-condition triggers AND its `when` (if any) is true.
//    Three-valued logic: a leaf is true, false or UNKNOWN (null). all/any/not follow Kleene logic. Only `true` fires; `false` suppresses; unknown is a gap, never a guess.
//  - The form must be in the `forms` list the caller passes. A form entry with status `retired` is never available; `draft` only with demo: true.
//  - "Insufficient context": the context itself is unusable, or nothing could be suggested and something in the record could not be interpreted (a condition with no SNOMED CT code,
//    a `when` that could not be decided). Never "nothing to suggest" in that case.
//  - There is no implicit suppression: a form already completed is suppressed only by a `not(form-completed ...)` in the relationship's own `when`.
// Leaf semantics are in docs/CONTRACTS.md (the `when` grammar section) and DECISIONS.md F-029.
// Wording of `text` is a minimal placeholder: T-063 owns the explanation text and its tests.
// Self-test:  node src/runtime/suggest.js --selftest
const S = require('../forms/schema');
const R = require('../relationships/schema');
const W = require('../relationships/when');
const T = require('../terminology');
const { resolveContext, toMs } = require('./context');

const DAY = 86400000;
const CMP = { lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b, eq: (a, b) => a === b, ne: (a, b) => a !== b };
const FORM_STATUSES = ['draft', 'reviewed', 'released', 'retired'];
const MAX_LISTED = 5;

const isObj = S.kit.isObj;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clone = x => JSON.parse(JSON.stringify(x));
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---- the context, as the evaluator sees it ---------------------------------------------------------------------------
function contextProblem(c) {
  if (!isObj(c)) return 'not a resolved context (use resolveContext)';
  if (c.status === 'insufficient-context') return typeof c.reason === 'string' && c.reason ? c.reason : 'the context is insufficient';
  if (c.status !== 'ok' || !Array.isArray(c.triggers) || !Array.isArray(c.conditions) || !Array.isArray(c.responses) || !isObj(c.observations)) return 'not a resolved context (use resolveContext)';
  return null;
}
function makeEnv(ctx) {
  const ms = typeof ctx.asOf === 'string' ? toMs(ctx.asOf) : null;
  return { ctx, asOfDay: ms === null ? null : Math.floor(ms / DAY) };
}
// whole UTC days between the date `s` and the evaluation date (>= 0 normally); null if either is unusable. Calendar-day arithmetic (F-029).
const daysAgo = (env, s) => { if (env.asOfDay === null) return null; const ms = toMs(s); return ms === null ? null : env.asOfDay - Math.floor(ms / DAY); };
const obsOf = (ctx, id) => (hasOwn(ctx.observations, id) && isObj(ctx.observations[id]) ? ctx.observations[id] : null);

// Is the concept in the record? found: true | false | null (null = cannot be told from what was read)
function recordOf(ctx, id) {
  if (ctx.triggers.includes(id) || obsOf(ctx, id)) return { found: true };
  const p = S.parseConceptId(id);
  if (p && p.system === S.SYSTEMS.rxnorm) return { found: null, why: 'medications are not read, so a drug cannot be told present or absent' };
  if (p && p.system === S.SYSTEMS.snomed && ctx.conditions.some(c => isObj(c) && c.status !== 'ok')) return { found: null, why: 'a condition in the record has no SNOMED CT code, so it cannot be ruled out' };
  return { found: false };
}

// ---- evaluation of a `when` condition ---------------------------------------------------------------------------------
function evalLeaf(x, env) {
  const ctx = env.ctx;
  const node = { kind: 'leaf', op: x.op, v: null, detail: '' };
  switch (x.op) {
    case 'present': case 'absent': {
      const r = recordOf(ctx, x.concept);
      node.concept = x.concept; node.record = r.found;
      node.v = r.found === null ? null : x.op === 'present' ? r.found : !r.found;
      node.detail = r.found === null ? r.why : r.found ? 'in the record' : 'not in the record';
      break;
    }
    case 'value': {
      const o = obsOf(ctx, x.concept);
      node.concept = x.concept; node.record = !!o;
      if (!o) { node.v = false; node.detail = 'no value on file'; }
      else if (o.valueType !== 'quantity' || typeof o.value !== 'number') { node.v = null; node.detail = 'latest value is not a number'; }
      else if (o.unit !== x.unit) { node.v = null; node.detail = `latest value is in ${o.unit === null ? 'no unit' : `"${o.unit}"`}, not "${x.unit}" (no conversion)`; }
      else { node.v = CMP[x.cmp](o.value, x.value); node.detail = `latest ${o.value} ${o.unit}`; }
      break;
    }
    case 'age': {
      const a = isObj(ctx.patient) && Number.isInteger(ctx.patient.ageYears) ? ctx.patient.ageYears : null;
      if (a === null) node.detail = 'age is not known (needs a birth date and an evaluation date)';
      else { node.v = (x.minYears === undefined || a >= x.minYears) && (x.maxYears === undefined || a <= x.maxYears); node.detail = `age ${a}`; }
      break;
    }
    case 'recency': {
      const o = obsOf(ctx, x.concept);
      node.concept = x.concept; node.record = !!o;
      if (!o) { node.v = false; node.detail = 'no record on file'; break; }
      if (env.asOfDay === null) { node.detail = 'no evaluation date was given'; break; }
      const d = daysAgo(env, o.date);
      if (d === null) node.detail = 'latest record has no valid date';
      else if (d < 0) node.detail = 'latest record is dated after the evaluation date';
      else { node.v = x.state === 'within' ? d <= x.days : d > x.days; node.detail = `latest record ${d} day(s) before the evaluation date`; }
      break;
    }
    case 'form-completed': {
      node.formId = x.formId;
      const rs = ctx.responses.filter(r => isObj(r) && r.formId === x.formId && r.completed === true);
      let best = null, why = null;
      for (const r of rs) {
        const d = daysAgo(env, r.authored);
        if (d === null) { why = env.asOfDay === null ? 'no evaluation date was given' : 'a completed response has no usable date'; continue; }
        if (d < 0) { why = 'a completed response is dated after the evaluation date'; continue; }
        if (d <= x.withinDays && (best === null || d < best)) best = d;
      }
      if (best !== null) { node.v = true; node.detail = `completed ${best} day(s) before the evaluation date`; }
      else if (why) node.detail = why;
      else { node.v = false; node.detail = rs.length ? 'completed responses are all older than the window' : 'no completed response for this form'; }
      break;
    }
  }
  return node;
}
function evalNode(x, env) {
  if ('op' in x) return evalLeaf(x, env);
  if ('not' in x) { const c = evalNode(x.not, env); return { kind: 'not', v: c.v === null ? null : !c.v, children: [c] }; }
  const kind = 'all' in x ? 'all' : 'any';
  const kids = x[kind].map(k => evalNode(k, env));            // no short-circuit: the trace is complete
  const v = kind === 'all'
    ? (kids.some(k => k.v === false) ? false : kids.some(k => k.v === null) ? null : true)
    : (kids.some(k => k.v === true) ? true : kids.some(k => k.v === null) ? null : false);
  return { kind, v, children: kids };
}
function traceOf(node, out = []) {
  if (node.kind === 'leaf') {
    const t = { op: node.op };
    if (node.concept !== undefined) t.concept = node.concept;
    if (node.formId !== undefined) t.formId = node.formId;
    t.result = node.v; t.detail = node.detail;
    out.push(t);
  } else node.children.forEach(c => traceOf(c, out));
  return out;
}
// Which concepts were found / not found on the path that justifies the node's value (explainability: matched and missing).
function support(node, want, out) {
  if (node.kind === 'leaf') { if (node.concept !== undefined && node.v !== null) (node.record ? out.matched : out.missing).add(node.concept); return; }
  if (node.kind === 'not') return support(node.children[0], !want, out);
  const picks = (node.kind === 'all') === want ? node.children : node.children.filter(c => c.v === want);
  picks.forEach(c => support(c, want, out));
}
function evaluate(when, ctx) {
  const env = makeEnv(ctx);
  const tree = evalNode(when, env);
  const out = { matched: new Set(), missing: new Set() };
  if (tree.v !== null) support(tree, tree.v, out);
  return { value: tree.v, trace: traceOf(tree), matched: [...out.matched].sort(), missing: [...out.missing].sort() };
}
function evaluateWhen(when, context) {
  const w = W.validateWhen(when);
  if (!w.ok) throw new TypeError('invalid when: ' + w.errors.slice(0, 3).map(e => `${e.path} ${e.code}`).join('; '));
  const p = contextProblem(context);
  if (p) throw new TypeError(p);
  return evaluate(when, context);
}

// ---- forms ------------------------------------------------------------------------------------------------------------
function normaliseForms(forms) {
  if (!Array.isArray(forms)) throw new TypeError('forms must be a list of { id, version } (the forms that may be suggested)');
  return forms.map((f, i) => {
    if (!isObj(f) || typeof f.id !== 'string' || !S.RE.slug.test(f.id) || !Number.isInteger(f.version) || f.version < 1) throw new TypeError(`forms[${i}] must have a slug id and a whole-number version`);
    if (f.status !== undefined && !FORM_STATUSES.includes(f.status)) throw new TypeError(`forms[${i}].status must be one of ${FORM_STATUSES.join(', ')} (or omitted)`);
    return { id: f.id, version: f.version, status: f.status };
  });
}
const blocked = (f, demo) => (f.status === 'retired' ? 'it is retired' : f.status === 'draft' && !demo ? 'it is a draft and demo mode is off' : null);
function pickForm(forms, ref, demo) {
  const all = forms.filter(f => f.id === ref.id);
  if (!all.length) return { problem: `form "${ref.id}" is not available` };
  if (ref.version !== undefined) {
    const hits = all.filter(f => f.version === ref.version);
    if (!hits.length) return { problem: `form "${ref.id}" version ${ref.version} is not available` };
    if (hits.some(f => !blocked(f, demo))) return { version: ref.version };
    return { problem: `form "${ref.id}" version ${ref.version} is not available: ${blocked(hits[0], demo)}` };
  }
  const ok = all.filter(f => !blocked(f, demo));
  if (!ok.length) return { problem: `form "${ref.id}" has no usable version: ${blocked(all[0], demo)}` };
  return { version: Math.max(...ok.map(f => f.version)) };
}

// ---- text (placeholder wording; T-063 owns it) --------------------------------------------------------------------------
function display(id) { const p = S.parseConceptId(id); const c = p ? T.lookup(id) : null; return c ? c.display : p ? p.code : id; }
function listText(ids) {
  const names = ids.map(display), shown = names.slice(0, MAX_LISTED).join(', ');
  return names.length > MAX_LISTED ? `${shown} and ${names.length - MAX_LISTED} more` : shown;
}
function explain({ matched, missing, formId, demo }) {
  let t = `Recorded: ${listText(matched)}.`;
  if (missing.length) t += ` Not on file: ${listText(missing)}.`;
  t += ` Consider the form "${formId}" (available).`;
  const label = demo ? R.DEMO_LABEL : '';
  return label + (label.length + t.length > 1000 ? t.slice(0, 1000 - label.length - 3) + '...' : t);
}

// ---- main -------------------------------------------------------------------------------------------------------------
const summarise = errors => errors.slice(0, 3).map(e => `${e.path} ${e.code}`).join('; ') + (errors.length > 3 ? '; ...' : '');
const sorter = (...keys) => (a, b) => { for (const k of keys) { const x = a[k] === null || a[k] === undefined ? '' : a[k], y = b[k] === null || b[k] === undefined ? '' : b[k]; if (x !== y) return typeof x === 'number' && typeof y === 'number' ? x - y : cmpStr(String(x), String(y)); } return 0; };

function suggest(context, relationships, options) {
  const opts = options === undefined ? {} : options;
  if (!isObj(opts)) throw new TypeError('options must be an object');
  const { forms, demo = false } = opts;
  if (typeof demo !== 'boolean') throw new TypeError('demo must be true or false');
  if (!Array.isArray(relationships)) throw new TypeError('relationships must be a list');
  const formList = normaliseForms(forms);

  const res = { status: 'ok', asOf: isObj(context) && typeof context.asOf === 'string' ? context.asOf : null, demo, suggestions: [], suppressed: [], gaps: [], skipped: [] };
  const problem = contextProblem(context);
  if (problem) return { ...res, status: 'insufficient-context', reason: problem };
  const env = makeEnv(context);

  const items = relationships.map(rel => ({
    rel,
    id: isObj(rel) && typeof rel.id === 'string' && S.RE.slug.test(rel.id) ? rel.id : null,
    version: isObj(rel) && Number.isInteger(rel.version) && rel.version >= 1 ? rel.version : null
  }));
  const latest = new Map(), copies = new Map();
  for (const it of items) {
    if (it.id === null || it.version === null) continue;
    if (!latest.has(it.id) || it.version > latest.get(it.id)) latest.set(it.id, it.version);
    const k = `${it.id}@${it.version}`; copies.set(k, (copies.get(k) || 0) + 1);
  }
  const skip = (it, code, message) => res.skipped.push({ relationshipId: it.id, relationshipVersion: it.version, code, message });

  for (const it of items) {
    if (it.id !== null && it.version !== null) {
      if (it.version < latest.get(it.id)) { skip(it, 'superseded', `version ${latest.get(it.id)} of this relationship exists, so only that version counts`); continue; }
      if (copies.get(`${it.id}@${it.version}`) > 1) { skip(it, 'duplicate', 'the same relationship version was listed more than once'); continue; }
    }
    const v = R.validateRelationship(it.rel);
    if (!v.ok) { skip(it, 'invalid-relationship', summarise(v.errors)); continue; }
    const rel = it.rel;
    if (rel.status === 'retired') { skip(it, 'retired', 'a retired relationship never produces a suggestion'); continue; }
    if (rel.status !== 'reviewed' && !demo) { skip(it, 'not-reviewed', `status is "${rel.status}"; only reviewed relationships produce suggestions (demo mode is off)`); continue; }
    if (rel.type !== 'suggests-form') { skip(it, 'next-form-not-evaluated', `type "${rel.type}" is stored only in v1 and never evaluated`); continue; }

    const hits = rel.trigger.anyOf.filter(id => context.triggers.includes(id));
    if (hits.length === 0) continue;                                   // not triggered: silent
    const form = pickForm(formList, rel.form, demo);
    if (form.problem) { skip(it, 'form-unavailable', form.problem); continue; }

    let matched = new Set(hits), missing = new Set();
    if ('when' in rel.trigger) {
      const e = evaluate(rel.trigger.when, context);
      if (e.value === false) { res.suppressed.push({ relationshipId: rel.id, relationshipVersion: rel.version, formId: rel.form.id, code: 'when-false', message: 'trigger matched but the "when" condition is false', trace: e.trace }); continue; }
      if (e.value === null) {
        res.gaps.push({ source: `relationship:${rel.id}@${rel.version}`, code: 'when-undecided', message: 'the "when" condition could not be decided: ' + e.trace.filter(t => t.result === null).map(t => t.detail).join('; ') });
        continue;
      }
      e.matched.forEach(id => matched.add(id)); e.missing.forEach(id => missing.add(id));
    }
    matched = [...matched].sort(); missing = [...missing].filter(id => !matched.includes(id)).sort();
    const sug = {
      format: R.FORMATS.suggestion, formId: rel.form.id, formVersion: form.version, relationshipId: rel.id, relationshipVersion: rel.version,
      matched, missing, evidence: clone(rel.evidence), reviewState: rel.status, demo: rel.status !== 'reviewed',
      text: explain({ matched, missing, formId: rel.form.id, demo: rel.status !== 'reviewed' })
    };
    const sv = R.validateSuggestion(sug);
    if (!sv.ok) { skip(it, 'invalid-suggestion', summarise(sv.errors)); continue; }   // fail safe: a malformed suggestion never leaves
    res.suggestions.push(sug);
  }

  for (const c of context.conditions) if (isObj(c) && c.status !== 'ok') res.gaps.push({ source: `Condition/${c.id}`, code: 'unsupported-condition-code', message: typeof c.reason === 'string' ? c.reason : 'the condition has no SNOMED CT code' });

  res.suggestions.sort(sorter('formId', 'relationshipId'));
  res.suppressed.sort(sorter('formId', 'relationshipId'));
  res.gaps.sort(sorter('source', 'code'));
  res.skipped.sort(sorter('relationshipId', 'relationshipVersion', 'code', 'message'));
  if (res.suggestions.length === 0 && res.gaps.length > 0) {
    res.status = 'insufficient-context';
    res.reason = 'nothing could be suggested and part of the record could not be interpreted: ' + res.gaps.map(g => `${g.source} (${g.code})`).join(', ');
    return { status: res.status, reason: res.reason, asOf: res.asOf, demo: res.demo, suggestions: res.suggestions, suppressed: res.suppressed, gaps: res.gaps, skipped: res.skipped };
  }
  return res;
}

function suggestForBundle(bundle, relationships, options) {
  const opts = options === undefined ? {} : options;
  if (!isObj(opts)) throw new TypeError('options must be an object');
  const { asOf, patientId, ...rest } = opts;
  return suggest(resolveContext(bundle, { asOf, patientId }), relationships, rest);
}

module.exports = { suggest, suggestForBundle, evaluateWhen };

// ---- self-test --------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const clone2 = x => JSON.parse(JSON.stringify(x));
  const deepFreeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
  const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc, RX = S.SYSTEMS.rxnorm;
  const FEVER = `${SN}|386661006`, DM2 = `${SN}|44054006`, HTN = `${SN}|38341003`;
  const TEMP = `${LN}|8310-5`, A1C = `${LN}|4548-4`, SYS = `${LN}|8480-6`, DIA = `${LN}|8462-4`, DRUG = `${RX}|6809`;
  const man = read('fixtures/bundles/manifest.json'), ASOF = man.asOf;
  const bundle = f => read('fixtures/bundles/' + f);

  // every suggestion the runtime ever returns in this test must satisfy the contract
  const run = (ctx, rels, o) => {
    const r = suggest(ctx, rels, o);
    r.suggestions.forEach(s => assert.deepStrictEqual(R.validateSuggestion(s).errors, [], 'suggestion must satisfy vcf/suggestion/1'));
    return r;
  };

  // ---- relationships and forms used throughout
  const FORMS = [{ id: 'body-temperature', version: 1 }, { id: 'hba1c', version: 1 }, { id: 'blood-pressure', version: 1 }];
  for (const f of FORMS) { const d = read(`forms/drafts/${f.id}.json`); assert.strictEqual(d.id, f.id); assert.strictEqual(d.version, f.version, `starter form ${f.id} exists at the version these tests use`); }
  const baseRel = read('docs/examples/relationship.json');
  const mk = (id, over = {}) => {
    const r = { ...clone2(baseRel), id, ...clone2(over) };
    if (r.status === 'reviewed') { r.reviewedBy = r.reviewedBy || 'dr-test-reviewer'; if (!r.evidence.length) r.evidence = [{ type: 'other', ref: 'synthetic test evidence' }]; }
    else if (r.status !== 'retired') delete r.reviewedBy;
    delete r.checksum; return S.seal(r);
  };
  const reviewed = { status: 'reviewed' };
  const notRecent = (c, days) => ({ not: { op: 'recency', concept: c, state: 'within', days } });
  const R_FEVER = mk('fever-suggests-body-temperature', { ...reviewed, trigger: { anyOf: [FEVER], when: { all: [{ op: 'absent', concept: TEMP }, { not: { op: 'form-completed', formId: 'body-temperature', withinDays: 1 } }] } }, form: { id: 'body-temperature', version: 1 } });
  const R_DM2 = mk('dm2-suggests-hba1c', { ...reviewed, trigger: { anyOf: [DM2], when: notRecent(A1C, 90) }, form: { id: 'hba1c' } });
  const R_HTN = mk('htn-suggests-blood-pressure', { ...reviewed, trigger: { anyOf: [HTN], when: notRecent(SYS, 90) }, form: { id: 'blood-pressure', version: 1 } });
  const RELS = [R_FEVER, R_DM2, R_HTN];
  for (const r of RELS) assert.deepStrictEqual(R.validateRelationship(r).errors, [], r.id + ' must be a valid relationship');

  // ---- helpers for hand-built contexts and bundles
  const mkctx = (o = {}) => ({ status: 'ok', asOf: ASOF, patient: { id: 'p', gender: 'female', birthDate: '1990-05-14', ageYears: 36 }, conditions: [], triggers: [], observations: {}, responses: [], excluded: [], ...o });
  const ob = (value, date, unit = 'Cel', extra = {}) => ({ value, unit, valueType: 'quantity', date, id: 'o1', status: 'final', count: 1, ...extra });
  const qr = (formId, authored, completed = true, formVersion = 1) => ({ id: 'q-' + formId, questionnaire: `urn:vcf:questionnaire:${formId}|${formVersion}`, formId, formVersion, status: completed ? 'completed' : 'in-progress', authored, completed });
  const ev = (when, ctx) => evaluateWhen(when, ctx).value;
  const feverCtx = o => mkctx({ triggers: [FEVER], ...o });

  // 1. the six fixtures: frozen input proves nothing is mutated; the suggested forms are what the manifest describes
  const expected = { 'fever-no-temperature': ['body-temperature'], 'fever-recent-temperature': [], 'dm2-no-hba1c': ['hba1c'], 'dm2-htn': ['blood-pressure', 'hba1c'], 'htn-only': ['blood-pressure'], empty: [] };
  assert.deepStrictEqual(man.bundles.map(m => m.file.replace('.json', '')).sort(), Object.keys(expected).sort(), 'all six fixtures are covered');
  const fixtureResult = {};
  const frozenRels = deepFreeze(clone2(RELS)), frozenForms = deepFreeze(clone2(FORMS));
  for (const name of Object.keys(expected)) {
    const b = deepFreeze(bundle(name + '.json'));
    const r = suggestForBundle(b, frozenRels, { asOf: ASOF, forms: frozenForms });
    fixtureResult[name] = r;
    r.suggestions.forEach(s => assert.deepStrictEqual(R.validateSuggestion(s).errors, []));
    assert.strictEqual(r.status, 'ok', name); assert.deepStrictEqual(r.suggestions.map(s => s.formId), expected[name], name);
    assert.deepStrictEqual(r.gaps, [], name + ': no gaps'); assert.deepStrictEqual(r.skipped, [], name + ': nothing skipped');
    assert.ok(r.suggestions.every(s => s.reviewState === 'reviewed' && s.demo === false && !s.text.startsWith('DEMO')), name + ': reviewed, not demo');
    assert.deepStrictEqual(suggestForBundle(bundle(name + '.json'), RELS, { asOf: ASOF, forms: FORMS }), r, name + ': same input, same output');
    const shuffled = bundle(name + '.json'); shuffled.entry.reverse();
    assert.deepStrictEqual(suggestForBundle(shuffled, [...RELS].reverse(), { asOf: ASOF, forms: FORMS }), r, name + ': entry and relationship order do not matter');
  }
  // the output shape is pinned for the Fever demonstrator
  assert.deepStrictEqual(fixtureResult['fever-no-temperature'], {
    status: 'ok', asOf: ASOF, demo: false,
    suggestions: [{
      format: 'vcf/suggestion/1', formId: 'body-temperature', formVersion: 1, relationshipId: 'fever-suggests-body-temperature', relationshipVersion: 1,
      matched: [FEVER], missing: [TEMP], evidence: [{ type: 'other', ref: 'synthetic test evidence' }], reviewState: 'reviewed', demo: false,
      text: 'Recorded: Fever. Not on file: Body temperature. Consider the form "body-temperature" (available).'
    }],
    suppressed: [], gaps: [], skipped: []
  });
  // fever WITH a recent temperature is suppressed, and the reason is in the trace
  assert.deepStrictEqual(fixtureResult['fever-recent-temperature'].suppressed, [{
    relationshipId: 'fever-suggests-body-temperature', relationshipVersion: 1, formId: 'body-temperature', code: 'when-false', message: 'trigger matched but the "when" condition is false',
    trace: [{ op: 'absent', concept: TEMP, result: false, detail: 'in the record' }, { op: 'form-completed', formId: 'body-temperature', result: false, detail: 'no completed response for this form' }]
  }]);
  // matched / missing come from what was found and not found
  const dmS = fixtureResult['dm2-no-hba1c'].suggestions[0];
  assert.deepStrictEqual([dmS.formId, dmS.formVersion, dmS.matched, dmS.missing], ['hba1c', 1, [DM2], [A1C]], 'unpinned form resolves to the available version');
  const bpS = fixtureResult['dm2-htn'].suggestions.find(s => s.formId === 'blood-pressure');
  assert.deepStrictEqual([bpS.matched, bpS.missing], [[HTN, SYS].sort(), []], 'an old reading was found (matched), not missing');
  assert.deepStrictEqual(fixtureResult['empty'], { status: 'ok', asOf: ASOF, demo: false, suggestions: [], suppressed: [], gaps: [], skipped: [] });
  assert.strictEqual(fixtureResult['dm2-htn'].suppressed.length, 0);
  // suggestForBundle is resolveContext + suggest
  assert.deepStrictEqual(suggestForBundle(bundle('dm2-htn.json'), RELS, { asOf: ASOF, forms: FORMS }), run(resolveContext(bundle('dm2-htn.json'), { asOf: ASOF }), RELS, { forms: FORMS }));

  // 2. review status gates everything (F-004)
  const mkS = (id, status, over = {}) => mk(id, { status, trigger: { anyOf: [FEVER] }, form: { id: 'body-temperature', version: 1 }, ...over });
  const stat = [mkS('rel-reviewed', 'reviewed'), mkS('rel-proposed', 'proposed'), mkS('rel-draft', 'draft'), mkS('rel-retired', 'retired')];
  for (const r of stat) assert.deepStrictEqual(R.validateRelationship(r).errors, [], r.id);
  let r = run(feverCtx(), stat, { forms: FORMS });
  assert.deepStrictEqual(r.suggestions.map(s => s.relationshipId), ['rel-reviewed'], 'only the reviewed relationship fires');
  assert.deepStrictEqual(r.skipped.map(s => `${s.relationshipId}:${s.code}`), ['rel-draft:not-reviewed', 'rel-proposed:not-reviewed', 'rel-retired:retired']);
  r = run(feverCtx(), stat, { forms: FORMS, demo: true });
  assert.strictEqual(r.demo, true);
  assert.deepStrictEqual(r.suggestions.map(s => [s.relationshipId, s.reviewState, s.demo]), [['rel-draft', 'draft', true], ['rel-proposed', 'proposed', true], ['rel-reviewed', 'reviewed', false]]);
  assert.ok(r.suggestions.filter(s => s.demo).every(s => s.text.startsWith(R.DEMO_LABEL)), 'every demo suggestion is labelled');
  assert.ok(!r.suggestions.find(s => s.relationshipId === 'rel-reviewed').text.startsWith('DEMO'));
  assert.deepStrictEqual(r.skipped.map(s => `${s.relationshipId}:${s.code}`), ['rel-retired:retired'], 'retired never fires, even in demo mode');
  assert.deepStrictEqual(run(feverCtx(), [stat[1]], { forms: FORMS }).suggestions, [], 'a proposed relationship alone never fires');
  assert.deepStrictEqual(run(feverCtx(), [stat[2]], { forms: FORMS }).suggestions, [], 'a draft relationship alone never fires');
  // origin: llm needs a human reviewer other than its creator (contract); then it fires like any other
  const llmSelf = mk('llm-self', { ...reviewed, origin: 'llm', createdBy: 'model-x', reviewedBy: 'model-x', trigger: { anyOf: [FEVER] } });
  const llmOk = mk('llm-ok', { ...reviewed, origin: 'llm', createdBy: 'model-x', reviewedBy: 'dr-a', trigger: { anyOf: [FEVER] } });
  r = run(feverCtx(), [llmSelf, llmOk], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions.map(s => s.relationshipId), ['llm-ok']); assert.strictEqual(r.skipped[0].relationshipId, 'llm-self'); assert.strictEqual(r.skipped[0].code, 'invalid-relationship'); assert.ok(r.skipped[0].message.includes('llm-self-review'));

  // 3. integrity: every relationship is re-validated; an invalid one never fires and is explained
  const tampered = clone2(R_FEVER); tampered.trigger.anyOf = [FEVER, DM2];
  const noEvidence = S.seal({ ...clone2(R_FEVER), evidence: [] });
  const noReviewer = (() => { const x = clone2(R_FEVER); delete x.reviewedBy; return S.seal(x); })();
  const freeForm = S.seal({ ...clone2(R_FEVER), trigger: { anyOf: [FEVER], when: 'age > 5' } });
  const noChecksum = (() => { const x = clone2(R_FEVER); delete x.checksum; return x; })();
  const wrongFormat = S.seal({ ...clone2(R_FEVER), format: 'vcf/relationship/2' });
  const bad = [['tampered after sealing', tampered, 'checksum-mismatch'], ['reviewed without evidence', noEvidence, 'evidence-required'], ['reviewed without reviewer', noReviewer, 'reviewer-required'],
    ['free-form when', freeForm, 'free-form-expression'], ['no checksum', noChecksum, 'missing-field'], ['wrong format', wrongFormat, 'wrong-format']];
  for (const [name, x, code] of bad) {
    const rr = run(feverCtx(), [x], { forms: FORMS });
    assert.deepStrictEqual(rr.suggestions, [], name); assert.strictEqual(rr.skipped.length, 1, name);
    assert.strictEqual(rr.skipped[0].code, 'invalid-relationship', name); assert.ok(rr.skipped[0].message.includes(code), `${name}: expected ${code} in "${rr.skipped[0].message}"`);
  }
  const junk = run(feverCtx(), [null, 5, 'x', {}, [], undefined], { forms: FORMS });
  assert.deepStrictEqual(junk.skipped.map(s => s.code), Array(6).fill('invalid-relationship')); assert.ok(junk.skipped.every(s => s.relationshipId === null && s.relationshipVersion === null)); assert.deepStrictEqual(junk.suggestions, []);
  assert.strictEqual(run(feverCtx(), [...junk.skipped.map(() => 0), R_FEVER, null], { forms: FORMS }).suggestions.length, 1, 'junk next to a good relationship does not stop it');

  // 4. versions: only the highest version of an id counts; the same id@version twice is refused
  const v = (ver, over) => mk('fever-v', { ...reviewed, trigger: { anyOf: [FEVER] }, form: { id: 'body-temperature', version: 1 }, version: ver, ...over });
  r = run(feverCtx(), [v(1), v(2, { status: 'retired' })], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions, [], 'a retired latest version hides the older reviewed one'); assert.deepStrictEqual(r.skipped.map(s => `${s.relationshipVersion}:${s.code}`), ['1:superseded', '2:retired']);
  r = run(feverCtx(), [v(1), v(2, { form: { id: 'hba1c', version: 1 } })], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions.map(s => [s.relationshipVersion, s.formId]), [[2, 'hba1c']], 'only version 2 fires');
  const v3bad = (() => { const x = v(3); x.trigger.anyOf = [DM2]; return x; })();
  r = run(feverCtx(), [v(1), v3bad], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions, [], 'a broken newest version does not let the older one through'); assert.deepStrictEqual(r.skipped.map(s => s.code), ['superseded', 'invalid-relationship']);
  r = run(feverCtx(), [v(1), v(1)], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions, []); assert.deepStrictEqual(r.skipped.map(s => s.code), ['duplicate', 'duplicate']);
  assert.deepStrictEqual(run(feverCtx(), [v(2), v(1)], { forms: FORMS }).suggestions.map(s => s.relationshipVersion), [2], 'list order does not matter');
  // next-form is stored only
  r = run(feverCtx(), [mk('next-1', { ...reviewed, type: 'next-form', trigger: { anyOf: [FEVER] } })], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions, []); assert.strictEqual(r.skipped[0].code, 'next-form-not-evaluated');

  // 5. triggers: any code of the set, active conditions only, SNOMED CT only
  const multi = mk('multi', { ...reviewed, trigger: { anyOf: [FEVER, DM2] }, form: { id: 'body-temperature' } });
  assert.deepStrictEqual(run(mkctx({ triggers: [DM2] }), [multi], { forms: FORMS }).suggestions[0].matched, [DM2], 'any one code is enough');
  assert.deepStrictEqual(run(mkctx({ triggers: [DM2, FEVER].sort() }), [multi], { forms: FORMS }).suggestions[0].matched, [DM2, FEVER].sort(), 'all matching codes are reported');
  assert.deepStrictEqual(run(mkctx({ triggers: [HTN] }), [multi], { forms: FORMS }).suggestions, []);
  const labTrig = mk('lab-trig', { ...reviewed, trigger: { anyOf: [TEMP] }, form: { id: 'body-temperature' } });
  r = run(mkctx({ observations: { [TEMP]: ob(38, '2026-12-06') } }), [labTrig], { forms: FORMS });
  assert.deepStrictEqual([r.suggestions, r.skipped], [[], []], 'a LOINC trigger cannot match in v1: only conditions trigger');
  const resolved = bundle('fever-no-temperature.json'); resolved.entry.find(e => e.resource.resourceType === 'Condition').resource.clinicalStatus.coding[0].code = 'resolved';
  assert.deepStrictEqual(suggestForBundle(resolved, RELS, { asOf: ASOF, forms: FORMS }).suggestions, [], 'a resolved fever does not trigger');

  // 6. insufficient context: unknown diagnosis codes are never guessed (F-023), undecided conditions are gaps
  const icdBundle = () => { const b = bundle('empty.json'); b.entry.push({ resource: { resourceType: 'Condition', id: 'c-icd', clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] }, code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11' }] }, subject: { reference: 'Patient/pt-empty' } } }); return b; };
  r = suggestForBundle(icdBundle(), RELS, { asOf: ASOF, forms: FORMS });
  assert.strictEqual(r.status, 'insufficient-context'); assert.deepStrictEqual(r.suggestions, []);
  assert.deepStrictEqual(r.gaps.map(g => [g.source, g.code]), [['Condition/c-icd', 'unsupported-condition-code']]); assert.ok(/Condition\/c-icd/.test(r.reason));
  const feverPlusIcd = bundle('fever-no-temperature.json'); feverPlusIcd.entry.push(icdBundle().entry.find(e => e.resource.id === 'c-icd')); feverPlusIcd.entry[feverPlusIcd.entry.length - 1].resource.subject.reference = 'Patient/pt-fever-a';
  r = suggestForBundle(feverPlusIcd, RELS, { asOf: ASOF, forms: FORMS });
  assert.strictEqual(r.status, 'ok', 'something was suggested, so the status is ok'); assert.deepStrictEqual(r.suggestions.map(s => s.formId), ['body-temperature']); assert.strictEqual(r.gaps.length, 1, 'the gap is still reported');
  r = suggestForBundle(bundle('empty.json'), RELS, { asOf: ASOF, forms: FORMS });
  assert.strictEqual(r.status, 'ok', 'an empty record is not "insufficient": there is simply nothing to suggest');
  // an undecided `when` is a gap, not a guess
  const ageRel = mk('adult-fever', { ...reviewed, trigger: { anyOf: [FEVER], when: { op: 'age', minYears: 18 } }, form: { id: 'body-temperature' } });
  r = suggestForBundle(bundle('fever-no-temperature.json'), [ageRel], { forms: FORMS });            // no asOf, so no age
  assert.strictEqual(r.status, 'insufficient-context'); assert.deepStrictEqual(r.gaps.map(g => [g.source, g.code]), [['relationship:adult-fever@1', 'when-undecided']]); assert.ok(r.gaps[0].message.includes('age is not known'));
  assert.deepStrictEqual(suggestForBundle(bundle('fever-no-temperature.json'), [ageRel], { asOf: ASOF, forms: FORMS }).suggestions.map(s => s.relationshipId), ['adult-fever'], 'with an evaluation date the age is known');
  // unusable contexts
  for (const c of [null, undefined, 5, 'x', [], {}, { status: 'ok' }, { status: 'ok', triggers: [], conditions: [], responses: [] }, { status: 'insufficient-context', reason: 'because' }, { status: 'insufficient-context' }]) {
    const x = run(c, RELS, { forms: FORMS }); assert.strictEqual(x.status, 'insufficient-context', JSON.stringify(c)); assert.ok(x.reason); assert.deepStrictEqual(x.suggestions, []);
  }
  assert.strictEqual(run({ status: 'insufficient-context', reason: 'because' }, RELS, { forms: FORMS }).reason, 'because');
  const two = bundle('fever-no-temperature.json'); two.entry.push({ resource: { resourceType: 'Patient', id: 'pt-2' } });
  r = suggestForBundle(two, RELS, { asOf: ASOF, forms: FORMS });
  assert.strictEqual(r.status, 'insufficient-context'); assert.deepStrictEqual(r.suggestions, []); assert.ok(/several Patients/.test(r.reason));
  assert.strictEqual(suggestForBundle(two, RELS, { asOf: ASOF, forms: FORMS, patientId: 'pt-fever-a' }).suggestions.length, 1, 'patientId picks one');
  assert.strictEqual(suggestForBundle(null, RELS, { forms: FORMS }).status, 'insufficient-context');

  // 7. forms: the form must be available; status of a form entry counts
  const only = (forms, rels = [R_FEVER], o = {}) => run(feverCtx(), rels, { forms, ...o });
  r = only([]); assert.deepStrictEqual(r.suggestions, []); assert.deepStrictEqual([r.skipped[0].code, r.skipped[0].message], ['form-unavailable', 'form "body-temperature" is not available']);
  r = only([{ id: 'body-temperature', version: 2 }]); assert.deepStrictEqual(r.suggestions, []); assert.strictEqual(r.skipped[0].message, 'form "body-temperature" version 1 is not available', 'a pinned version must exist');
  r = run(mkctx({ triggers: [DM2] }), [R_DM2], { forms: [{ id: 'hba1c', version: 1 }, { id: 'hba1c', version: 3 }, { id: 'hba1c', version: 2 }] });
  assert.strictEqual(r.suggestions[0].formVersion, 3, 'unpinned: the highest available version');
  r = run(mkctx({ triggers: [DM2] }), [R_DM2], { forms: [{ id: 'hba1c', version: 2, status: 'released' }, { id: 'hba1c', version: 3, status: 'retired' }] });
  assert.strictEqual(r.suggestions[0].formVersion, 2, 'a retired version is skipped');
  r = only([{ id: 'body-temperature', version: 1, status: 'retired' }]); assert.deepStrictEqual(r.suggestions, []); assert.ok(r.skipped[0].message.includes('retired'));
  r = only([{ id: 'body-temperature', version: 1, status: 'draft' }]); assert.deepStrictEqual(r.suggestions, [], 'a draft form is not suggested outside demo mode'); assert.ok(r.skipped[0].message.includes('draft'));
  assert.strictEqual(only([{ id: 'body-temperature', version: 1, status: 'draft' }], [R_FEVER], { demo: true }).suggestions.length, 1, 'a draft form can be suggested in demo mode');
  for (const status of ['released', 'reviewed']) assert.strictEqual(only([{ id: 'body-temperature', version: 1, status }]).suggestions.length, 1, status);
  assert.strictEqual(only([{ id: 'body-temperature', version: 1, status: undefined, extra: 'ignored' }]).suggestions.length, 1);
  r = run(mkctx({ triggers: [DM2] }), [R_DM2], { forms: [{ id: 'hba1c', version: 1, status: 'retired' }] }); assert.ok(r.skipped[0].message.includes('no usable version'));
  assert.deepStrictEqual(run(mkctx({ triggers: [FEVER] }), [mkS('form-pinned-none', 'reviewed', { form: { id: 'hba1c', version: 9 } })], { forms: FORMS }).suggestions, []);

  // 8. option errors throw TypeError (bad data never does)
  const T0 = () => feverCtx();
  assert.throws(() => suggest(T0(), RELS), TypeError); assert.throws(() => suggest(T0(), RELS, {}), TypeError); assert.throws(() => suggest(T0(), RELS, { forms: 'x' }), TypeError);
  for (const f of [{ id: 'Body', version: 1 }, { id: 'a', version: 0 }, { id: 'a', version: 1.5 }, { id: 'a' }, { version: 1 }, { id: 5, version: 1 }, null, 'x', { id: 'a', version: 1, status: 'weird' }, { id: 'a', version: '1' }])
    assert.throws(() => suggest(T0(), RELS, { forms: [f] }), TypeError, JSON.stringify(f));
  assert.throws(() => suggest(T0(), null, { forms: FORMS }), TypeError); assert.throws(() => suggest(T0(), {}, { forms: FORMS }), TypeError);
  for (const d of ['yes', 1, null, {}]) assert.throws(() => suggest(T0(), RELS, { forms: FORMS, demo: d }), TypeError, 'demo ' + d);
  for (const o of [null, 5, 'x', []]) assert.throws(() => suggest(T0(), RELS, o), TypeError); assert.throws(() => suggestForBundle(bundle('empty.json'), RELS, 5), TypeError);
  assert.throws(() => suggestForBundle(bundle('empty.json'), RELS, { forms: FORMS, asOf: 'yesterday' }), TypeError, 'bad asOf comes from resolveContext');
  assert.throws(() => evaluateWhen('age > 5', mkctx()), TypeError); assert.throws(() => evaluateWhen({ op: 'present', concept: 'x' }, mkctx()), TypeError); assert.throws(() => evaluateWhen({ op: 'age', minYears: 1 }, null), TypeError);
  assert.throws(() => evaluateWhen({ op: 'age', minYears: 1 }, { status: 'insufficient-context', reason: 'r' }), TypeError);

  // 9. `when` leaves: true, false or unknown (null)
  const CT = feverCtx({ observations: { [TEMP]: ob(38, '2026-12-06') } });
  const P = c => ({ op: 'present', concept: c }), A = c => ({ op: 'absent', concept: c });
  const cases = [
    // present / absent
    ['present: condition found', P(FEVER), CT, true], ['absent: condition found', A(FEVER), CT, false],
    ['present: observation found', P(TEMP), CT, true], ['absent: observation found', A(TEMP), CT, false],
    ['present: not found', P(A1C), CT, false], ['absent: not found', A(A1C), CT, true],
    ['present: a drug is never known (medications not read)', P(DRUG), CT, null], ['absent: a drug is never known', A(DRUG), CT, null],
    ['absent SNOMED, but a condition has no SNOMED code', A(DM2), mkctx({ conditions: [{ id: 'c', status: 'insufficient-context', triggers: [] }] }), null],
    ['present SNOMED found, even with an unresolved condition', P(DM2), mkctx({ triggers: [DM2], conditions: [{ id: 'c', status: 'insufficient-context', triggers: [] }] }), true],
    ['absent LOINC is not affected by an unresolved condition', A(A1C), mkctx({ conditions: [{ id: 'c', status: 'insufficient-context', triggers: [] }] }), true],
    // value
    ...[['gt', 9, true], ['gt', 9.5, false], ['gte', 9.5, true], ['lt', 10, true], ['lt', 9.5, false], ['lte', 9.5, true], ['eq', 9.5, true], ['eq', 9, false], ['ne', 9.5, false], ['ne', 9, true]]
      .map(([cmp, value, want]) => [`value ${cmp} ${value}`, { op: 'value', concept: A1C, cmp, value, unit: '%' }, mkctx({ observations: { [A1C]: ob(9.5, '2026-12-01', '%') } }), want]),
    ['value: no record is false', { op: 'value', concept: A1C, cmp: 'gt', value: 9, unit: '%' }, mkctx(), false],
    ['value: not(no record) is true, so guard with present when that matters', { not: { op: 'value', concept: A1C, cmp: 'gt', value: 9, unit: '%' } }, mkctx(), true],
    ['value: other unit is never compared', { op: 'value', concept: A1C, cmp: 'gt', value: 9, unit: 'mmol/mol' }, mkctx({ observations: { [A1C]: ob(9.5, '2026-12-01', '%') } }), null],
    ['value: record without a unit', { op: 'value', concept: A1C, cmp: 'gt', value: 9, unit: '%' }, mkctx({ observations: { [A1C]: ob(9.5, '2026-12-01', null) } }), null],
    ['value: text value', { op: 'value', concept: A1C, cmp: 'gt', value: 9, unit: '%' }, mkctx({ observations: { [A1C]: ob(null, '2026-12-01', null, { valueType: 'string' }) } }), null],
    ['value: panel parent has no number', { op: 'value', concept: `${LN}|85354-9`, cmp: 'gt', value: 1, unit: 'mm[Hg]' }, mkctx({ observations: { [`${LN}|85354-9`]: ob(null, '2026-12-01', null, { valueType: 'panel' }) } }), null],
    // age (inclusive bounds)
    ['age: min met', { op: 'age', minYears: 36 }, mkctx(), true], ['age: min not met', { op: 'age', minYears: 37 }, mkctx(), false],
    ['age: max met', { op: 'age', maxYears: 36 }, mkctx(), true], ['age: max not met', { op: 'age', maxYears: 35 }, mkctx(), false],
    ['age: range', { op: 'age', minYears: 18, maxYears: 65 }, mkctx(), true],
    ['age: unknown age', { op: 'age', minYears: 18 }, mkctx({ patient: { id: 'p', ageYears: null } }), null], ['age: no patient', { op: 'age', minYears: 18 }, mkctx({ patient: null }), null],
    // recency (calendar days, UTC)
    ...[['2026-12-06T14:30:00Z', 'within', 1, true], ['2026-12-06T14:30:00Z', 'older-than', 1, false], ['2026-12-05', 'within', 1, false], ['2026-12-05', 'older-than', 1, true],
      ['2026-12-05', 'within', 2, true], ['2026-12-05', 'older-than', 2, false], ['2026-12-07', 'within', 1, true], ['2026-12-07T23:59:00Z', 'older-than', 1, false],
      ['2026-12-06T23:30:00-05:00', 'within', 1, true], ['2026-12-06T23:30:00-05:00', 'older-than', 1, false]]
      .map(([date, state, days, want]) => [`recency ${date} ${state} ${days}`, { op: 'recency', concept: TEMP, state, days }, mkctx({ observations: { [TEMP]: ob(38, date) } }), want]),
    ['recency: no record, within', { op: 'recency', concept: TEMP, state: 'within', days: 5 }, mkctx(), false], ['recency: no record, older-than', { op: 'recency', concept: TEMP, state: 'older-than', days: 5 }, mkctx(), false],
    ['recency: no record needs no evaluation date', { op: 'recency', concept: TEMP, state: 'within', days: 5 }, mkctx({ asOf: null }), false],
    ['recency: no evaluation date', { op: 'recency', concept: TEMP, state: 'within', days: 5 }, mkctx({ asOf: null, observations: { [TEMP]: ob(38, '2026-12-06') } }), null],
    ['recency: undated record', { op: 'recency', concept: TEMP, state: 'within', days: 5 }, mkctx({ observations: { [TEMP]: ob(38, null) } }), null],
    ['recency: invalid date', { op: 'recency', concept: TEMP, state: 'within', days: 5 }, mkctx({ observations: { [TEMP]: ob(38, 'yesterday') } }), null],
    ['recency: dated after the evaluation date', { op: 'recency', concept: TEMP, state: 'within', days: 5 }, mkctx({ observations: { [TEMP]: ob(38, '2026-12-09') } }), null],
    ['recency: evaluation date as dateTime', { op: 'recency', concept: TEMP, state: 'within', days: 1 }, mkctx({ asOf: '2026-12-07T10:00:00Z', observations: { [TEMP]: ob(38, '2026-12-06') } }), true],
    ['recency: a condition has no observation record', { op: 'recency', concept: FEVER, state: 'within', days: 5 }, feverCtx(), false],
    // form-completed
    ['form-completed: yesterday, window 1', { op: 'form-completed', formId: 'body-temperature', withinDays: 1 }, mkctx({ responses: [qr('body-temperature', '2026-12-06T10:00:00Z')] }), true],
    ['form-completed: two days ago, window 1', { op: 'form-completed', formId: 'body-temperature', withinDays: 1 }, mkctx({ responses: [qr('body-temperature', '2026-12-05')] }), false],
    ['form-completed: two days ago, window 2', { op: 'form-completed', formId: 'body-temperature', withinDays: 2 }, mkctx({ responses: [qr('body-temperature', '2026-12-05')] }), true],
    ['form-completed: in progress does not count', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ responses: [qr('body-temperature', '2026-12-06', false)] }), false],
    ['form-completed: another form does not count', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ responses: [qr('hba1c', '2026-12-06')] }), false],
    ['form-completed: any version counts', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ responses: [qr('body-temperature', '2026-12-06', true, 7)] }), true],
    ['form-completed: no responses', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx(), false],
    ['form-completed: no responses needs no evaluation date', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ asOf: null }), false],
    ['form-completed: undated response', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ responses: [qr('body-temperature', null)] }), null],
    ['form-completed: undated plus one in the window is true', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ responses: [{ ...qr('body-temperature', null), id: 'a' }, { ...qr('body-temperature', '2026-12-06'), id: 'b' }] }), true],
    ['form-completed: dated after the evaluation date', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ responses: [qr('body-temperature', '2026-12-10')] }), null],
    ['form-completed: no evaluation date but a response', { op: 'form-completed', formId: 'body-temperature', withinDays: 5 }, mkctx({ asOf: null, responses: [qr('body-temperature', '2026-12-06')] }), null]
  ];
  const seen = new Set();
  for (const [name, when, ctx, want] of cases) { assert.ok(!seen.has(name), 'duplicate case ' + name); seen.add(name); assert.strictEqual(ev(when, ctx), want, name); }
  assert.ok(cases.length >= 60, 'case count: ' + cases.length);

  // 10. Kleene logic: only true fires; unknown is not turned into false
  const TRU = P(FEVER), FAL = A(FEVER), NUL = P(DRUG);
  const logic = [['all T,T', { all: [TRU, TRU] }, true], ['all T,N', { all: [TRU, NUL] }, null], ['all F,N', { all: [FAL, NUL] }, false], ['all T,F', { all: [TRU, FAL] }, false],
    ['any T,N', { any: [TRU, NUL] }, true], ['any F,N', { any: [FAL, NUL] }, null], ['any F,F', { any: [FAL, FAL] }, false], ['any T,F', { any: [TRU, FAL] }, true],
    ['not T', { not: TRU }, false], ['not F', { not: FAL }, true], ['not N', { not: NUL }, null], ['nested', { all: [{ any: [FAL, { not: NUL }] }, TRU] }, null], ['nested true', { all: [{ any: [FAL, { not: FAL }] }, TRU] }, true]];
  for (const [name, when, want] of logic) assert.strictEqual(ev(when, CT), want, name);

  // 11. matched and missing follow the path that justifies the result
  const mm = (when, ctx) => { const e = evaluateWhen(when, ctx); return [e.value, e.matched, e.missing]; };
  assert.deepStrictEqual(mm({ all: [A(TEMP), { not: { op: 'form-completed', formId: 'body-temperature', withinDays: 1 } }] }, feverCtx()), [true, [], [TEMP]]);
  assert.deepStrictEqual(mm(notRecent(SYS, 90), mkctx({ observations: { [SYS]: ob(150, '2025-01-01', 'mm[Hg]') } })), [true, [SYS], []], 'found but old: matched');
  assert.deepStrictEqual(mm(notRecent(SYS, 90), mkctx()), [true, [], [SYS]], 'never recorded: missing');
  const either = { any: [A(A1C), { op: 'recency', concept: A1C, state: 'older-than', days: 90 }] };
  assert.deepStrictEqual(mm(either, mkctx()), [true, [], [A1C]]); assert.deepStrictEqual(mm(either, mkctx({ observations: { [A1C]: ob(7, '2025-01-01', '%') } })), [true, [A1C], []]);
  assert.deepStrictEqual(mm({ not: { any: [P(A1C), P(SYS)] } }, mkctx()), [true, [], [A1C, SYS].sort()], 'not(any(...)): both are missing');
  assert.deepStrictEqual(mm({ all: [P(FEVER), P(TEMP), P(DIA)] }, feverCtx({ observations: { [TEMP]: ob(38, '2026-12-06'), [DIA]: ob(80, '2026-12-06', 'mm[Hg]') } })), [true, [DIA, FEVER, TEMP].sort(), []]);
  assert.deepStrictEqual(mm({ all: [P(FEVER), P(A1C)] }, feverCtx()), [false, [], [A1C]], 'a false result reports what was not found');
  assert.deepStrictEqual(mm(NUL, mkctx()), [null, [], []], 'unknown reports nothing');
  assert.deepStrictEqual(mm({ op: 'age', minYears: 1 }, mkctx()), [true, [], []], 'age has no concept');

  // matched and missing never overlap: `recency` reads observations only, so a condition concept has "no record" there, yet it matched as a trigger
  r = run(feverCtx(), [mk('overlap', { ...reviewed, trigger: { anyOf: [FEVER], when: notRecent(FEVER, 5) }, form: { id: 'body-temperature', version: 1 } })], { forms: FORMS });
  assert.deepStrictEqual(r.suggestions.map(s => [s.matched, s.missing]), [[[FEVER], []]], 'a concept is never both matched and missing');
  // fail safe: a suggestion that ever fails its contract is dropped and explained, never returned
  const realValidate = R.validateSuggestion;
  try { R.validateSuggestion = () => ({ ok: false, errors: [{ path: '$.x', code: 'forced' }] }); r = suggest(feverCtx(), [R_FEVER], { forms: FORMS }); } finally { R.validateSuggestion = realValidate; }
  assert.deepStrictEqual(r.suggestions, []); assert.deepStrictEqual(r.skipped.map(s => [s.code, s.message]), [['invalid-suggestion', '$.x forced']]);
  assert.strictEqual(R.validateSuggestion, realValidate, 'the validator was restored');

  // 12. suppression by "form completed" works through the relationship's own `when`
  const withQr = (status, authored, formId = 'urn:vcf:questionnaire:body-temperature|1') => { const b = bundle('fever-no-temperature.json'); b.entry.push({ resource: { resourceType: 'QuestionnaireResponse', id: 'qr1', status, questionnaire: formId, authored, subject: { reference: 'Patient/pt-fever-a' } } }); return b; };
  const go = b => suggestForBundle(b, [R_FEVER], { asOf: ASOF, forms: FORMS });
  r = go(withQr('completed', '2026-12-06T10:00:00Z')); assert.deepStrictEqual(r.suggestions, [], 'completed yesterday: suppressed'); assert.strictEqual(r.suppressed.length, 1);
  assert.deepStrictEqual(r.suppressed[0].trace.map(t => [t.op, t.result]), [['absent', true], ['form-completed', true]]);
  assert.strictEqual(r.status, 'ok', 'suppressed is not insufficient');
  assert.strictEqual(go(withQr('in-progress', '2026-12-06T10:00:00Z')).suggestions.length, 1, 'in progress does not suppress');
  assert.strictEqual(go(withQr('completed', '2026-12-01T10:00:00Z')).suggestions.length, 1, 'completed long ago does not suppress');
  assert.strictEqual(go(withQr('completed', '2026-12-06T10:00:00Z', 'urn:vcf:questionnaire:hba1c|1')).suggestions.length, 1, 'another form does not suppress');
  assert.strictEqual(go(withQr('entered-in-error', '2026-12-06T10:00:00Z')).suggestions.length, 1, 'entered-in-error does not suppress');
  assert.strictEqual(go(withQr('completed', '2026-12-06T10:00:00Z', 'http://example.org/Questionnaire/other')).suggestions.length, 1, 'a foreign questionnaire does not suppress');
  const noSup = mk('fever-no-window', { ...reviewed, trigger: { anyOf: [FEVER] }, form: { id: 'body-temperature', version: 1 } });
  assert.strictEqual(suggestForBundle(withQr('completed', '2026-12-06T10:00:00Z'), [noSup], { asOf: ASOF, forms: FORMS }).suggestions.length, 1, 'no implicit suppression: it must be written in `when` (F-028)');

  // 13. text: plain wording, long lists are cut, demo label first
  const codes = Array.from({ length: 7 }, (_, i) => `${SN}|${1000001 + i}`);
  r = run(mkctx({ triggers: codes }), [mk('many', { ...reviewed, trigger: { anyOf: codes }, form: { id: 'body-temperature' } })], { forms: FORMS });
  assert.strictEqual(r.suggestions[0].text, 'Recorded: 1000001, 1000002, 1000003, 1000004, 1000005 and 2 more. Consider the form "body-temperature" (available).');
  r = run(mkctx({ triggers: [FEVER] }), [mkS('d1', 'proposed')], { forms: FORMS, demo: true });
  assert.strictEqual(r.suggestions[0].text, 'DEMO (relationship not reviewed): Recorded: Fever. Consider the form "body-temperature" (available).');
  for (const s of [...fixtureResult['fever-no-temperature'].suggestions, ...fixtureResult['dm2-htn'].suggestions]) assert.ok(/Consider the form ".+" \(available\)\.$/.test(s.text), s.text);

  // 14. inputs are never mutated
  const ctxF = deepFreeze(feverCtx({ observations: { [TEMP]: ob(38, '2026-12-06') } }));
  run(ctxF, deepFreeze(clone2(RELS)), { forms: deepFreeze(clone2(FORMS)), demo: true }); evaluateWhen(deepFreeze(clone2(R_FEVER.trigger.when)), ctxF);
  // the evidence in a suggestion is a copy
  const relX = clone2(R_FEVER); const sx = run(feverCtx(), [relX], { forms: FORMS }).suggestions[0]; sx.evidence[0].ref = 'changed'; assert.strictEqual(relX.evidence[0].ref, 'synthetic test evidence');

  console.log(`src/runtime/suggest.js selftest: ok (${cases.length} leaf cases, ${logic.length} logic cases, 6 fixtures, ${bad.length} invalid relationships refused)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

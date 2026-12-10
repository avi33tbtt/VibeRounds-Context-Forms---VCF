// VENDORED FILE. DO NOT EDIT BY HAND.
// Source repo: https://github.com/avi33tbtt/VibeRounds-Clinical-Connectome-VCC-FHIR
// Source path: src/connectome/when.js
// Source commit: d9bc11c57b0fa166d88bb6b63dfa3506121a67f8
// Source sha256: ed7bc8741b9aa667e82d326f80ef087d522e3931bd68ccd98d052d186b77ae17
// Its own --selftest needs VCC fixtures and is not run here. Prototype, synthetic data only. See vendor/PROVENANCE.json.
// ---- end of vendored header ----
'use strict';
// S5.09c1: the optional `when` on a `signals` relation (decision D-10). Pure, no dependencies, no clock.
//   checkWhen(x, at, bad)    calls bad(path, message) for each problem; nothing returned
//   evaluateWhen(when, ctx)  { value: true | false | null, trace }; null is unknown and is never guessed (S5.09c2)
//     ctx = { asOf, observations: { "<system>|<code>": { date } }, responses: [{ formId, completed, authored }] }
//     The latest observation per concept; `completed` = response status completed or amended; no clock, `asOf` is given.
//     Leaf meaning and Kleene logic as VCF (docs/CONTRACTS.md, DECISIONS.md F-029; src/runtime/suggest.js).
// The grammar is the Marketplace one (Market scripts/relation-schema.js, S5.09b), which restates VCF's closed `when` grammar: DATA, never code.
// Combinators all, any, not (exactly one key); leaves recency and form-completed only. The selftest pins the rules so a change in one place is noticed.
// Self-test:  node src/connectome/when.js --selftest

const SYSTEMS = ['http://snomed.info/sct', 'http://loinc.org', 'http://www.nlm.nih.gov/research/umls/rxnorm'];
const LIMITS = { depth: 4, nodes: 20, children: 10, days: 3650 };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkWhen(x, at, bad, depth = 1, counter = { n: 0 }) {
  if (++counter.n === LIMITS.nodes + 1) bad(at, `a condition may have at most ${LIMITS.nodes} parts`);
  if (!isObj(x)) return bad(at, 'a condition must be an object (structured data, not text or code)');
  if (depth > LIMITS.depth) return bad(at, `conditions may nest at most ${LIMITS.depth} levels`);
  const keys = Object.keys(x);
  const days = (v, k) => { if (!Number.isInteger(v) || v < 1 || v > LIMITS.days) bad(`${at}.${k}`, `must be a whole number of days, 1 to ${LIMITS.days}`); };
  const only = allowed => { for (const k of keys) if (!allowed.includes(k)) bad(`${at}.${k}`, 'is not allowed here'); for (const k of allowed) if (!(k in x)) bad(`${at}.${k}`, 'is required'); };
  if ('op' in x) {
    if (x.op === 'recency') {
      only(['op', 'concept', 'state', 'days']);
      const m = typeof x.concept === 'string' && x.concept.split('|');
      if (!m || m.length !== 2 || !SYSTEMS.includes(m[0]) || !/^[^\s|]{1,64}$/.test(m[1])) bad(`${at}.concept`, 'must be "<SNOMED CT, LOINC or RxNorm system URI>|<code>"');
      if (!['within', 'older-than'].includes(x.state)) bad(`${at}.state`, 'must be within or older-than');
      days(x.days, 'days');
    } else if (x.op === 'form-completed') {
      only(['op', 'formId', 'withinDays']);
      if (typeof x.formId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(x.formId)) bad(`${at}.formId`, 'must be a form id (lower-case words and hyphens)');
      days(x.withinDays, 'withinDays');
    } else bad(`${at}.op`, 'must be recency or form-completed');
    return;
  }
  const comb = ['all', 'any', 'not'].filter(k => k in x);
  if (keys.length !== 1 || comb.length !== 1) return bad(at, 'a condition has either "op" (recency, form-completed) or exactly one of: all, any, not');
  if (comb[0] === 'not') return checkWhen(x.not, `${at}.not`, bad, depth + 1, counter);
  const list = x[comb[0]];
  if (!Array.isArray(list) || !list.length || list.length > LIMITS.children) return bad(`${at}.${comb[0]}`, `must be a list of 1 to ${LIMITS.children} conditions`);
  list.forEach((c, i) => checkWhen(c, `${at}.${comb[0]}[${i}]`, bad, depth + 1, counter));
}

// ---- evaluation (S5.09c2) ---------------------------------------------------------------------------------------------
const DAY = 86400000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
// ms since epoch for a FHIR date or dateTime, or null if it is not a valid one
function toMs(s) {
  if (typeof s !== 'string') return null;
  const m = DATE.exec(s) || DATETIME.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  const v = DATE.test(s) ? t.getTime() : Date.parse(s);
  return Number.isFinite(v) ? v : null;
}

function evalLeaf(x, env, trace) {
  let v = null, detail;
  // whole UTC calendar days from `s` to the evaluation date; null if either is unusable
  const daysAgo = s => { const ms = toMs(s); return env.asOfDay === null || ms === null ? null : env.asOfDay - Math.floor(ms / DAY); };
  if (x.op === 'recency') {   // observations only
    const o = Object.prototype.hasOwnProperty.call(env.observations, x.concept) ? env.observations[x.concept] : null;
    const d = isObj(o) ? daysAgo(o.date) : null;
    if (!isObj(o)) { v = false; detail = 'no record on file'; }
    else if (env.asOfDay === null) detail = 'no evaluation date was given';
    else if (d === null) detail = 'latest record has no valid date';
    else if (d < 0) detail = 'latest record is dated after the evaluation date';
    else { v = x.state === 'within' ? d <= x.days : d > x.days; detail = `latest record ${d} day(s) before the evaluation date`; }
  } else {                    // form-completed
    const rs = env.responses.filter(r => isObj(r) && r.formId === x.formId && r.completed === true);
    let best = null, why = null;
    for (const r of rs) {
      const d = daysAgo(r.authored);
      if (d === null) why = env.asOfDay === null ? 'no evaluation date was given' : 'a completed response has no usable date';
      else if (d < 0) why = 'a completed response is dated after the evaluation date';
      else if (d <= x.withinDays && (best === null || d < best)) best = d;
    }
    if (best !== null) { v = true; detail = `completed ${best} day(s) before the evaluation date`; }
    else if (why) detail = why;
    else { v = false; detail = rs.length ? 'completed responses are all older than the window' : 'no completed response for this form'; }
  }
  trace.push({ op: x.op, ...(x.op === 'recency' ? { concept: x.concept } : { formId: x.formId }), result: v, detail });
  return v;
}
function evalNode(x, env, trace) {
  if ('op' in x) return evalLeaf(x, env, trace);
  if ('not' in x) { const c = evalNode(x.not, env, trace); return c === null ? null : !c; }
  const all = 'all' in x;
  const kids = (all ? x.all : x.any).map(k => evalNode(k, env, trace));   // no short-circuit: the trace is complete
  const decides = !all;                                                    // all is settled by a false, any by a true
  return kids.includes(decides) ? decides : kids.includes(null) ? null : !decides;
}
function evaluateWhen(when, ctx) {
  const errors = [];
  checkWhen(when, 'when', (p, m) => errors.push(`${p}: ${m}`));
  if (errors.length) throw new TypeError('invalid when: ' + errors.slice(0, 3).join(' | '));
  // missing data must not read as "no record"
  if (!isObj(ctx) || !isObj(ctx.observations) || !Array.isArray(ctx.responses)) throw new TypeError('context needs observations (object) and responses (list)');
  const ms = toMs(ctx.asOf);
  const env = { asOfDay: ms === null ? null : Math.floor(ms / DAY), observations: ctx.observations, responses: ctx.responses };
  const trace = [];
  return { value: evalNode(when, env, trace), trace };
}

module.exports = { checkWhen, evaluateWhen, LIMITS, SYSTEMS };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const L = 'http://loinc.org|8310-5';
  const run = w => { const e = []; checkWhen(w, 'when', (p, m) => e.push(`${p}: ${m}`)); return e.join(' | '); };
  // the two conditions held by VCF's relationships (fever 7 days, DM2 90 days) are accepted
  const f = d => ({ all: [{ not: { op: 'form-completed', formId: 'body-temperature', withinDays: d } }, { not: { op: 'recency', concept: L, state: 'within', days: d } }] });
  assert.strictEqual(run(f(7)), ''); assert.strictEqual(run(f(90)), '');
  assert.strictEqual(run({ any: [{ op: 'recency', concept: L, state: 'older-than', days: 3650 }] }), '');
  // pinned against Market scripts/relation-schema.js (same messages for the same faults)
  const bad = [
    ['recency(8310-5) > 7', /must be an object/], [{ op: 'recency', concept: L, state: 'within', days: 7, script: 'x' }, /script: is not allowed/],
    [{ op: 'present', concept: L }, /op: must be recency or form-completed/], [{ op: 'recency', concept: 'http://example.org|1', state: 'within', days: 7 }, /concept: must be/],
    [{ op: 'recency', concept: L, state: 'recent', days: 7 }, /state: must be within or older-than/], [{ op: 'recency', concept: L, state: 'within', days: 4000 }, /days: must be a whole number/],
    [{ op: 'form-completed', formId: 'Hba1c', withinDays: 7 }, /formId: must be a form id/], [{ op: 'form-completed', formId: 'x', withinDays: 1.5 }, /withinDays: must be a whole number/],
    [{ all: [], any: [] }, /exactly one of/], [{ all: [] }, /list of 1 to 10/], [{ op: 'recency', all: [] }, /is not allowed here/]];
  for (const [w, re] of bad) assert.match(run(w), re, JSON.stringify(w));
  let deep = { op: 'form-completed', formId: 'x', withinDays: 1 }; for (let i = 0; i < 5; i++) deep = { not: deep };
  assert.match(run(deep), /nest at most 4/);
  assert.match(run({ all: Array.from({ length: 10 }, () => ({ all: Array.from({ length: 3 }, () => ({ op: 'form-completed', formId: 'x', withinDays: 1 })) })) }), /at most 20 parts/);
  // evaluation: the recency and form-completed cases of VCF's selftest (src/runtime/suggest.js), same evaluation date
  const T = 'http://loinc.org|8310-5', BT = 'body-temperature';
  const ctx = (o = {}) => ({ asOf: '2026-12-07', observations: {}, responses: [], ...o });
  const ob = date => ctx({ observations: { [T]: { date } } });
  const qr = (authored, formId = BT, completed = true) => ({ formId, completed, authored });
  const rec = (state, days) => ({ op: 'recency', concept: T, state, days });
  const done = withinDays => ({ op: 'form-completed', formId: BT, withinDays });
  const cases = [
    ...[['2026-12-06T14:30:00Z', 'within', 1, true], ['2026-12-06T14:30:00Z', 'older-than', 1, false], ['2026-12-05', 'within', 1, false], ['2026-12-05', 'older-than', 1, true],
      ['2026-12-05', 'within', 2, true], ['2026-12-05', 'older-than', 2, false], ['2026-12-07', 'within', 1, true], ['2026-12-07T23:59:00Z', 'older-than', 1, false],
      ['2026-12-06T23:30:00-05:00', 'within', 1, true], ['2026-12-06T23:30:00-05:00', 'older-than', 1, false]].map(([d, s, n, want]) => [rec(s, n), ob(d), want]),
    [rec('within', 5), ctx(), false], [rec('older-than', 5), ctx(), false], [rec('within', 5), ctx({ asOf: null }), false],
    [rec('within', 5), { ...ob('2026-12-06'), asOf: null }, null], [rec('within', 5), ob(null), null], [rec('within', 5), ob('yesterday'), null],
    [rec('within', 5), ob('2026-12-09'), null], [rec('within', 1), { ...ob('2026-12-06'), asOf: '2026-12-07T10:00:00Z' }, true],
    [done(1), ctx({ responses: [qr('2026-12-06T10:00:00Z')] }), true], [done(1), ctx({ responses: [qr('2026-12-05')] }), false], [done(2), ctx({ responses: [qr('2026-12-05')] }), true],
    [done(5), ctx({ responses: [qr('2026-12-06', BT, false)] }), false], [done(5), ctx({ responses: [qr('2026-12-06', 'hba1c')] }), false],
    [done(5), ctx(), false], [done(5), ctx({ asOf: null }), false], [done(5), ctx({ responses: [qr(null)] }), null],
    [done(5), ctx({ responses: [qr(null), qr('2026-12-06')] }), true], [done(5), ctx({ responses: [qr('2026-12-10')] }), null],
    [done(5), ctx({ asOf: null, responses: [qr('2026-12-06')] }), null]];
  cases.forEach(([w, c, want], i) => assert.strictEqual(evaluateWhen(w, c).value, want, `case ${i}: ${JSON.stringify([w, c])}`));
  // Kleene logic
  const Y = rec('within', 5), N = rec('older-than', 5), U = done(5), k = { ...ob('2026-12-06'), responses: [qr(null)] };
  const logic = [[{ all: [Y, Y] }, true], [{ all: [Y, U] }, null], [{ all: [N, U] }, false], [{ all: [Y, N] }, false], [{ any: [Y, U] }, true], [{ any: [N, U] }, null],
    [{ any: [N, N] }, false], [{ not: Y }, false], [{ not: N }, true], [{ not: U }, null], [{ all: [{ any: [N, { not: U }] }, Y] }, null]];
  for (const [w, want] of logic) assert.strictEqual(evaluateWhen(w, k).value, want, JSON.stringify(w));
  assert.strictEqual(evaluateWhen({ all: [N, U] }, k).trace.length, 2);
  assert.throws(() => evaluateWhen({ op: 'present', concept: T }, ctx()), /invalid when/);
  assert.throws(() => evaluateWhen(Y, { asOf: '2026-12-07' }), /context needs/);
  console.log(`src/connectome/when.js selftest: ok (3 accepted, ${bad.length + 2} refused, ${cases.length + logic.length} evaluated)`);
}

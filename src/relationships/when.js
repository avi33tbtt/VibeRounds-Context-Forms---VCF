'use strict';
// VCF `when` grammar validator (T-013). Pure, no dependencies except ../forms/schema.js. No clock, no randomness.
//   validateWhen(x)  ->  { ok, errors: [{ code, path, message }] }     x is the value of a relationship's trigger.when
//   conceptsOf(x)    ->  sorted list of concept ids a condition uses   (for the runtime's matched / missing report, T-062)
//   formsOf(x)       ->  sorted list of form ids a condition uses
// A condition is DATA from a closed grammar, never code. Leaves: present, absent, value, age, recency, form-completed.
// Combinators: all, any, not. Anything else (strings, "expr", "script", functions, ...) is refused with `free-form-expression`.
// Adapted from VCC-FHIR src/signals/rule-schema.js (not vendored: it depends on VCC's helper kit). `form-completed` is new in VCF.
// Evaluation semantics belong to the runtime (T-062); this file only says what is well-formed. They are written in docs/CONTRACTS.md.
// Self-test:  node src/relationships/when.js --selftest
const S = require('../forms/schema');
const { collector, done, shape, str, oneOf, isObj, isStr } = S.kit;

const CMP = ['lt', 'lte', 'gt', 'gte', 'eq', 'ne'];
const RECENCY_STATES = ['within', 'older-than'];
const LEAF_OPS = ['present', 'absent', 'value', 'age', 'recency', 'form-completed'];
const COMBINATORS = ['all', 'any', 'not'];
const LIMITS = { depth: 4, nodes: 20, children: 10, days: 3650, age: 130 };
const FORBIDDEN_KEYS = ['expr', 'expression', 'code', 'script', 'js', 'eval', 'function', 'fn', 'sql', 'jsonlogic', 'cql', 'fhirpath', 'regex', 'lambda'];

function conceptRef(c, v, path, { systems } = {}) {
  const p = S.parseConceptId(v);
  if (!p) return c.add('bad-concept-id', path, 'must be "<system URI>|<code>" with a known system');
  if (systems && !systems.includes(p.system)) return c.add('wrong-concept-system', path, `must use system: ${systems.join(' or ')}`);
  return true;
}
function num(c, v, path, { min, max, int = true, what }) {
  if (typeof v !== 'number' || !Number.isFinite(v) || (int && !Number.isInteger(v)) || v < min || v > max) return c.add('bad-value', path, `${what || 'value'} must be ${int ? 'an integer' : 'a number'} from ${min} to ${max}`);
  return true;
}

function check(c, x, path, depth, counter) {
  counter.n++;
  if (counter.n === LIMITS.nodes + 1) c.add('condition-too-large', path, `a condition may have at most ${LIMITS.nodes} parts`);
  if (typeof x === 'string' || typeof x === 'function') return c.add('free-form-expression', path, 'conditions are structured data, not text or code');
  if (!isObj(x)) return c.add('not-object', path, 'a condition must be an object');
  const bad = Object.keys(x).filter(k => FORBIDDEN_KEYS.includes(k.toLowerCase()));
  if (bad.length) return c.add('free-form-expression', `${path}.${bad[0]}`, `"${bad[0]}" suggests free-form code, which is not allowed`);
  if (depth > LIMITS.depth) return c.add('condition-too-deep', path, `conditions may nest at most ${LIMITS.depth} levels`);

  const keys = Object.keys(x);
  if ('op' in x) {
    if (!oneOf(c, x.op, LEAF_OPS, `${path}.op`, 'unknown-op')) return;
    const L = (req, opt = []) => shape(c, x, path, ['op', ...req], opt);
    switch (x.op) {
      case 'present': case 'absent':
        if (L(['concept'])) conceptRef(c, x.concept, `${path}.concept`);
        break;
      case 'value':
        if (L(['concept', 'cmp', 'value', 'unit'])) {
          conceptRef(c, x.concept, `${path}.concept`, { systems: [S.SYSTEMS.loinc] });
          oneOf(c, x.cmp, CMP, `${path}.cmp`, 'bad-value');
          num(c, x.value, `${path}.value`, { min: -1e9, max: 1e9, int: false, what: 'value' });
          str(c, x.unit, `${path}.unit`, { max: 40, what: 'unit' });
        }
        break;
      case 'age':
        if (L([], ['minYears', 'maxYears'])) {
          if (!('minYears' in x) && !('maxYears' in x)) c.add('missing-field', path, 'age needs minYears and/or maxYears');
          for (const k of ['minYears', 'maxYears']) if (k in x) num(c, x[k], `${path}.${k}`, { min: 0, max: LIMITS.age, what: k });
          if (Number.isInteger(x.minYears) && Number.isInteger(x.maxYears) && x.minYears > x.maxYears) c.add('bad-value', path, 'minYears cannot exceed maxYears');
        }
        break;
      case 'recency':
        if (L(['concept', 'state', 'days'])) {
          conceptRef(c, x.concept, `${path}.concept`);
          oneOf(c, x.state, RECENCY_STATES, `${path}.state`, 'bad-value');
          num(c, x.days, `${path}.days`, { min: 1, max: LIMITS.days, what: 'days' });
        }
        break;
      case 'form-completed':   // a QuestionnaireResponse for this form was completed within the window (suppresses duplicate suggestions)
        if (L(['formId', 'withinDays'])) {
          str(c, x.formId, `${path}.formId`, { max: 64, re: S.RE.slug, reCode: 'bad-id', what: 'formId' });
          num(c, x.withinDays, `${path}.withinDays`, { min: 1, max: LIMITS.days, what: 'withinDays' });
        }
        break;
    }
    return;
  }
  const comb = keys.filter(k => COMBINATORS.includes(k));
  if (comb.length !== 1 || keys.length !== 1) {
    c.add(keys.length && !comb.length ? 'unknown-property' : 'bad-value', path, `a condition has either "op" (${LEAF_OPS.join(', ')}) or exactly one of: ${COMBINATORS.join(', ')}`);
    return;
  }
  const k = comb[0], v = x[k];
  if (k === 'not') return check(c, v, `${path}.not`, depth + 1, counter);
  if (!Array.isArray(v) || v.length < 1 || v.length > LIMITS.children) return c.add('bad-value', `${path}.${k}`, `${k} needs 1 to ${LIMITS.children} conditions`);
  v.forEach((child, i) => check(c, child, `${path}.${k}[${i}]`, depth + 1, counter));
}

function validateWhen(x) {
  const c = collector();
  check(c, x, '$', 1, { n: 0 });
  return done(c);
}

function collect(cond, key, out) {
  if (!isObj(cond)) return out;
  if (isStr(cond[key])) out.add(cond[key]);
  if (cond.not) collect(cond.not, key, out);
  for (const k of ['all', 'any']) if (Array.isArray(cond[k])) cond[k].forEach(ch => collect(ch, key, out));
  return out;
}
const conceptsOf = cond => [...collect(cond, 'concept', new Set())].sort();
const formsOf = cond => [...collect(cond, 'formId', new Set())].sort();

module.exports = { CMP, RECENCY_STATES, LEAF_OPS, COMBINATORS, LIMITS, FORBIDDEN_KEYS, validateWhen, conceptsOf, formsOf };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const T = 'http://loinc.org|8310-5', A1C = 'http://loinc.org|4548-4', DM2 = 'http://snomed.info/sct|44054006', FORM = 'body-temperature';
  const leaves = [
    { op: 'present', concept: DM2 }, { op: 'absent', concept: T },
    { op: 'value', concept: A1C, cmp: 'gt', value: 9, unit: '%' },
    { op: 'age', minYears: 18 }, { op: 'age', minYears: 18, maxYears: 65 }, { op: 'age', maxYears: 12 },
    { op: 'recency', concept: T, state: 'within', days: 1 }, { op: 'recency', concept: A1C, state: 'older-than', days: 90 },
    { op: 'form-completed', formId: FORM, withinDays: 1 }
  ];
  const clone = x => JSON.parse(JSON.stringify(x));
  const deep = n => { let x = { op: 'present', concept: DM2 }; for (let i = 1; i < n; i++) x = { not: x }; return x; };
  const wide = n => ({ all: Array.from({ length: n }, () => ({ all: [leaves[0], leaves[1], leaves[3]] })) });

  // 1. good conditions are accepted
  for (const l of leaves) assert.deepStrictEqual(validateWhen(l).errors, [], 'leaf ' + JSON.stringify(l));
  const combos = [
    { all: leaves.slice(0, 2) }, { any: leaves.slice(0, 2) }, { not: leaves[0] },
    { all: [{ any: [leaves[0], { not: leaves[1] }] }, leaves[2]] },
    { all: [{ op: 'present', concept: 'http://hl7.org/fhir/sid/icd-10|R50.9' }, { not: { op: 'form-completed', formId: FORM, withinDays: 1 } }] },
    deep(4), { all: Array.from({ length: 10 }, () => leaves[0]) }
  ];
  for (const x of combos) assert.deepStrictEqual(validateWhen(x).errors, [], 'combinator ' + JSON.stringify(x));

  // 2. bad conditions: each is refused with the named code
  const bad = [
    ['string expression', 'labs.hba1c > 9 && age >= 18', 'free-form-expression'],
    ['empty string', '', 'free-form-expression'],
    ['function', () => true, 'free-form-expression'],
    ['"expr" key', { expr: 'a > 1' }, 'free-form-expression'],
    ['"script" key on a leaf', { op: 'present', concept: DM2, script: 'alert(1)' }, 'free-form-expression'],
    ['"jsonLogic" key (any case)', { jsonLogic: { '>': [1, 0] } }, 'free-form-expression'],
    ['"FHIRPath" key (any case)', { op: 'present', concept: DM2, FHIRPath: 'Condition.exists()' }, 'free-form-expression'],
    ['"cql" key', { cql: 'define x: true' }, 'free-form-expression'],
    ['"sql" key', { all: [{ sql: 'select 1' }] }, 'free-form-expression'],
    ['nested string', { all: ['present(HbA1c)'] }, 'free-form-expression'],
    ['string under not', { not: 'absent(T)' }, 'free-form-expression'],
    ['array at top level', [leaves[0]], 'not-object'],
    ['null', null, 'not-object'],
    ['number', 5, 'not-object'],
    ['unknown operator', { op: 'regex', concept: DM2 }, 'unknown-op'],
    ['unknown condition keys', { xor: [] }, 'unknown-property'],
    ['empty object', {}, 'bad-value'],
    ['leaf with extra property', { op: 'present', concept: DM2, weight: 2 }, 'unknown-field'],
    ['two combinators in one object', { all: [leaves[0]], any: [leaves[1]] }, 'bad-value'],
    ['op plus combinator', { op: 'present', concept: DM2, all: [leaves[0]] }, 'unknown-field'],
    ['empty all list', { all: [] }, 'bad-value'],
    ['all is not a list', { all: leaves[0] }, 'bad-value'],
    ['eleven children', { any: Array.from({ length: 11 }, () => leaves[0]) }, 'bad-value'],
    ['condition nested too deep', deep(6), 'condition-too-deep'],
    ['condition has too many parts', wide(8), 'condition-too-large'],
    ['value comparison on a SNOMED concept', { op: 'value', concept: DM2, cmp: 'gt', value: 1, unit: '%' }, 'wrong-concept-system'],
    ['value comparison without unit', { op: 'value', concept: A1C, cmp: 'gt', value: 9 }, 'missing-field'],
    ['value comparison with text value', { op: 'value', concept: A1C, cmp: 'gt', value: '9', unit: '%' }, 'bad-value'],
    ['value comparison with NaN', { op: 'value', concept: A1C, cmp: 'gt', value: NaN, unit: '%' }, 'bad-value'],
    ['unknown comparison operator', { op: 'value', concept: A1C, cmp: '>', value: 9, unit: '%' }, 'bad-value'],
    ['age with no bounds', { op: 'age' }, 'missing-field'],
    ['age with min above max', { op: 'age', minYears: 80, maxYears: 20 }, 'bad-value'],
    ['age with a negative bound', { op: 'age', minYears: -1 }, 'bad-value'],
    ['age with a fractional bound', { op: 'age', minYears: 1.5 }, 'bad-value'],
    ['recency with zero days', { op: 'recency', concept: A1C, state: 'within', days: 0 }, 'bad-value'],
    ['recency with unknown state', { op: 'recency', concept: A1C, state: 'recent', days: 30 }, 'bad-value'],
    ['recency over the day limit', { op: 'recency', concept: A1C, state: 'within', days: 4000 }, 'bad-value'],
    ['concept id without a system', { op: 'present', concept: '4548-4' }, 'bad-concept-id'],
    ['concept id with unknown system', { op: 'absent', concept: 'http://example.org|1' }, 'bad-concept-id'],
    ['present without concept', { op: 'present' }, 'missing-field'],
    ['form-completed without window', { op: 'form-completed', formId: FORM }, 'missing-field'],
    ['form-completed with bad form id', { op: 'form-completed', formId: 'Body Temp', withinDays: 1 }, 'bad-id'],
    ['form-completed with zero days', { op: 'form-completed', formId: FORM, withinDays: 0 }, 'bad-value'],
    ['form-completed with text days', { op: 'form-completed', formId: FORM, withinDays: '1' }, 'bad-value'],
    ['form-completed with a concept key', { op: 'form-completed', formId: FORM, withinDays: 1, concept: T }, 'unknown-field'],
    ['own "__proto__" key', JSON.parse('{"__proto__": {"op": "present"}}'), 'unknown-property']
  ];
  const names = new Set();
  for (const [name, x, code] of bad) {
    assert.ok(!names.has(name), 'duplicate case name: ' + name); names.add(name);
    const r = validateWhen(x);
    assert.strictEqual(r.ok, false, `${name}: must be refused`);
    assert.ok(r.errors.some(e => e.code === code), `${name}: expected "${code}", got ${r.errors.map(e => e.code).join(', ')}`);
  }
  assert.ok(bad.length >= 10);

  // 3. every key in FORBIDDEN_KEYS is refused on a leaf and on a combinator, in lower and upper case
  for (const k of FORBIDDEN_KEYS) for (const key of [k, k.toUpperCase()]) {
    assert.ok(validateWhen({ op: 'present', concept: DM2, [key]: 'x' }).errors.some(e => e.code === 'free-form-expression'), 'forbidden on leaf: ' + key);
    assert.ok(validateWhen({ [key]: [leaves[0]] }).errors.some(e => e.code === 'free-form-expression'), 'forbidden on top: ' + key);
  }

  // 4. the input is never mutated, and paths point at the bad part
  const input = { all: [leaves[0], { op: 'value', concept: DM2, cmp: 'gt', value: 1, unit: '%' }] }, before = JSON.stringify(input);
  const r = validateWhen(input);
  assert.strictEqual(JSON.stringify(input), before);
  assert.ok(r.errors.some(e => e.path === '$.all[1].concept' && e.code === 'wrong-concept-system'), JSON.stringify(r.errors));

  // 5. helpers
  const c = { all: [{ op: 'present', concept: DM2 }, { not: { op: 'recency', concept: T, state: 'within', days: 1 } }, { any: [{ op: 'form-completed', formId: FORM, withinDays: 3 }, { op: 'age', minYears: 1 }] }] };
  assert.deepStrictEqual(conceptsOf(c), [T, DM2].sort());
  assert.deepStrictEqual(formsOf(c), [FORM]);
  assert.deepStrictEqual(conceptsOf({ op: 'age', minYears: 1 }), []);

  // 6. wired into the relationship contract: a relationship with a free-form `when` is refused by default
  const R = require('./schema'), fs = require('fs'), path = require('path');
  const rel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'examples', 'relationship.json'), 'utf8'));
  const withWhen = w => S.seal({ ...clone(rel), trigger: { ...clone(rel.trigger), when: w } });
  assert.deepStrictEqual(R.validateRelationship(withWhen({ all: [{ op: 'absent', concept: T }, { not: { op: 'form-completed', formId: FORM, withinDays: 1 } }] })).errors, []);
  const refused = R.validateRelationship(withWhen('age > 5'));
  assert.ok(refused.errors.some(e => e.code === 'free-form-expression' && e.path === '$.trigger.when'), JSON.stringify(refused.errors));
  const nested = R.validateRelationship(withWhen({ all: [{ op: 'present', concept: DM2, script: 'x' }] }));
  assert.ok(nested.errors.some(e => e.code === 'free-form-expression' && e.path === '$.trigger.when.all[0].script'), JSON.stringify(nested.errors));

  console.log(`src/relationships/when.js selftest: ok (${bad.length} bad conditions refused, ${FORBIDDEN_KEYS.length * 4} forbidden-key checks)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

'use strict';
// Self-test for the form renderer (T-036, F-009). The renderer itself is ui/renderer.js: it is one file that the browser loads as it is,
// so its tests live here, outside the file that ships.
//   node src/render/render-check.js --selftest
// What this proves, without a browser: the subset guard, deterministic and escaped HTML, enableWhen semantics, building a
// QuestionnaireResponse from raw answers, a structural response validator that refuses >= 20 named bad responses, the hand-off to the
// runtime (a built response is read by resolveContext as a completed form), the generated preview page is current, and the renderer
// has no network code. What it cannot prove is how the DOM wiring behaves in a browser (that is checked separately, see the PLAN log).
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');

function selftest() {
  const assert = require('assert');
  const R = require('../../ui/renderer.js');
  const { validateFormDeep } = require('../forms/questionnaire');
  const { resolveContext } = require('../runtime/context');
  const { checkBundle } = require('../runtime/bundle-check');
  const preview = require('../../scripts/build-preview');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const clone = x => JSON.parse(JSON.stringify(x));
  const deepFreeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
  const AT = '2026-12-07T10:00:00Z', ASOF = read('fixtures/bundles/manifest.json').asOf;

  const starters = ['body-temperature', 'hba1c', 'blood-pressure'].map(id => read(`forms/drafts/${id}.json`));
  const fixtures = ['body-temperature', 'hba1c', 'blood-pressure', 'test-all-types'].map(n => read(`fixtures/questionnaires/${n}.json`));
  const ALL = [...starters.map(f => f.questionnaire), ...fixtures];
  const ALLTYPES = fixtures[3];
  const codes = (r) => r.errors.map(e => e.code);

  // a valid raw answer set for any form: one sensible value per answerable item (choice: first option)
  const sampleRaw = q => {
    const raw = {};
    (function walk(items) {
      for (const it of items) {
        if (it.type === 'group') walk(it.item || []);
        else if (it.type === 'display') continue;
        else raw[it.linkId] = { boolean: 'true', decimal: '38.5', integer: '3', date: '2026-12-01', dateTime: '2026-12-01T09:30', string: 'abc', text: 'abc def', quantity: '2.5' }[it.type] || (it.answerOption[0].valueCoding.system || '') + '|' + it.answerOption[0].valueCoding.code;
      }
    })(q.item);
    return raw;
  };
  const OFF = { utcOffset: '+05:45', authored: AT };
  const build = (q, raw, o) => R.buildResponse(q, raw, { ...OFF, ...o });

  // 1. the subset guard: every real form passes it and the project validator; bad ones are refused with a named code
  for (const q of ALL) { R.checkSubset(q); }
  for (const f of starters) assert.strictEqual(validateFormDeep(f).ok, true, 'starter forms are valid VCF forms');
  const q0 = starters[0].questionnaire;
  const mod = fn => { const q = clone(q0); fn(q); return q; };
  const badQ = {
    'not-a-questionnaire': 5, 'not-a-questionnaire ': { resourceType: 'Patient' },
    'no-canonical': mod(q => { delete q.version; }), 'no-items': mod(q => { delete q.item; }),
    'bad-item': mod(q => { delete q.item[0].linkId; }), 'duplicate-link-id': mod(q => { q.item.push(clone(q.item[0])); }),
    'unsupported-type': mod(q => { q.item[0].type = 'attachment'; }), 'unsupported-repeats': mod(q => { q.item[0].repeats = true; }),
    'unsupported-valueset': mod(q => { q.item[0].answerValueSet = 'http://example.org/vs'; }),
    'unsupported-expression': mod(q => { q.item[0].extension.push({ url: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-calculatedExpression', valueExpression: {} }); }),
    'bad-options': mod(q => { q.item[0].type = 'choice'; }), 'bad-options ': mod(q => { q.item[0].answerOption = [{ valueCoding: { code: 'x' } }]; }),
    'bad-enable-when': mod(q => { q.item[0].enableWhen = [{ question: 'x', operator: 'contains', answerString: 'a' }]; }),
    'bad-enable-when ': mod(q => { q.item[0].enableWhen = [{ question: 'x', operator: '=', answerString: 'a', answerBoolean: true }]; }),
    'bad-item ': mod(q => { q.item[0].item = [{ linkId: 'c', type: 'string' }]; })
  };
  for (const [k, q] of Object.entries(badQ)) {
    assert.throws(() => R.checkSubset(q), e => e.name === 'RendererError' && e.code === k.trim(), `checkSubset refuses ${k.trim()}`);
    assert.throws(() => R.renderHtml(q), e => e.name === 'RendererError', `renderHtml refuses ${k.trim()}`);
  }
  assert.ok(Object.keys(badQ).length >= 14, 'at least 14 named bad questionnaires refused');

  // 2. HTML: every item present, banner, escaped, deterministic, input never mutated
  for (const q of ALL) {
    const frozen = deepFreeze(clone(q)), html = R.renderHtml(frozen);
    assert.strictEqual(html, R.renderHtml(clone(q)), 'same input, same HTML');
    assert.ok(html.includes(R.BANNER), 'prototype banner shown');
    const walk = items => items.forEach(it => {
      assert.ok(html.includes(`data-link-id="${it.linkId}"`), `${q.name || q.url}: ${it.linkId} is rendered`);
      if (it.type !== 'group' && it.type !== 'display') {
        const id = /id="(vcf-\d+)" name="\1" data-control data-link-id="/.exec(html.slice(html.indexOf(`data-link-id="${it.linkId}"`) - 80));
        assert.ok(html.split(`data-control data-link-id="${it.linkId}"`).length === 2, 'exactly one control per answerable item');
        assert.ok(id, 'control has a matching id'); assert.ok(html.includes(`<label for="${id[1]}">`), 'label is tied to its control');
      }
      if (it.required === true) assert.ok(new RegExp(`data-link-id="${it.linkId}" data-type="[a-z]+" aria-required="true"`).test(html), 'required items say so to assistive tech');
      if (it.item) walk(it.item);
    });
    walk(q.item);
  }
  const tempHtml = R.renderHtml(q0);
  assert.ok(tempHtml.includes('<span class="vcf-unit">Cel</span>') && tempHtml.includes('type="number" step="any"') && tempHtml.includes('Draft form (synthetic)'));
  assert.ok(R.renderHtml(q0, { banner: false }).indexOf(R.BANNER) === -1, 'banner can be turned off (the preview page shows its own)');
  const bpHtml = R.renderHtml(starters[2].questionnaire);
  assert.ok(bpHtml.includes('<fieldset class="vcf-item vcf-group"') && bpHtml.includes('<legend>'), 'a group renders as a labelled fieldset');
  const allHtml = R.renderHtml(ALLTYPES);
  for (const needle of ['<textarea', 'type="date"', 'type="datetime-local"', 'step="1"', '<option value="true">Yes</option>', 'class="vcf-item vcf-display"']) assert.ok(allHtml.includes(needle), 'renders ' + needle);
  assert.ok(/data-link-id="follow-up"[^>]*hidden/.test(allHtml), 'an item whose enableWhen is not met starts hidden');
  // hostile text is escaped everywhere it can appear
  const evil = clone(q0); evil.title = '<script>alert(1)</script>'; evil.url = 'urn:vcf:questionnaire:"><img src=x onerror=alert(1)>'; evil.item[0].text = '"><b onmouseover=1>x</b>'; evil.item[0].linkId = 'a"b<c>&';
  const eh = R.renderHtml(evil);
  assert.ok(!/<script|<img|<b /i.test(eh), 'no injected tags: ' + eh.slice(0, 200));
  assert.ok(eh.includes('&lt;script&gt;') && eh.includes('data-link-id="a&quot;b&lt;c&gt;&amp;"'), 'special characters are escaped');
  const evilChoice = clone(ALLTYPES); evilChoice.item[0].item.find(i => i.linkId === 'pick').answerOption[0].valueCoding.display = '<i>x</i>';
  assert.ok(R.renderHtml(evilChoice).includes('&lt;i&gt;x&lt;/i&gt;'), 'option text is escaped');

  // 3. building and validating responses: every real form, and the exact Fever-demonstrator output is pinned
  for (const q of ALL) {
    const raw = sampleRaw(q), b = build(q, raw);
    assert.strictEqual(b.ok, true, `${q.name || q.url}: builds: ${JSON.stringify(b.errors)}`);
    assert.deepStrictEqual(R.validateResponse(q, b.response), { ok: true, errors: [] }, `${q.name || q.url}: response is structurally valid`);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(b.response)), b.response, 'plain JSON data');
    assert.deepStrictEqual(build(q, raw), b, 'same input, same response');
  }
  assert.deepStrictEqual(build(q0, { 'body-temperature': '38.5' }), { ok: true, errors: [], response: {
    resourceType: 'QuestionnaireResponse', questionnaire: 'urn:vcf:questionnaire:body-temperature|1', status: 'completed', authored: AT,
    item: [{ linkId: 'body-temperature', text: 'Body temperature', answer: [{ valueDecimal: 38.5 }] }] } });
  const bpq = starters[2].questionnaire, bpr = build(bpq, sampleRaw(bpq)).response;
  assert.strictEqual(bpr.item.length, 1); assert.ok(Array.isArray(bpr.item[0].item) && bpr.item[0].item.length === 2, 'group answers are nested under the group');
  const a1c = starters[1].questionnaire, a1r = build(a1c, sampleRaw(a1c)).response;
  assert.ok(a1r.item[0].answer[0].valueDecimal !== undefined || a1r.item[0].answer[0].valueQuantity !== undefined);
  // id and subject only when asked
  const withMeta = build(q0, { 'body-temperature': '37' }, { id: 'qr-1', subject: 'Patient/p1' }).response;
  assert.strictEqual(withMeta.id, 'qr-1'); assert.deepStrictEqual(withMeta.subject, { reference: 'Patient/p1' });
  assert.ok(!('id' in build(q0, { 'body-temperature': '37' }).response) && !('subject' in build(q0, { 'body-temperature': '37' }).response));
  // every type's answer shape
  const typed = build(ALLTYPES, sampleRaw(ALLTYPES)).response.item[0].item, by = Object.fromEntries(typed.map(i => [i.linkId, i.answer[0]]));
  assert.deepStrictEqual(by['has-diabetes'], { valueBoolean: true }); assert.deepStrictEqual(by.count, { valueInteger: 3 }); assert.deepStrictEqual(by.weight, { valueDecimal: 38.5 });
  assert.deepStrictEqual(by['seen-on'], { valueDate: '2026-12-01' }); assert.deepStrictEqual(by['seen-at'], { valueDateTime: '2026-12-01T09:30:00+05:45' });
  assert.deepStrictEqual(by.word, { valueString: 'abc' }); assert.deepStrictEqual(by.comment, { valueString: 'abc def' });
  assert.strictEqual(by.qty.valueQuantity.value, 2.5); assert.strictEqual(by.pick.valueCoding.code, 'TEST-OPT-A');
  assert.ok(by['follow-up'], 'follow-up is answered because pick = TEST-OPT-A enabled it');
  assert.ok(!typed.some(i => i.linkId === 'note'), 'display items are not part of a response');

  // 4. required, bad values, in-progress, bad options
  const temp = (v, o) => build(q0, { 'body-temperature': v }, o);
  assert.deepStrictEqual(codes(temp('')), ['required-missing']); assert.deepStrictEqual(codes(temp('   ')), ['required-missing']); assert.deepStrictEqual(codes(build(q0, {})), ['required-missing']);
  assert.strictEqual(temp('').response, null, 'no response is produced when there are errors');
  for (const v of ['abc', '1e999', '0x10', '--1', '1,5', '38.5.1', 'NaN', 'Infinity', '1 2']) assert.deepStrictEqual(codes(temp(v)), ['bad-value'], `"${v}" is not a decimal`);
  for (const v of ['38.5', ' 38.5 ', '-1', '+2', '.5', '5.', '1e2', '1E-2']) assert.strictEqual(temp(v).ok, true, `"${v}" is a decimal`);
  assert.strictEqual(temp('', { status: 'in-progress' }).ok, true, 'in-progress may leave a required item empty');
  assert.strictEqual(temp('', { status: 'in-progress' }).response.status, 'in-progress'); assert.deepStrictEqual(temp('', { status: 'in-progress' }).response.item, []);
  assert.deepStrictEqual(codes(temp('abc', { status: 'in-progress' })), ['bad-value'], 'but a wrong value is still an error');
  const one = (type, raw, extra = {}) => { const q = { resourceType: 'Questionnaire', url: 'urn:vcf:questionnaire:t', version: '1', item: [{ linkId: 'x', type, ...extra }] }; return build(q, { x: raw }); };
  for (const [t, v] of [['integer', '1.5'], ['integer', '1.0'], ['integer', '2.'], ['integer', '1e3'], ['integer', 'abc'], ['integer', '9007199254740993'], ['boolean', 'maybe'], ['date', '2026-02-30'], ['date', '2026-1-1'], ['date', '12/01/2026'], ['dateTime', '2026-12-01'], ['dateTime', '2026-12-01T25:00'], ['dateTime', '2026-13-01T10:00'], ['quantity', 'x']]) assert.deepStrictEqual(codes(one(t, v)), ['bad-value'], `${t} "${v}"`);
  for (const [t, v] of [['integer', '-4'], ['boolean', 'false'], ['date', '2024-02-29'], ['dateTime', '2026-12-01T09:30:15'], ['dateTime', '2026-12-01T09:30:15Z'], ['dateTime', '2026-12-01T09:30+01:00']]) assert.strictEqual(one(t, v).ok, true, `${t} "${v}"`);
  assert.strictEqual(one('date', '2025-02-29').ok, false, 'not a leap year');
  assert.deepStrictEqual(codes(build({ resourceType: 'Questionnaire', url: 'u:q', version: '1', item: [{ linkId: 'x', type: 'dateTime' }] }, { x: '2026-12-01T09:30' }, { authored: AT, utcOffset: undefined })), ['timezone-required'], 'a local dateTime without an offset is refused, never guessed');
  assert.deepStrictEqual(codes(build(ALLTYPES, { ...sampleRaw(ALLTYPES), pick: 'http://snomed.info/sct|NOPE' })), ['bad-value'], 'an unknown option is refused');
  assert.deepStrictEqual(codes(build(ALLTYPES, { ...sampleRaw(ALLTYPES), weight: '' })), ['required-missing']);
  assert.strictEqual(build(ALLTYPES, { ...sampleRaw(ALLTYPES), word: '', comment: '   ' }).ok, true, 'optional items may be left empty');
  assert.ok(!build(ALLTYPES, { ...sampleRaw(ALLTYPES), word: '' }).response.item[0].item.some(i => i.linkId === 'word'), 'and are then absent from the response');
  // wrong programmer input is a TypeError, bad user input is an error object
  for (const o of [{}, { authored: 'today' }, { authored: '2026-12-07T10:00:00' }, { authored: AT, status: 'done' }, { authored: AT, id: '' }, { authored: AT, subject: 5 }]) assert.throws(() => R.buildResponse(q0, { 'body-temperature': '38' }, o), TypeError, JSON.stringify(o));
  assert.throws(() => R.buildResponse(q0, {}), TypeError); assert.throws(() => R.buildResponse({ resourceType: 'Patient' }, {}, { authored: AT }), e => e.name === 'RendererError');
  for (const junk of [null, 5, 'x', [], undefined]) assert.deepStrictEqual(codes(build(q0, junk)), ['required-missing'], 'junk raw is treated as no answers');
  assert.deepStrictEqual(codes(build(q0, { 'body-temperature': 38 })), ['bad-value'], 'a non-string raw value is refused');
  assert.strictEqual(build(q0, { 'body-temperature': '38', stray: 'x' }).ok, true); assert.ok(!JSON.stringify(build(q0, { 'body-temperature': '38', stray: 'x' }).response).includes('stray'), 'unknown raw keys are ignored');

  // 5. enableWhen semantics
  const Q = items => ({ resourceType: 'Questionnaire', url: 'urn:vcf:questionnaire:ew', version: '1', item: items });
  const when = (q, a, op, k, v) => ({ question: q, operator: op, ['answer' + k]: v });
  const vis = (q, raw) => R.visibility(q, raw, { utcOffset: 'Z' });
  let q = Q([{ linkId: 'a', type: 'decimal' }, { linkId: 'gt', type: 'string', enableWhen: [when('a', 0, '>', 'Decimal', 5)] }, { linkId: 'ex', type: 'string', enableWhen: [when('a', 0, 'exists', 'Boolean', true)] },
    { linkId: 'nex', type: 'string', enableWhen: [when('a', 0, 'exists', 'Boolean', false)] }, { linkId: 'eq', type: 'string', enableWhen: [when('a', 0, '=', 'Integer', 5)] }, { linkId: 'ne', type: 'string', enableWhen: [when('a', 0, '!=', 'Decimal', 5)] },
    { linkId: 'le', type: 'string', enableWhen: [when('a', 0, '<=', 'Decimal', 5)] }, { linkId: 'lt', type: 'string', enableWhen: [when('a', 0, '<', 'Decimal', 5)] }, { linkId: 'ge', type: 'string', enableWhen: [when('a', 0, '>=', 'Decimal', 5)] }]);
  const ids = v => Object.keys(v).filter(k => v[k]).sort();
  assert.deepStrictEqual(ids(vis(q, {})), ['a', 'nex'], 'no answer: only exists=false is true; every comparison is false');
  assert.deepStrictEqual(ids(vis(q, { a: '5' })), ['a', 'eq', 'ex', 'ge', 'le', 'ne'].filter(x => x !== 'ne'), 'a=5');
  assert.deepStrictEqual(ids(vis(q, { a: '6' })), ['a', 'ex', 'ge', 'gt', 'ne']); assert.deepStrictEqual(ids(vis(q, { a: '4' })), ['a', 'ex', 'le', 'lt', 'ne']);
  assert.deepStrictEqual(ids(vis(q, { a: 'abc' })), ['a', 'nex'], 'an unreadable answer counts as no answer');
  q = Q([{ linkId: 'b', type: 'boolean' }, { linkId: 'dt', type: 'date' }, { linkId: 'c', type: 'choice', answerOption: [{ valueCoding: { system: 'urn:s', code: 'A', display: 'A' } }, { valueCoding: { system: 'urn:s', code: 'B', display: 'B' } }] },
    { linkId: 'yes', type: 'string', enableWhen: [when('b', 0, '=', 'Boolean', true)] }, { linkId: 'late', type: 'string', enableWhen: [when('dt', 0, '>', 'Date', '2026-01-01')] },
    { linkId: 'isA', type: 'string', enableWhen: [when('c', 0, '=', 'Coding', { system: 'urn:s', code: 'A' })] }, { linkId: 'notA', type: 'string', enableWhen: [when('c', 0, '!=', 'Coding', { system: 'urn:s', code: 'A' })] }]);
  assert.deepStrictEqual(ids(vis(q, { b: 'true', dt: '2026-06-01', c: 'urn:s|A' })), ['b', 'c', 'dt', 'isA', 'late', 'yes']);
  assert.deepStrictEqual(ids(vis(q, { b: 'false', dt: '2025-06-01', c: 'urn:s|B' })), ['b', 'c', 'dt', 'notA']);
  q = Q([{ linkId: 'a', type: 'integer' }, { linkId: 'any', type: 'string', enableBehavior: 'any', enableWhen: [when('a', 0, '=', 'Integer', 1), when('a', 0, '=', 'Integer', 2)] }, { linkId: 'all', type: 'string', enableBehavior: 'all', enableWhen: [when('a', 0, '>', 'Integer', 0), when('a', 0, '<', 'Integer', 2)] }]);
  assert.deepStrictEqual(ids(vis(q, { a: '1' })), ['a', 'all', 'any']); assert.deepStrictEqual(ids(vis(q, { a: '2' })), ['a', 'any']); assert.deepStrictEqual(ids(vis(q, { a: '0' })), ['a']);
  // a hidden group hides its children; a hidden item has no answer for others; hidden answers and hidden required items are dropped
  q = Q([{ linkId: 'gate', type: 'boolean' }, { linkId: 'g', type: 'group', text: 'G', enableWhen: [when('gate', 0, '=', 'Boolean', true)], item: [{ linkId: 'x', type: 'decimal', required: true }, { linkId: 'y', type: 'string', enableWhen: [when('x', 0, '>', 'Decimal', 1)] }] }, { linkId: 'after', type: 'string', enableWhen: [when('y', 0, 'exists', 'Boolean', true)] }]);
  assert.deepStrictEqual(ids(vis(q, { gate: 'false', x: '5', y: 'z' })), ['gate'], 'group closed: children and everything depending on them are hidden');
  assert.deepStrictEqual(ids(vis(q, { gate: 'true', x: '5', y: 'z' })), ['after', 'g', 'gate', 'x', 'y']);
  let r = build(q, { gate: 'false', x: '', y: 'z' }); assert.strictEqual(r.ok, true, 'a required item inside a hidden group is not required'); assert.deepStrictEqual(r.response.item.map(i => i.linkId), ['gate']);
  r = build(q, { gate: 'true', x: '', y: 'z' }); assert.deepStrictEqual(codes(r), ['required-missing'], 'enabled: required again');
  r = build(q, { gate: 'true', x: '0', y: 'stale' }); assert.deepStrictEqual(r.response.item[1].item.map(i => i.linkId), ['x'], 'y is hidden (x is not > 1), so its stale answer is dropped');
  assert.ok(!r.response.item.some(i => i.linkId === 'after'));
  r = build(q, { gate: 'true', x: 'bad', y: '' }); assert.deepStrictEqual(codes(r), ['bad-value']); r = build(q, { gate: 'false', x: 'bad' }); assert.strictEqual(r.ok, true, 'a bad value in a hidden item is not an error');
  // a cycle in enableWhen cannot hang or crash: both items stay hidden
  q = Q([{ linkId: 'p', type: 'string', enableWhen: [when('q', 0, 'exists', 'Boolean', true)] }, { linkId: 'q', type: 'string', enableWhen: [when('p', 0, 'exists', 'Boolean', true)] }, { linkId: 's', type: 'string', enableWhen: [when('s', 0, 'exists', 'Boolean', true)] }]);
  assert.deepStrictEqual(ids(vis(q, { p: 'a', q: 'b', s: 'c' })), [], 'cycles: never enabled');
  assert.deepStrictEqual(ids(vis(Q([{ linkId: 'z', type: 'string', enableWhen: [when('nope', 0, 'exists', 'Boolean', false)] }]), {})), ['z'], 'a missing target is "no answer"');

  // 6. validateResponse refuses at least 20 named bad responses (each from a good one)
  const gq = ALLTYPES, graw = sampleRaw(gq), good = build(gq, graw).response;
  assert.deepStrictEqual(R.validateResponse(gq, good), { ok: true, errors: [] });
  const g = fn => { const x = clone(good); fn(x); return x; };
  const sect = x => x.item[0], kid = (x, id) => sect(x).item.find(i => i.linkId === id);
  const bad = {
    'bad-resource-type': g(x => { x.resourceType = 'Observation'; }), 'unknown-field': g(x => { x.extra = 1; }), 'bad-id': g(x => { x.id = ''; }),
    'bad-status': g(x => { x.status = 'done'; }), 'wrong-questionnaire': g(x => { x.questionnaire = 'urn:vcf:questionnaire:test-all-types'; }), 'wrong-questionnaire ': g(x => { x.questionnaire = 'urn:vcf:questionnaire:test-all-types|2'; }),
    'bad-authored': g(x => { x.authored = '2026-12-07T10:00:00'; }), 'bad-subject': g(x => { x.subject = 'Patient/1'; }), 'no-items': g(x => { delete x.item; }),
    'unknown-link-id': g(x => { sect(x).item.push({ linkId: 'ghost', answer: [{ valueString: 'x' }] }); }), 'duplicate-item': g(x => { sect(x).item.push(clone(kid(x, 'word'))); }),
    'wrong-nesting': g(x => { const w = clone(kid(x, 'word')); sect(x).item = sect(x).item.filter(i => i.linkId !== 'word'); x.item.push(w); }), 'text-mismatch': g(x => { kid(x, 'word').text = 'something else'; }),
    'answer-on-display': g(x => { sect(x).item.push({ linkId: 'note', answer: [{ valueString: 'x' }] }); }), 'answer-on-group': g(x => { x.item[0].answer = [{ valueString: 'x' }]; }),
    'item-on-question': g(x => { kid(x, 'word').item = []; }), 'no-answer': g(x => { kid(x, 'word').answer = []; }), 'multiple-answers': g(x => { kid(x, 'word').answer.push({ valueString: 'again' }); }),
    'wrong-answer-type': g(x => { kid(x, 'count').answer = [{ valueDecimal: 3 }]; }), 'wrong-answer-type ': g(x => { kid(x, 'word').answer = [{ valueString: 'a', valueInteger: 1 }]; }),
    'bad-answer-value': g(x => { kid(x, 'weight').answer = [{ valueDecimal: '38.5' }]; }), 'bad-answer-value ': g(x => { kid(x, 'seen-on').answer = [{ valueDate: '2026-02-30' }]; }), 'bad-answer-value  ': g(x => { kid(x, 'count').answer = [{ valueInteger: 1.5 }]; }),
    'unit-mismatch': null, 'not-an-option': g(x => { kid(x, 'pick').answer = [{ valueCoding: { system: 'http://snomed.info/sct', code: 'NOPE' } }]; }),
    'disabled-item-answered': g(x => { kid(x, 'pick').answer = [{ valueCoding: ALLTYPES.item[0].item.find(i => i.linkId === 'pick').answerOption[1].valueCoding }]; }),
    'required-missing': g(x => { sect(x).item = sect(x).item.filter(i => i.linkId !== 'weight'); })
  };
  delete bad['unit-mismatch'];
  const tq = q0, tgood = build(tq, { 'body-temperature': '38' }).response;
  const unit = clone(tgood); unit.item[0].answer = [{ valueQuantity: { value: 38 } }];
  assert.ok(codes(R.validateResponse(tq, unit)).includes('wrong-answer-type'), 'a decimal item does not take a quantity');
  const qq = Q([{ linkId: 'v', type: 'quantity', extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-unit', valueCoding: { system: 'http://unitsofmeasure.org', code: 'kg', display: 'kg' } }] }]);
  const qgood = build(qq, { v: '70' }).response; assert.deepStrictEqual(qgood.item[0].answer[0].valueQuantity, { value: 70, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' });
  assert.deepStrictEqual(R.validateResponse(qq, qgood), { ok: true, errors: [] });
  const um = clone(qgood); um.item[0].answer[0].valueQuantity.code = 'g'; assert.deepStrictEqual(codes(R.validateResponse(qq, um)), ['unit-mismatch']);
  let refused = 0;
  for (const [k, resp] of Object.entries(bad)) { const res = R.validateResponse(gq, resp); assert.strictEqual(res.ok, false, k); assert.ok(codes(res).includes(k.trim()), `${k.trim()}: got ${codes(res)}`); refused++; }
  for (const junk of [null, 5, 'x', [], undefined]) assert.deepStrictEqual(codes(R.validateResponse(gq, junk)), ['not-object']);
  assert.ok(refused + 2 >= 20, 'at least 20 named bad responses refused (' + (refused + 2) + ')');
  // an in-progress response may leave a required item out; a completed one may not
  const partial = g(x => { x.status = 'in-progress'; sect(x).item = sect(x).item.filter(i => i.linkId !== 'weight'); });
  assert.deepStrictEqual(R.validateResponse(gq, partial), { ok: true, errors: [] }); assert.ok(codes(R.validateResponse(gq, { ...partial, status: 'amended' })).includes('required-missing'));
  assert.deepStrictEqual(R.validateResponse(gq, { ...good, status: 'stopped' }), { ok: true, errors: [] });
  assert.ok(codes(R.validateResponse(gq, g(x => { x.item = []; }))).includes('required-missing'));

  // 7. hand-off to the runtime: a built response, put in a bundle, is read as a completed form (and the bundle check accepts it)
  const b = read('fixtures/bundles/fever-no-temperature.json'), pid = b.entry.map(e => e.resource).find(r => r.resourceType === 'Patient').id;
  const made = build(q0, { 'body-temperature': '38.5' }, { id: 'qr-t1', subject: 'Patient/' + pid, authored: '2026-12-07T09:00:00Z' });
  assert.strictEqual(made.ok, true); b.entry.push({ resource: made.response });
  assert.deepStrictEqual(checkBundle(b).errors, [], 'the bundle check accepts the response');
  const ctx = resolveContext(b, { asOf: ASOF }), rsp = ctx.responses.filter(x => x.id === 'qr-t1');
  assert.strictEqual(rsp.length, 1, 'the runtime reads the response');
  assert.deepStrictEqual([rsp[0].formId, rsp[0].formVersion, rsp[0].completed], ['body-temperature', 1, true], 'as a completed Body temperature form (so not(form-completed) can suppress a repeat suggestion)');

  // 8. nothing is mutated (frozen inputs, strict mode)
  for (const qf of ALL) { const f = deepFreeze(clone(qf)), raw = deepFreeze(sampleRaw(f)); R.renderHtml(f); R.visibility(f, raw, { utcOffset: 'Z' }); const o = R.buildResponse(f, raw, { ...OFF }); R.validateResponse(f, deepFreeze(clone(o.response))); }
  const m1 = build(gq, graw).response; m1.item[0].item[0].answer = [{ valueBoolean: 'scribble' }]; assert.deepStrictEqual(build(gq, graw).response, good, 'a response does not share objects with the questionnaire');
  const co = build(gq, graw).response; kid(co, 'pick').answer[0].valueCoding.code = 'CHANGED'; assert.strictEqual(gq.item[0].item.find(i => i.linkId === 'pick').answerOption[0].valueCoding.code, 'TEST-OPT-A', 'a coded answer is a copy of the option, not the option');

  // 8b. initial values and notes (T-072b): prefilled values are shown and stay editable; notes are escaped; bad input is refused
  const OLD = (() => { try { const m = { exports: {} }; new Function('module', 'self', require('child_process').execFileSync('git', ['show', 'HEAD:ui/renderer.js'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))(m, undefined); return m.exports; } catch (e) { return {}; } })(); // baseline = the committed renderer (only meaningful before this change is committed; the next two checks do not depend on it)
  for (const qf of ALL) {
    const f = deepFreeze(clone(qf)), base = OLD.renderHtml ? OLD.renderHtml(f) : null;
    if (base !== null) { assert.strictEqual(R.renderHtml(f, { values: {}, notes: {} }), base, 'empty values and notes: byte-identical to the old output'); assert.strictEqual(R.renderHtml(f, {}), base, 'no values: byte-identical to the old output'); }
    assert.strictEqual(R.renderHtml(f, { values: {}, notes: {} }), R.renderHtml(f), 'empty values equal none');
  }
  const tmpQ = starters[0].questionnaire, tmpHtml = R.renderHtml(tmpQ, { values: { 'body-temperature': '38.5' } });
  assert.ok(/id="vcf-0"[^>]*value="38\.5"/.test(tmpHtml), 'initial value shown in the control');
  assert.ok(!/ value=/.test(R.renderHtml(tmpQ)), 'no value attribute without a value');
  assert.ok(!tmpHtml.includes('disabled') && !tmpHtml.includes('readonly'), 'a prefilled item is still editable');
  const i_hostile = R.renderHtml(tmpQ, { values: { 'body-temperature': '"><script>alert(1)</script>' }, notes: { 'body-temperature': '<img src=x onerror=alert(1)> & "q"' } });
  assert.ok(!i_hostile.includes('<script>') && !i_hostile.includes('<img'), 'i_hostile value and note are escaped');
  assert.ok(i_hostile.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;'), 'the note text is kept, as text');
  const i_noteHtml = R.renderHtml(tmpQ, { notes: { 'body-temperature': 'Prefilled from Observation x, 2026-08-20, 109 days old: please check' } });
  assert.ok(/<\/label><div class="vcf-note" id="vcf-0-note">Prefilled from Observation x, 2026-08-20, 109 days old: please check<\/div><input/.test(i_noteHtml), 'the note sits under the label, before the control');
  assert.ok(!R.renderHtml(tmpQ, { notes: { 'body-temperature': '' } }).includes('vcf-note'), 'an empty note renders nothing');
  // every item type takes an initial value (the all-types form), choice and boolean select the right option, text goes in the textarea
  const i_typed = { boolean: 'false', decimal: '1.5', integer: '3', date: '2026-12-01', dateTime: '2026-12-01T09:30', string: 'abc', text: 'two <words>', quantity: '2.5' };
  const i_vals = {}, i_firstOpt = {};
  (function walk(items) { for (const it of items) { if (it.type === 'group') walk(it.item || []); else if (it.type === 'display') continue; else if (it.type === 'choice') { const c = it.answerOption[0].valueCoding; i_vals[it.linkId] = (c.system || '') + '|' + c.code; i_firstOpt[it.linkId] = c.code; } else i_vals[it.linkId] = i_typed[it.type]; } })(ALLTYPES.item);
  const tmpHtml2 = R.renderHtml(ALLTYPES, { values: i_vals });
  assert.ok(tmpHtml2.includes('value="2026-12-01T09:30"') && tmpHtml2.includes('value="2026-12-01"') && tmpHtml2.includes('>two &lt;words&gt;</textarea>'), 'date, dateTime and text values are placed');
  assert.ok(/<option value="[^"]*" selected>/.test(tmpHtml2) && tmpHtml2.includes('<option value="false" selected>No</option>'), 'choice and boolean select the matching option');
  // the initial values are exactly what the form reads back: building a response from them gives the answers (round trip through buildResponse)
  const i_rt = build(ALLTYPES, i_vals); assert.strictEqual(i_rt.ok, true, 'initial values are in the raw format buildResponse accepts');
  // refusals
  const i_refusal = (o, code, why) => assert.throws(() => R.renderHtml(tmpQ, o), e => e.name === 'RendererError' && e.code === code, why);
  i_refusal({ values: { nope: '1' } }, 'unknown-link-id', 'unknown linkId in values refused');
  i_refusal({ notes: { nope: 'x' } }, 'unknown-link-id', 'unknown linkId in notes refused');
  i_refusal({ values: { __proto__x: '1' } }, 'unknown-link-id', 'odd key refused');
  i_refusal({ values: JSON.parse('{"__proto__":"1"}') }, 'unknown-link-id', '__proto__ as a key is just an unknown linkId');
  i_refusal({ values: 'x' }, 'bad-values', 'values must be an object');
  i_refusal({ values: [] }, 'bad-values', 'values must not be an array');
  i_refusal({ values: null }, 'bad-values', 'values must not be null');
  i_refusal({ notes: 5 }, 'bad-notes', 'notes must be an object');
  i_refusal({ values: { 'body-temperature': 38.5 } }, 'bad-values', 'a value must be a string, not a number');
  i_refusal({ notes: { 'body-temperature': { a: 1 } } }, 'bad-notes', 'a note must be a string');
  const i_bp = starters[2].questionnaire, i_grp = i_bp.item[0].linkId;
  assert.throws(() => R.renderHtml(i_bp, { values: { [i_grp]: '1' } }), e => e.code === 'not-a-question', 'a group takes no value');
  assert.throws(() => R.renderHtml(i_bp, { notes: { [i_grp]: 'x' } }), e => e.code === 'not-a-question', 'a group takes no note');
  const i_disp = ALLTYPES.item.flatMap(function w(i) { return i.type === 'group' ? (i.item || []).flatMap(w) : [i]; }).find(i => i.type === 'display');
  if (i_disp) assert.throws(() => R.renderHtml(ALLTYPES, { values: { [i_disp.linkId]: 'x' } }), e => e.code === 'not-a-question', 'a display item takes no value');
  const i_bi = Object.keys(i_vals).find(k => ALLTYPES.item.flatMap(function w(i) { return i.type === 'group' ? (i.item || []).flatMap(w) : [i]; }).find(i => i.linkId === k).type === 'boolean');
  assert.throws(() => R.renderHtml(ALLTYPES, { values: { [i_bi]: 'yes' } }), e => e.code === 'bad-initial-value', 'a boolean value must be true or false');
  const i_ci = Object.keys(i_firstOpt)[0];
  assert.throws(() => R.renderHtml(ALLTYPES, { values: { [i_ci]: '|NOT-AN-OPTION' } }), e => e.code === 'bad-initial-value', 'a choice value must be a listed option');
  assert.throws(() => R.renderHtml(ALLTYPES, { values: { [i_ci]: i_firstOpt[i_ci] } }), e => e.code === 'bad-initial-value', 'a choice value must be system|code, not a bare code');
  // inputs are not mutated and the output shares nothing with them
  const i_fv = deepFreeze({ 'body-temperature': '38.5' }), i_fn = deepFreeze({ 'body-temperature': 'n' }); R.renderHtml(deepFreeze(clone(tmpQ)), { values: i_fv, notes: i_fn });
  assert.strictEqual(R.renderHtml(tmpQ, { values: i_fv, notes: i_fn }), R.renderHtml(tmpQ, { values: i_fv, notes: i_fn }), 'deterministic with values and notes');

  // 9. no network, and the preview page is current and sealed
  const src = fs.readFileSync(path.join(root, 'ui', 'renderer.js'), 'utf8');
  for (const bannedCall of ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', 'importScripts', 'eval(', 'new Function', 'localStorage', 'sessionStorage', 'document.cookie', 'window.open', 'location.']) assert.ok(!src.includes(bannedCall), `renderer has no ${bannedCall}`);
  assert.ok(!/https?:\/\/(?!hl7\.org|unitsofmeasure\.org)/.test(src), 'no external address in the renderer (only FHIR/UCUM identifiers)');
  const page = fs.readFileSync(path.join(root, 'ui', 'preview.html'), 'utf8');
  assert.strictEqual(page, preview.build(), 'ui/preview.html is current (fix: node scripts/build-preview.js --write)');
  assert.ok(page.includes("default-src 'none'") && page.includes("form-action 'none'"), 'the page forbids every network request');
  const shell = page.replace(/<script type="application\/json" id="forms">[\s\S]*?<\/script>/, '');
  assert.ok(!/<script[^>]+src=|<link\b|@import|url\(|<img\b|<iframe|<base\b/i.test(shell), 'the page loads nothing from outside');
  assert.strictEqual(JSON.parse(/<script type="application\/json" id="forms">([\s\S]*?)<\/script>/.exec(page)[1]).length, 3, 'the page carries the three starter forms');
  assert.deepStrictEqual(JSON.parse(/<script type="application\/json" id="forms">([\s\S]*?)<\/script>/.exec(page)[1]), [...starters].sort((a, b) => (a.id < b.id ? -1 : 1)).map(f => f.questionnaire), 'and they are the stored drafts, unchanged (in file-name order)');

  console.log(`src/render/render-check.js selftest: ok (${ALL.length} forms rendered and filled, ${Object.keys(badQ).length} bad questionnaires and ${refused + 2} bad responses refused, enableWhen semantics, initial values and notes, runtime hand-off, preview page current)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();
module.exports = {};

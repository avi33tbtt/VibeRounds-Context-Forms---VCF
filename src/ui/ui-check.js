#!/usr/bin/env node
'use strict';
// Static guard for the Fill page (T-072d1, F-037) and the tests of its later pieces (d2 to d5 add sections here).
// Section 5 (T-072d2, F-038): the pure suggestions view of ui/fill.js (parseBundleText, suggestionsView, suggestionsHtml) with mutation checks.
// Section 6 (T-072d3, F-039): the pure prefill view (prefillView, prefillSummaryHtml, rendererOptions) with mutation checks.
//   node src/ui/ui-check.js --selftest
// Rules for ui/fill.html and ui/fill.js (the page is served with script-src 'self', F-036; these rules keep it that way):
//   no eval(, no new Function, no document.write, no string setTimeout/setInterval, no inline <script>, no on...= attributes,
//   no http:// or https://, no localStorage / sessionStorage / document.cookie, no XMLHttpRequest / WebSocket / import(,
//   every fetch( takes a literal path starting "/", script src values only /ui/renderer.js and /ui/fill.js, banner present.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const vm = require('vm');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const BANNER = 'Prototype. Synthetic data only. Not for clinical use.';
const ALLOWED_SRC = ['/ui/renderer.js', '/ui/fill.js'];

const RULES = [   // [code, applies to, pattern that must NOT match]
  ['eval',            'both', /\beval\s*\(/],
  ['new-function',    'both', /\bnew\s+Function\b/],
  ['document-write',  'both', /\bdocument\s*\.\s*write(ln)?\s*\(/],
  ['string-timer',    'both', /\bset(Timeout|Interval)\s*\(\s*['"`]/],
  ['http-url',        'both', /https?:\/\//i],
  ['local-storage',   'both', /\blocalStorage\b/],
  ['session-storage', 'both', /\bsessionStorage\b/],
  ['cookie',          'both', /\bdocument\s*\.\s*cookie\b/],
  ['xhr',             'both', /\bXMLHttpRequest\b/],
  ['websocket',       'both', /\bWebSocket\b/],
  ['dynamic-import',  'both', /\bimport\s*\(/],
  ['on-attribute',    'html', /<[a-z][^>]*\son[a-z]+\s*=/i],
  ['inline-script',   'html', /<script(?![^>]*\ssrc\s*=)[^>]*>/i],
];

function checkFile(kind, text) {   // -> sorted list of violated rule codes (empty = clean)
  const bad = new Set();
  for (const [code, applies, re] of RULES) if ((applies === 'both' || applies === kind) && re.test(text)) bad.add(code);
  const fetchRe = /\bfetch\s*\(/g; let m;
  while ((m = fetchRe.exec(text))) if (!/^\s*(['"`])\/(?!\/)/.test(text.slice(m.index + m[0].length))) bad.add('fetch-path');
  if (kind === 'html') {
    if (!text.includes(BANNER)) bad.add('banner-missing');
    const srcRe = /<script\b[^>]*\ssrc\s*=\s*(["'])(.*?)\1/gi;
    while ((m = srcRe.exec(text))) if (!ALLOWED_SRC.includes(m[2])) bad.add('script-src');
    if (/<script\b[^>]*\ssrc\s*=\s*[^"'\s>]/i.test(text)) bad.add('script-src');   // unquoted src
  }
  return [...bad].sort();
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

// ---- T-072d2: the pure suggestions view of ui/fill.js (F-038) -------------------------------------------------------------
const HOSTILE = ['<img src=x onerror=alert(1)>', '"><script>alert(2)</script>', '</script><b>', "' onmouseover='x()", '&amp; <i>'];
const ALLOWED_TAGS = ['article', 'p', 'strong', 'ul', 'li', 'button', 'section', 'h3'];
const strip = html => html.replace(/<[^>]*>/g, ' ');
const countOf = (text, needle) => text.split(needle).length - 1;

function loadFill(src) {   // evaluates a copy of ui/fill.js (the UMD wrapper) in a fresh context; used for the real file and for mutated copies
  const m = { exports: {} };
  vm.runInNewContext(src, { module: m });
  return m.exports;
}

// The whole check of the d2 view. It throws on the first failure, so the real file must pass it and every mutated copy must fail it.
function viewSuite(F, env) {
  const must = (cond, msg) => assert.ok(cond, msg);

  // --- parseBundleText ---
  const BASE = '{"resourceType":"Bundle","x":"';
  const sized = n => { const pad = n - Buffer.byteLength(BASE + '"}', 'utf8'); return BASE + 'a'.repeat(pad) + '"}'; };
  const bad = [['undefined', undefined, 'not-text'], ['number', 5, 'not-text'], ['empty', '', 'empty'], ['blanks', '  \n\t ', 'empty'], ['half json', '{', 'not-json'], ['words', 'hello', 'not-json'],
    ['null', 'null', 'not-an-object'], ['array', '[]', 'not-an-object'], ['string', '"x"', 'not-an-object'], ['number json', '42', 'not-an-object'],
    ['patient', '{"resourceType":"Patient"}', 'not-a-bundle'], ['no type', '{}', 'not-a-bundle'], ['type lowercase', '{"resourceType":"bundle"}', 'not-a-bundle'],
    ['1,000,001 bytes', sized(1000001), 'too-big'], ['multi-byte: few characters, too many bytes', BASE + '\u20ac'.repeat(333334) + '"}', 'too-big']];
  for (const [name, input, code] of bad) {
    const r = F.parseBundleText(input);
    must(r.ok === false && r.error && r.error.code === code, `parseBundleText ${name}: expected ${code}, got ${JSON.stringify(r.error)}`);
    must(typeof r.error.message === 'string' && r.error.message.length > 0 && r.bundle === undefined, `parseBundleText ${name}: message, no bundle`);
  }
  must(bad.length >= 6);
  must(F.parseBundleText(sized(1000000)).ok === true, 'exactly 1,000,000 bytes is accepted');
  must(F.parseBundleText('{"resourceType":"Bundle"}', { maxBytes: 10 }).error.code === 'too-big', 'maxBytes option');
  for (const o of [null, {}, { maxBytes: 'x' }, { maxBytes: -1 }, 5]) must(F.parseBundleText('{"resourceType":"Bundle"}', o).ok === true, 'odd options never throw: ' + JSON.stringify(o));
  must(F.parseBundleText('\ufeff{"resourceType":"Bundle"}').ok === true, 'a byte order mark is tolerated');
  for (const f of env.fixtureTexts) must(F.parseBundleText(f.text).ok === true && JSON.stringify(F.parseBundleText(f.text).bundle) === JSON.stringify(JSON.parse(f.text)), 'fixture parses: ' + f.name);   // compared as text: the copy of fill.js runs in another realm

  // --- the six real fixtures through the real runtime, several relationship sets ---
  for (const f of env.fixtures) for (const [setName, result] of f.results) {
    const v = F.suggestionsView(result), html = F.suggestionsHtml(v), tag = `${f.name} / ${setName}`;
    const want = result.suggestions.length ? 'suggestions' : 'none';
    must(v.kind === want, `${tag}: kind ${v.kind}, expected ${want}`);
    must(v.cards.length === result.suggestions.length && v.cards.every((c, i) => c.formId === result.suggestions[i].formId && c.relationshipId === result.suggestions[i].relationshipId), `${tag}: cards`);
    must(v.suppressed.length === result.suppressed.length && v.gaps.length === result.gaps.length && v.skipped.length === result.skipped.length, `${tag}: suppressed, gaps, skipped counts`);
    must(countOf(html, 'class="vcf-open"') === v.cards.length, `${tag}: one Open form button per card`);
    must(countOf(html, 'class="vcf-demo"') === result.suggestions.filter(x => x.demo === true).length, `${tag}: DEMO label exactly on demo cards`);
    must(result.suggestions.every(x => html.includes(`data-form-id="${x.formId}" data-form-version="${x.formVersion}"`)), `${tag}: button carries form id and version`);
    must(html.includes('No form suggested for this file.') === (want === 'none'), `${tag}: the "none" sentence`);
    must(html.includes('Not suggested, and why') === (result.suppressed.length > 0), `${tag}: suppressed section`);
    must(html.includes('Could not be decided') === (result.gaps.length > 0), `${tag}: gaps section`);
    must(result.suggestions.every(x => html.includes(esc2(x.text))), `${tag}: the server's own text is shown`);
  }
  const named = (name, set) => env.fixtures.find(f => f.name === name).results.find(r => r[0] === set)[1];
  { // fever with no temperature: a DEMO-labelled Body temperature card
    const r = named('fever-no-temperature.json', 'when-rule'), v = F.suggestionsView(r), html = F.suggestionsHtml(v);
    must(r.skipped.length === 0 && v.kind === 'suggestions' && v.cards.length === 1 && v.cards[0].formId === 'body-temperature' && v.cards[0].demo === true, 'fever-no-temperature gives one demo body-temperature card');
    must(html.indexOf('class="vcf-demo"') > -1 && html.indexOf('class="vcf-demo"') < html.indexOf('class="vcf-text"'), 'the DEMO label comes before the text');
    must(html.indexOf('class="vcf-demo"') < html.indexOf('class="vcf-open"'), 'the DEMO label comes before the button');
  }
  { // fever with a recent temperature: no card, one suppressed entry, and the reason is shown
    const r = named('fever-recent-temperature.json', 'when-rule'), v = F.suggestionsView(r), html = F.suggestionsHtml(v);
    must(r.skipped.length === 0 && v.kind === 'none' && v.cards.length === 0 && v.suppressed.length === 1 && v.suppressed[0].formId === 'body-temperature', 'fever-recent-temperature: none, one suppressed');
    must(html.includes('Not suggested, and why') && html.includes('body-temperature') && html.includes(esc2(r.suppressed[0].message)), 'the suppressed reason is shown');
  }
  { // empty file: none
    const v = F.suggestionsView(named('empty.json', 'plain'));
    must(v.kind === 'none' && F.suggestionsHtml(v).includes('No form suggested for this file.'), 'empty: none');
  }

  // --- hand-built results: reviewed card, suppressed, gaps, insufficient-context, junk ---
  const card = over => ({ format: 'vcf/suggestion/1', formId: 'body-temperature', formVersion: 1, relationshipId: 'r-1', relationshipVersion: 1, matched: ['http://snomed.info/sct|386661006'], missing: [], evidence: [], reviewState: 'reviewed', demo: false, text: 'Recorded: Fever. Consider the form "body-temperature" (available).', ...over });
  const ok = over => ({ status: 'ok', asOf: '2026-12-07', demo: false, suggestions: [], suppressed: [], gaps: [], skipped: [], ...over });
  { // one reviewed and one demo card: the label appears exactly once, on the demo card only
    const html = F.suggestionsHtml(F.suggestionsView(ok({ demo: true, suggestions: [card({ formId: 'a-form' }), card({ formId: 'b-form', demo: true, reviewState: 'proposed', text: 'DEMO (relationship not reviewed): Recorded: Fever.' })] })));
    const arts = html.split('<article').slice(1);
    must(arts.length === 2 && !arts[0].includes('vcf-demo') && arts[1].includes('class="vcf-demo"') && countOf(html, 'class="vcf-demo"') === 1, 'DEMO label only on the demo card');
    must(arts[0].includes('data-demo="false"') && arts[1].includes('data-demo="true"'), 'data-demo attribute follows demo');
    must(!F.suggestionsHtml(F.suggestionsView(ok({ suggestions: [card({ demo: 'true' })] }))).includes('vcf-demo'), 'a non-boolean demo is not a demo (strict)');
  }
  { // evidence shown
    const html = F.suggestionsHtml(F.suggestionsView(ok({ suggestions: [card({ evidence: [{ type: 'guideline', ref: 'Example guideline (synthetic)', note: 'for the demo' }] })] })));
    must(html.includes('guideline: Example guideline (synthetic) (for the demo)'), 'evidence entry shown');
  }
  { // suppressed
    const v = F.suggestionsView(ok({ suppressed: [{ relationshipId: 'r-1', relationshipVersion: 1, formId: 'body-temperature', code: 'when-false', message: 'A temperature was found within 7 days.', trace: [] }] }));
    const html = F.suggestionsHtml(v);
    must(v.kind === 'none' && v.suppressed.length === 1 && html.includes('Not suggested, and why') && html.includes('A temperature was found within 7 days.') && html.includes('No form suggested for this file.'), 'suppressed result');
  }
  { // gaps
    const v = F.suggestionsView(ok({ gaps: [{ source: 'relationship:r-1@1', code: 'when-undecided', message: 'The latest value has another unit.' }] }));
    const html = F.suggestionsHtml(v);
    must(v.kind === 'none' && v.gaps.length === 1 && html.includes('Could not be decided') && html.includes('relationship:r-1@1') && html.includes('The latest value has another unit.'), 'gaps result');
  }
  { // skipped
    const html = F.suggestionsHtml(F.suggestionsView(ok({ skipped: [{ relationshipId: 'r-9', relationshipVersion: 1, code: 'invalid-relationship', message: 'The checksum does not match.' }] })));
    must(html.includes('Not evaluated') && html.includes('The checksum does not match.'), 'skipped result');
  }
  { // insufficient-context: shown as such, with its reason, never as "none" and never with a form
    for (const [reason, want] of [['More than one patient in the file.', 'More than one patient in the file.'], [undefined, 'The data could not be read well enough to decide.']]) {
      const v = F.suggestionsView(ok({ status: 'insufficient-context', reason, gaps: [{ source: 'Condition/c1', code: 'unsupported-condition-code', message: 'No SNOMED CT code.' }] }));
      const html = F.suggestionsHtml(v);
      must(v.kind === 'insufficient-context' && v.reason === want && html.includes('Not enough information to decide.') && html.includes(want), 'insufficient-context shown with its reason');
      must(!html.includes('No form suggested') && !html.includes('class="vcf-open"') && html.includes('Could not be decided') && html.includes('No SNOMED CT code.'), 'insufficient-context is not "none" and offers no form; gaps still shown');
    }
    const v = F.suggestionsView(ok({ status: 'insufficient-context', suggestions: [card()] }));
    must(v.kind === 'insufficient-context' && v.cards.length === 0 && !F.suggestionsHtml(v).includes('class="vcf-open"'), 'an unreadable answer never offers a form, even if it carries a suggestion');
  }
  for (const junk of [null, undefined, 5, 'x', [], true, {}, { status: 'weird' }, { status: 'ok', suggestions: 'no' }, { suggestions: [card()] }]) {   // never throws; never a guess
    let v, html;
    try { v = F.suggestionsView(junk); html = F.suggestionsHtml(v); } catch (e) { throw new Error('junk input threw: ' + JSON.stringify(junk) + ' ' + e.message); }
    const expectNone = junk && junk.status === 'ok';
    must(v.kind === (expectNone ? 'none' : 'insufficient-context') && v.cards.length === 0 && !html.includes('class="vcf-open"'), 'junk input: ' + JSON.stringify(junk));
    must(html.includes('No form suggested') === !!expectNone, 'junk input: sentence only for an ok result');
  }
  must(F.suggestionsHtml(null).includes('Not enough information to decide.'), 'suggestionsHtml(null) is safe');
  { // a junk entry inside a list is shown, not dropped
    const v = F.suggestionsView(ok({ suggestions: [5], suppressed: ['x'], gaps: [null] }));
    must(v.kind === 'suggestions' && v.cards.length === 1 && v.suppressed.length === 1 && v.gaps.length === 1, 'junk entries are kept, not dropped');
    must(F.suggestionsHtml(v).includes('This suggestion could not be read.') && !F.suggestionsHtml(v).includes('class="vcf-open"'), 'an unreadable suggestion is said so and has no button');
  }

  // --- hostile strings in every field are escaped ---
  for (const H of HOSTILE) {
    const full = ok({ demo: true, asOf: H,
      suggestions: [card({ formId: H, formVersion: H, relationshipId: H, reviewState: H, demo: true, text: H, matched: [H], missing: [H], evidence: [{ type: H, ref: H, note: H }] })],
      suppressed: [{ relationshipId: H, formId: H, code: H, message: H }], gaps: [{ source: H, code: H, message: H }], skipped: [{ relationshipId: H, code: H, message: H }] });
    const html = F.suggestionsHtml(F.suggestionsView(full));
    const insufficient = F.suggestionsHtml(F.suggestionsView({ ...full, status: 'insufficient-context', reason: H }));
    for (const out of [html, insufficient]) {
      must(!/<img/i.test(out) && !/<script/i.test(out) && !/<b>/i.test(out) && !/<i>/i.test(out), 'hostile markup stays text: ' + H);
      const tags = [...out.matchAll(/<\/?([a-z0-9]+)/gi)].map(x => x[1].toLowerCase());
      must(tags.every(t => ALLOWED_TAGS.includes(t)), 'only the fixed tags appear: ' + H);
      for (const b of out.match(/<button[^>]*>/g) || []) must(/^<button type="button" class="vcf-open" data-form-id="[^"<>]*" data-form-version="[^"<>]*">$/.test(b), 'button tag intact: ' + b);
      for (const a of out.match(/<article[^>]*>/g) || []) must(/^<article class="vcf-card" data-demo="(true|false)">$/.test(a), 'article tag intact: ' + a);
    }
  }
  must(F.suggestionsHtml(F.suggestionsView(ok({ suggestions: [card({ text: HOSTILE[0] })] }))).includes('&lt;img src=x onerror=alert(1)&gt;'), 'hostile text appears escaped');

  // --- the page's own fixed wording has no order-like word ---
  const fixed = [F.suggestionsHtml(F.suggestionsView(ok({ demo: true, suggestions: [{ demo: true, formId: 'x' }], suppressed: [{}], gaps: [{}], skipped: [{}] }))), F.suggestionsHtml(F.suggestionsView(ok())),
    F.suggestionsHtml(F.suggestionsView({ status: 'insufficient-context' })), F.suggestionsHtml(F.suggestionsView(null)), F.suggestionsHtml(F.suggestionsView({ status: 'weird' }))]
    .map(strip).concat(bad.map(b => F.parseBundleText(b[1]).error.message)).join(' ');
  must(fixed.includes('Open form') && fixed.includes('DEMO') && fixed.includes('Not enough information to decide.'), 'the fixed-text sample really holds the page wording');
  assert.deepStrictEqual(env.orderLikeWords(fixed), [], 'fixed page wording has order-like words: ' + env.orderLikeWords(fixed).join(', '));
}
const esc2 = x => String(x).replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));

// Deliberate mutations of ui/fill.js: each must be found exactly once in the source and each mutated copy must fail viewSuite.
const MUTATIONS = [
  ['DEMO label dropped',                           `if (c.demo) h += '<p class="vcf-demo">`,       `if (false) h += '<p class="vcf-demo">`],
  ['escaping off',                                 'function esc(x) {',                            'function esc(x) { return String(x);'],
  ['suppressed section hidden',                    'if (vm.suppressed.length) {',                  'if (false) {'],
  ['gaps section hidden',                          'if (vm.gaps.length) {',                        'if (false) {'],
  ['skipped section hidden',                       'if (vm.skipped.length) {',                     'if (false) {'],
  ['insufficient-context shown as none',           "vm.kind = 'insufficient-context';   //",       "vm.kind = 'none'; //"],
  ['unknown status treated as ok',                 "if (result.status === 'ok') vm.kind",          "if (result.status !== 'insufficient-context') vm.kind"],
  ['cards kept for an unreadable answer',          'vm.cards = [];',                               ''],
  ['size limit off',                               'if (utf8Length(text) > maxBytes) return',      'if (false) return'],
  ['size counted in characters, not bytes',        'utf8Length(text) > maxBytes',                  'text.length > maxBytes'],
  ['resourceType not checked',                     "if (value.resourceType !== 'Bundle') return",  'if (false) return'],
  ['Open form button not rendered',                '\'<button type="button" class="vcf-open"',     '\'<i class="vcf-open"'],
];

function runViewSection(env) {
  const src = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');
  viewSuite(loadFill(src), env);                                    // the real file passes
  assert.ok(MUTATIONS.length >= 6);
  for (const [name, find, replace] of MUTATIONS) {
    assert.strictEqual(src.split(find).length - 1, 1, `mutation "${name}": the text to change must occur exactly once in ui/fill.js`);
    const mutated = loadFill(src.replace(find, () => replace));
    let caught = false;
    try { viewSuite(mutated, env); } catch (e) { caught = true; }
    assert.ok(caught, `mutation "${name}" was not caught`);
  }
}

function buildViewEnv() {
  const { suggestForBundle } = require('../runtime/suggest.js');
  const { orderLikeWords } = require('../runtime/explain.js');
  const formsSchema = require('../forms/schema.js');
  const rel = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'examples', 'relationship.json'), 'utf8'));   // proposed Fever -> body-temperature, no `when`
  const R_WHEN = formsSchema.seal({ ...rel, id: 'fever-suggests-body-temperature-when', trigger: { anyOf: rel.trigger.anyOf,
    when: { not: { op: 'recency', concept: 'http://loinc.org|8310-5', state: 'within', days: 7 } } } });   // suppressed when a temperature is 7 days old or newer
  const forms = ['body-temperature', 'hba1c', 'blood-pressure'].map(id => ({ id, version: 1, status: 'draft' }));
  const sets = [['plain', [rel]], ['when-rule', [R_WHEN]], ['both', [rel, R_WHEN]]];
  const dir = path.join(ROOT, 'fixtures', 'bundles');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'manifest.json').sort();
  assert.strictEqual(files.length, 6, 'six fixture bundles');
  const fixtureTexts = files.map(name => ({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') }));
  const fixtures = fixtureTexts.map(f => ({ name: f.name, results: sets.map(([setName, rels]) =>
    [setName, JSON.parse(JSON.stringify(suggestForBundle(JSON.parse(f.text), rels, { forms, demo: true, asOf: '2026-12-07' })))]) }));
  return { fixtures, fixtureTexts, orderLikeWords };
}

// ---- T-072d3: the pure prefill view of ui/fill.js (F-039) -----------------------------------------------------------------
const REASON_CODES = ['no-code', 'no-observation', 'type-not-prefillable', 'value-type-mismatch', 'unit-mismatch', 'not-a-whole-number', 'not-representable', 'future-dated', 'not-accepted-by-form'];
const PREFILL_TAGS = ['section', 'p', 'strong', 'h3', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'ul', 'li'];
function deepFreeze(x) { if (x && typeof x === 'object' && !Object.isFrozen(x)) { Object.freeze(x); Object.values(x).forEach(deepFreeze); } return x; }

function prefillSuite(F, env) {
  const must = (cond, msg) => assert.ok(cond, msg);
  const noteFor = (id, date, age) => `Prefilled from Observation ${id}, ${date}, ${age} days old: please check`;

  // --- every real bundle x every starter form, through the real runtime ---
  let filledSomewhere = 0;
  for (const c of env.cases) {
    const input = JSON.parse(JSON.stringify(c.result)), tag = c.name;
    deepFreeze(input);
    const v = F.prefillView(input), html = F.prefillSummaryHtml(v);
    must(v.status === 'ok', `${tag}: status`);
    must(v.rows.length === c.result.prefilled.length, `${tag}: one row per prefilled item`);
    c.result.prefilled.forEach((p, i) => {
      const row = v.rows[i];
      must(row.date === p.source.date && row.ageDays === String(p.source.ageDays), `${tag}: row date and age come from the result itself`);
      must(v.values[p.linkId] === c.result.raw[p.linkId], `${tag}: value passed on as given`);
      must(v.notes[p.linkId] === noteFor(p.source.observationId, p.source.date, p.source.ageDays), `${tag}: note ${v.notes[p.linkId]}`);
      must(html.includes(esc2(p.source.date)) && html.includes('<td>' + p.source.ageDays + '</td>') && html.includes(esc2(p.unit)), `${tag}: date, age and unit shown`);
      filledSomewhere++;
    });
    must(Object.keys(v.values).length === v.rows.length && Object.keys(v.notes).length === v.rows.length, `${tag}: values and notes only for rows`);
    must(v.leftEmpty.length === c.result.leftEmpty.length, `${tag}: leftEmpty count`);
    c.result.leftEmpty.forEach(x => must(!html.includes('>' + x.reason + '<') && !html.includes(': ' + x.reason), `${tag}: no raw reason code for ${x.reason}`));
    must(html.includes('Nothing was prefilled.') === (v.rows.length === 0), `${tag}: the "nothing" sentence`);
    must(html.includes('Prefilled values (please check)') === (v.rows.length > 0), `${tag}: table heading`);
    must(html.includes('Not prefilled') === (v.leftEmpty.length > 0), `${tag}: not-prefilled list`);
    must(html.includes('draft (demo)'), `${tag}: a draft form is labelled`);
    const opts = F.rendererOptions(v);
    must(opts.values !== v.values && opts.notes !== v.notes && JSON.stringify(opts.values) === JSON.stringify(v.values), `${tag}: rendererOptions are copies`);
    env.render(c.form, JSON.parse(JSON.stringify(opts)));   // the real renderer must accept them (throws otherwise)
  }
  must(filledSomewhere >= 3, 'the sweep really prefilled something (hba1c, temperature, blood pressure)');
  const hb = env.cases.find(c => c.name === 'dm2-with-hba1c.json / hba1c'), hv = F.prefillView(hb.result);
  must(hv.values.hba1c === '8.2' && hv.rows[0].unit === '%' && hv.notes.hba1c === noteFor('obs-a1c-latest', hb.result.prefilled[0].source.date, hb.result.prefilled[0].source.ageDays), 'HbA1c 8.2 with its note');
  { // no input is changed, and the view shares nothing with it
    const r = JSON.parse(JSON.stringify(hb.result)), before = JSON.stringify(r);
    const v = F.prefillView(r); v.values.hba1c = 'x'; v.rows[0].value = 'y'; v.notes.hba1c = 'z';
    must(JSON.stringify(r) === before, 'the result is not mutated');
    const v2 = F.prefillView(r); must(v2.values !== r.raw && v2.values.hba1c === '8.2', 'values are a copy');
  }

  // --- hand-built results ---
  const ok = over => ({ status: 'ok', demo: false, form: { id: 'hba1c', version: 1, status: 'released' }, asOf: '2026-12-07', questionnaire: 'urn:vcf:questionnaire:hba1c|1', prefilled: [], leftEmpty: [], raw: {}, response: null, ...over });
  const pf = (id, over, src) => ({ linkId: id, text: 'Item ' + id, concept: 'http://loinc.org|4548-4', value: 8.2, unit: '%', source: { observationId: 'obs-1', date: '2026-08-20', ageDays: 109, viaPanel: null, ...src }, ...over });
  { // all nine reasons in plain words, a released form is not "draft"
    const r = ok({ leftEmpty: REASON_CODES.map((c, i) => ({ linkId: 'i' + i, reason: c, message: 'server text ' + c })) });
    const v = F.prefillView(r), html = F.prefillSummaryHtml(v);
    must(v.leftEmpty.length === 9 && v.leftEmpty.every(x => x.words && x.words !== x.code && !x.words.includes(x.code)), 'nine reasons turned into words');
    must(new Set(v.leftEmpty.map(x => x.words)).size === 9, 'each reason has its own words');
    must(!html.includes('draft (demo)') && html.includes('status released'), 'released form not labelled draft');
    for (const x of v.leftEmpty) must(html.includes(esc2(x.words)), 'reason words shown: ' + x.code);
  }
  { // an unknown reason is shown as its escaped code, never dropped
    const html = F.prefillSummaryHtml(F.prefillView(ok({ leftEmpty: [{ linkId: 'a', reason: 'brand-new-reason' }, { linkId: 'b', reason: HOSTILE[0] }, { linkId: 'c' }] })));
    must(html.includes('Reason code: brand-new-reason') && html.includes('&lt;img src=x onerror=alert(1)&gt;') && (html.match(/<li>/g) || []).length === 3, 'unknown reasons shown, escaped, none dropped');
  }
  { // missing source date or age: the note says so
    for (const src of [{ date: undefined }, { ageDays: undefined }, { date: '', ageDays: '' }, { date: undefined, ageDays: undefined }]) {
      const v = F.prefillView(ok({ prefilled: [pf('hba1c', {}, src)], raw: { hba1c: '8.2' } }));
      must(v.notes.hba1c === 'Prefilled from Observation obs-1, source date missing: please check', 'missing date/age note: ' + JSON.stringify(src));
      must(F.prefillSummaryHtml(v).includes('source date missing') || F.prefillSummaryHtml(v).includes('age missing'), 'missing date/age shown in the table');
    }
    const v = F.prefillView(ok({ prefilled: [pf('hba1c', {}, { ageDays: 0 })], raw: { hba1c: '8.2' } }));
    must(v.notes.hba1c === noteFor('obs-1', '2026-08-20', 0), 'age 0 is a real age');
    const noSrc = F.prefillView(ok({ prefilled: [{ linkId: 'hba1c', text: 't' }], raw: { hba1c: '8.2' } }));
    must(noSrc.notes.hba1c === 'Prefilled from Observation (unknown id), source date missing: please check', 'no source at all');
  }
  { // a value without a row is not passed on; a row without a value is not shown as prefilled
    const v = F.prefillView(ok({ prefilled: [pf('a', {})], raw: { a: '1', b: '2' } }));
    must(JSON.stringify(v.values) === '{"a":"1"}' && v.leftEmpty.some(x => x.linkId === 'b' && x.code === 'values-unlisted'), 'unlisted value not used');
    const w = F.prefillView(ok({ prefilled: [pf('a', {})], raw: {} }));
    must(w.rows.length === 0 && Object.keys(w.values).length === 0 && w.leftEmpty.some(x => x.code === 'values-missing'), 'row without value is not prefilled');
    const d = F.prefillView(ok({ prefilled: [pf('a', {}), pf('a', {})], raw: { a: '1' } }));
    must(d.rows.length === 1 && d.leftEmpty.length === 1, 'a repeated linkId counts once');
    must(Object.keys(F.prefillView(ok({ raw: { a: 5, b: null, c: '3' } })).values).length === 0, 'non-string raw values are not passed on');
  }
  { // a draft form is "draft (demo)"
    const html = F.prefillSummaryHtml(F.prefillView(ok({ demo: true, form: { id: 'hba1c', version: 2, status: 'draft' } })));
    must(html.includes('Form hba1c, version 2, status draft (demo)'), 'draft label');
  }
  { // insufficient-context: the form stays empty, the reason is shown
    for (const [r, want] of [[{ status: 'insufficient-context', reason: 'No such patient in the file.', prefilled: [pf('a', {})], raw: { a: '1' } }, 'No such patient in the file.'],
      [{ status: 'insufficient-context', raw: { a: '1' } }, 'The data could not be read well enough to prefill.'], [{ status: 'weird', raw: { a: '1' } }, 'The server answered in a way this page does not understand.']]) {
      const v = F.prefillView(r), html = F.prefillSummaryHtml(v);
      must(v.status === 'insufficient-context' && v.reason === want && Object.keys(v.values).length === 0 && Object.keys(v.notes).length === 0 && v.rows.length === 0, 'insufficient-context gives an empty form: ' + want);
      must(html.includes('Prefill is not available.') && html.includes(want) && !html.includes('Prefilled values'), 'reason shown');
    }
  }
  for (const junk of [null, undefined, 5, 'x', [], true, {}]) {
    let v, html, o;
    try { v = F.prefillView(junk); html = F.prefillSummaryHtml(v); o = F.rendererOptions(v); } catch (e) { throw new Error('junk input threw: ' + JSON.stringify(junk) + ' ' + e.message); }
    must(v.status === 'insufficient-context' && Object.keys(o.values).length === 0 && html.includes('Prefill is not available.'), 'junk input: ' + JSON.stringify(junk));
  }
  must(JSON.stringify(F.rendererOptions(null)) === '{"values":{},"notes":{}}' && F.prefillSummaryHtml(null).includes('Prefill is not available.'), 'null view is safe');

  // --- hostile strings ---
  for (const H of HOSTILE) {
    const r = ok({ demo: true, form: { id: H, version: H, status: H },
      prefilled: [pf(H, { text: H, unit: H, value: H }, { observationId: H, date: H, ageDays: H })], leftEmpty: [{ linkId: H, text: H, reason: H, message: H }], raw: { [H]: H } });
    const v = F.prefillView(r), html = F.prefillSummaryHtml(v);
    const bad = F.prefillSummaryHtml(F.prefillView({ ...r, status: 'insufficient-context', reason: H }));
    for (const out of [html, bad]) {
      must(!/<img/i.test(out) && !/<script/i.test(out) && !/<b>/i.test(out) && !/<i>/i.test(out), 'hostile markup stays text: ' + H);
      must([...out.matchAll(/<\/?([a-z0-9]+)/gi)].every(t => PREFILL_TAGS.includes(t[1].toLowerCase())), 'only the fixed tags appear: ' + H);
    }
    must(Object.keys(v.values).every(k => typeof v.values[k] === 'string') && v.notes[H] && v.notes[H].includes(H), 'the note is plain text (the renderer escapes it)');
  }

  // --- fixed wording has no order-like word ---
  const fixed = [F.prefillSummaryHtml(F.prefillView(ok({ form: { id: 'a', version: 1, status: 'draft' }, prefilled: [pf('a', {}, { date: undefined })], raw: { a: '1' },
      leftEmpty: REASON_CODES.map(c => ({ linkId: 'x', reason: c })).concat([{ linkId: 'y', reason: 'values-missing' }, { linkId: 'z', reason: 'values-unlisted' }]) }))),
    F.prefillSummaryHtml(F.prefillView(ok())), F.prefillSummaryHtml(F.prefillView(null)), F.prefillSummaryHtml(F.prefillView({ status: 'weird' })), F.prefillSummaryHtml(F.prefillView({ status: 'insufficient-context' }))]
    .map(strip).concat([F.prefillView(ok({ prefilled: [pf('a', {}, { date: undefined })], raw: { a: '1' } })).notes.a, noteFor('o', 'd', 1)]).join(' ');
  must(fixed.includes('Prefilled values (please check)') && fixed.includes('Not prefilled') && fixed.includes('Nothing was prefilled.') && fixed.includes('source date missing'), 'the fixed-text sample holds the page wording');
  assert.deepStrictEqual(env.orderLikeWords(fixed), [], 'fixed page wording has order-like words: ' + env.orderLikeWords(fixed).join(', '));
}

const PREFILL_MUTATIONS = [
  ['age dropped from the note',        "return src + ', ' + date + ', ' + age + ' days old: please check';", "return src + ', ' + date + ': please check';"],
  ['date dropped from the note',       "return src + ', ' + date + ', ' + age + ' days old: please check';", "return src + ', ' + age + ' days old: please check';"],
  ['missing date is silent',           "if (!date || age === '') return src + ', source date missing: please check';", ''],
  ['note not escaped / escaping off',  'function esc(x) {',                                              'function esc(x) { return String(x);'],
  ['reasons dropped',                  'if (vm.leftEmpty.length) {',                                     'if (false) {'],
  ['unknown reason hidden',            "'Reason code: ' + code",                                         "''"],
  ['values mutated / aliased',         'vm.values = values;',                                            'vm.values = result.raw;'],
  ['draft label dropped',              "(status === 'draft' ? 'draft (demo)' : status)",                 'status'],
  ['unusable result treated as ok',    "if (result.status !== 'ok') {",                                  'if (false) {'],
  ['rendererOptions not copies',       'return { values: copyValues(vm.values), notes: copyValues(vm.notes) };', 'return { values: vm.values, notes: vm.notes };'],
];

function runPrefillSection(env) {
  const src = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');
  prefillSuite(loadFill(src), env);
  assert.ok(PREFILL_MUTATIONS.length >= 6);
  for (const [name, find, replace] of PREFILL_MUTATIONS) {
    assert.strictEqual(src.split(find).length - 1, 1, `mutation "${name}": the text to change must occur exactly once in ui/fill.js`);
    let caught = false;
    try { prefillSuite(loadFill(src.replace(find, () => replace)), env); } catch (e) { caught = true; }
    assert.ok(caught, `mutation "${name}" was not caught`);
  }
}

function buildPrefillEnv() {
  const { resolveContext } = require('../runtime/context.js');
  const { prefill } = require('../runtime/prefill.js');
  const { orderLikeWords } = require('../runtime/explain.js');
  const R = require('../../ui/renderer.js');
  const forms = {};
  for (const id of ['body-temperature', 'hba1c', 'blood-pressure']) forms[id] = JSON.parse(fs.readFileSync(path.join(ROOT, 'forms', 'drafts', id + '.json'), 'utf8'));
  const bundles = fs.readdirSync(path.join(ROOT, 'fixtures', 'bundles')).filter(f => f.endsWith('.json') && f !== 'manifest.json').sort()
    .map(f => [f, path.join(ROOT, 'fixtures', 'bundles', f)]).concat([['dm2-with-hba1c.json', path.join(ROOT, 'fixtures', 'prefill', 'dm2-with-hba1c.json')]]);
  const cases = [];
  for (const [name, file] of bundles) {
    const ctx = resolveContext(JSON.parse(fs.readFileSync(file, 'utf8')), { asOf: '2026-12-07' });
    for (const id of Object.keys(forms)) {
      const q = forms[id].questionnaire, r = prefill(q, ctx, { authored: '2026-12-07T10:00:00Z' });
      cases.push({ name: `${name} / ${id}`, form: q, result: JSON.parse(JSON.stringify({ demo: true, form: { id, version: forms[id].version, status: forms[id].status }, asOf: '2026-12-07', ...r })) });
    }
  }
  assert.strictEqual(cases.length, 21, 'seven bundles x three forms');
  return { cases, orderLikeWords, render: (q, opts) => R.renderHtml(q, opts) };
}

async function selftest() {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'fill.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');

  // 1. the real files are clean
  assert.deepStrictEqual(checkFile('html', html), [], 'ui/fill.html breaks a rule');
  assert.deepStrictEqual(checkFile('js', js), [], 'ui/fill.js breaks a rule');

  // 2. required shape of the page
  assert.ok(html.includes(BANNER), 'banner present');
  assert.ok(/<input[^>]*type="file"[^>]*accept="\.json,application\/json,application\/fhir\+json"/.test(html), 'file input with the agreed accept list');
  for (const id of ['vcf-status', 'vcf-suggestions', 'vcf-form', 'vcf-response']) assert.ok(new RegExp(`id="${id}"`).test(html), `container ${id}`);
  assert.ok(/id="vcf-status"[^>]*aria-live="polite"/.test(html) || /aria-live="polite"[^>]*id="vcf-status"/.test(html), 'vcf-status is a live region');
  const srcs = [...html.matchAll(/<script\b[^>]*\ssrc="([^"]*)"/g)].map(x => x[1]);
  assert.deepStrictEqual(srcs, ALLOWED_SRC, 'exactly the two scripts, in order');
  assert.strictEqual((html.match(/<script\b/g) || []).length, 2, 'exactly two script tags');
  assert.strictEqual(path.basename(srcs[0]), 'renderer.js');
  const fill = require('../../ui/fill.js');
  assert.deepStrictEqual(Object.keys(fill).sort(), ['parseBundleText', 'prefillSummaryHtml', 'prefillView', 'rendererOptions', 'start', 'suggestionsHtml', 'suggestionsView'], 'VCFFill exports start plus the d2 and d3 view functions');
  assert.strictEqual(fill.start({}), undefined, 'start is still a no-op (wiring arrives in T-072d4)');
  const syn = spawnSync(process.execPath, ['--check', path.join(ROOT, 'ui', 'fill.js')], { encoding: 'utf8' });
  assert.strictEqual(syn.status, 0, 'node --check ui/fill.js: ' + syn.stderr);

  // 3. deliberate violations: each must be caught by its own rule (and the clean file by none)
  const cases = [
    ['eval',            'js',   js + '\neval("1");'],
    ['new-function',    'js',   js + '\nnew Function("return 1");'],
    ['document-write',  'js',   js + '\ndocument.write("x");'],
    ['string-timer',    'js',   js + '\nsetTimeout("go()", 5);'],
    ['string-timer',    'js',   js + '\nsetInterval(`go()`, 5);'],
    ['http-url',        'js',   js + '\nvar u = "https://example.org/x";'],
    ['http-url',        'html', html.replace('</main>', '<img src="http://example.org/a.png"></main>')],
    ['local-storage',   'js',   js + '\nvar s = localStorage;'],
    ['session-storage', 'js',   js + '\nvar s = sessionStorage;'],
    ['cookie',          'js',   js + '\nvar c = document.cookie;'],
    ['xhr',             'js',   js + '\nnew XMLHttpRequest();'],
    ['websocket',       'js',   js + '\nnew WebSocket("/x");'],
    ['dynamic-import',  'js',   js + '\nimport("/ui/x.js");'],
    ['fetch-path',      'js',   js + '\nfetch(url);'],
    ['fetch-path',      'js',   js + '\nfetch("//other/x");'],
    ['fetch-path',      'js',   js + '\nfetch("x/y");'],
    ['on-attribute',    'html', html.replace('<h1>', '<h1 onclick="x()">')],
    ['on-attribute',    'html', html.replace('<h1>', "<h1 onmouseover='x()'>")],
    ['inline-script',   'html', html.replace('</main>', '<script>var a=1;</script></main>')],
    ['banner-missing',  'html', html.replace(BANNER, 'Hello.')],
    ['script-src',      'html', html.replace('/ui/fill.js', '/ui/other.js')],
    ['script-src',      'html', html.replace('/ui/renderer.js', '/ui/preview.html')],
    ['script-src',      'html', html.replace('src="/ui/fill.js"', 'src=/ui/other.js')],
  ];
  for (const [code, kind, text] of cases) assert.ok(checkFile(kind, text).includes(code), `rule ${code} did not catch its violation`);
  assert.ok(cases.length >= 8);
  const codes = new Set(cases.map(c => c[0]));
  for (const [code] of RULES) assert.ok(codes.has(code), `rule ${code} has no deliberate violation`);
  for (const code of ['fetch-path', 'banner-missing', 'script-src']) assert.ok(codes.has(code));
  // allowed forms stay allowed
  assert.deepStrictEqual(checkFile('js', js + '\nfetch("/suggest", { method: "POST" });\nfetch(\'/prefill?formId=x\');'), [], 'literal relative fetch is fine');

  // 4. smoke test: the real server serves the two files with the F-036 CSP; preview.html stays unserved
  const { createServer, UI_CSP } = require('../server/app.js');
  const server = createServer({});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    for (const [name, type] of [['fill.html', 'text/html'], ['fill.js', 'text/javascript'], ['renderer.js', 'text/javascript']]) {
      const r = await get(port, '/ui/' + name);
      assert.strictEqual(r.status, 200, `GET /ui/${name}`);
      assert.ok(r.headers['content-type'].startsWith(type), `type of ${name}`);
      assert.strictEqual(r.headers['content-security-policy'], UI_CSP, `CSP on ${name}`);
      assert.strictEqual(r.body, fs.readFileSync(path.join(ROOT, 'ui', name), 'utf8'), `${name} served byte for byte`);
    }
    assert.strictEqual((await get(port, '/ui/preview.html')).status, 404, 'preview.html is still not served');
  } finally { await new Promise(r => server.close(r)); }

  // 5. T-072d2: the pure suggestions view (fixtures through the real runtime, hand-built results, hostile strings, order-like words, mutations)
  runViewSection(buildViewEnv());

  // 6. T-072d3: the pure prefill view (real prefill results for every bundle x starter form, hand-built results, hostile strings, wording, mutations)
  runPrefillSection(buildPrefillEnv());

  console.log('ui-check selftest OK');
}

module.exports = { checkFile, RULES, BANNER, ALLOWED_SRC };

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/ui-check.js --selftest');
}

#!/usr/bin/env node
'use strict';
// Static guard for the Fill page (T-072d1, F-037) and the tests of its later pieces (d2 to d5 add sections here).
// Section 5 (T-072d2, F-038): the pure suggestions view of ui/fill.js (parseBundleText, suggestionsView, suggestionsHtml) with mutation checks.
// Section 6 (T-072d3, F-039): the pure prefill view (prefillView, prefillSummaryHtml, rendererOptions) with mutation checks.
// Section 7 (T-072d4, F-040): createFillApp (file -> POST /suggest -> suggestions) against the real server, a minimal fake doc and a real fetch, with mutation checks.
// Section 8 (T-072d5, F-041): opening a suggestion (POST /prefill + GET questionnaire -> summary + VCFRenderer.mount) against the real server, a recording renderer and the real renderer's refusals, with mutation checks.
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

// ---- T-072d4: createFillApp, file -> suggestions (F-040) -------------------------------------------------------------------
// Honest limit: the fake `doc` below is minimal (text, innerHTML, listeners, attributes). The real DOM is checked by hand in T-072e.
function fakeDoc() {
  const log = { statuses: [], statusHtmlWrites: 0 };
  const ids = ['vcf-file', 'vcf-status', 'vcf-suggestions', 'vcf-form', 'vcf-response'], els = {};
  for (const id of ids) {
    const e = { id, files: [], listeners: {}, parentNode: null, _text: '', _html: '',
      get textContent() { return e._text; }, set textContent(v) { e._text = String(v); if (id === 'vcf-status') log.statuses.push(String(v)); },
      get innerHTML() { return e._html; }, set innerHTML(v) { if (id === 'vcf-status') log.statusHtmlWrites++; e._html = String(v); e._mount = null; },
      querySelector(sel) { return sel === '.vcf-mount' && e._html.includes('class="vcf-mount"') ? (e._mount = e._mount || { isMount: true }) : null; },
      addEventListener(t, f) { (e.listeners[t] = e.listeners[t] || []).push(f); },
      dispatch(t, ev) { return Promise.all((e.listeners[t] || []).map(f => f(ev))); },
      getAttribute() { return null; } };
    els[id] = e;
  }
  const doc = { els, log, getElementById: id => els[id] || null };
  for (const k of ['localStorage', 'sessionStorage', 'cookie']) Object.defineProperty(doc, k, { get() { throw new Error('the page touched ' + k); } });
  return doc;
}
const choose = (doc, text) => { doc.els['vcf-file'].files = text === null ? [] : [{ name: 'record.json', text: () => Promise.resolve(text) }]; return doc.els['vcf-file'].dispatch('change', {}); };
const buttonTarget = html => {   // a fake click target for the first Open form button, with a child to prove the walk up
  const m = html.match(/<button[^>]*data-form-id="([^"]*)" data-form-version="([^"]*)"/);
  if (!m) return null;
  const btn = { getAttribute: n => n === 'data-form-id' ? m[1] : n === 'data-form-version' ? m[2] : null, parentNode: null };
  return { getAttribute: () => null, parentNode: btn };
};
function recorder(base, o = {}) {   // a real fetch against the real server, recording each request
  const calls = []; let n = 0, release = () => {};
  const gate = o.holdFirst ? new Promise(r => { release = r; }) : null;   // holdFirst: the first answer waits until release() is called, so no timer decides the order
  return { calls, release, fetch: async (p, init) => {
    const mine = ++n; calls.push({ path: p, method: init && init.method, type: init && init.headers && init.headers['Content-Type'], body: init && init.body });
    const res = await fetch(base + (o.rewrite ? o.rewrite(p) : p), o.body === undefined ? init : { ...init, body: o.body });
    const text = await res.text();
    if (o.delayFirstMs && mine === 1) await new Promise(r => setTimeout(r, o.delayFirstMs));
    if (gate && mine === 1) await gate;
    return new Response(text, { status: res.status });
  } };
}
const stub = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

async function appSuite(F, env) {
  const must = (cond, msg) => assert.ok(cond, msg);
  const T = env.texts, sugOf = d => d.els['vcf-suggestions'].innerHTML, statusOf = d => d.els['vcf-status'].textContent;
  const fixedStatuses = new Set();
  const make = (fetchFn, extra = {}) => { const d = fakeDoc(), opened = []; F.createFillApp({ doc: d, fetch: fetchFn, onOpen: x => opened.push(x), ...extra }).start(); return { d, opened }; };

  // 1. fever without a temperature: one request, a DEMO-labelled body-temperature card; the click reaches onOpen with the stored bundle text
  { const rec = recorder(env.base), { d, opened } = make(rec.fetch);
    await choose(d, T.feverNo);
    must(rec.calls.length === 1 && rec.calls[0].path === '/suggest' && rec.calls[0].method === 'POST' && rec.calls[0].type === 'application/json' && rec.calls[0].body === T.feverNo, 'one POST /suggest with the file text');
    const html = sugOf(d);
    must(html.includes('class="vcf-demo"') && html.includes('data-form-id="body-temperature"') && html.includes('data-form-version="1"') && statusOf(d) === 'Done.', 'DEMO-labelled body-temperature card');
    d.log.statuses.forEach(x => fixedStatuses.add(x));
    must(opened.length === 0, 'nothing opened before a click');
    await d.els['vcf-suggestions'].dispatch('click', { target: buttonTarget(html) });
    must(opened.length === 1 && opened[0].formId === 'body-temperature' && opened[0].formVersion === 1 && opened[0].bundleText === T.feverNo, 'onOpen gets form id, version and the bundle text');
    await d.els['vcf-suggestions'].dispatch('click', { target: { getAttribute: () => null, parentNode: null } });
    await d.els['vcf-suggestions'].dispatch('click', {});
    must(opened.length === 1, 'a click elsewhere opens nothing');
  }
  // 2. fever with a recent temperature: no card, one suppressed entry
  { const rec = recorder(env.base), { d } = make(rec.fetch);
    await choose(d, T.feverRecent);
    const html = sugOf(d);
    must(!html.includes('class="vcf-open"') && html.includes('Not suggested, and why') && html.includes('body-temperature'), 'no card, one suppressed entry');
    d.log.statuses.forEach(x => fixedStatuses.add(x));
  }
  // 3. empty bundle
  { const rec = recorder(env.base), { d } = make(rec.fetch);
    await choose(d, T.empty);
    must(sugOf(d).includes('No form suggested for this file.') && !sugOf(d).includes('class="vcf-open"'), 'none');
  }
  // 4. bad files are refused before any request
  for (const bad of ['{"resourceType":"Patient"}', '', '{', '[]', '   ']) {
    const rec = recorder(env.base), { d } = make(rec.fetch);
    await choose(d, bad);
    must(rec.calls.length === 0, 'a bad file sends nothing: ' + JSON.stringify(bad));
    must(statusOf(d) === F.parseBundleText(bad).error.message && sugOf(d) === '', 'a bad file shows its own message: ' + JSON.stringify(bad));
    d.log.statuses.forEach(x => fixedStatuses.add(x));
  }
  // 5. choosing a new file clears the old suggestions, form and response; a cleared button no longer opens anything
  { const rec = recorder(env.base), { d, opened } = make(rec.fetch);
    await choose(d, T.feverNo);
    const oldTarget = buttonTarget(sugOf(d));
    d.els['vcf-form'].innerHTML = '<p>old form</p>'; d.els['vcf-response'].innerHTML = '<p>old response</p>';
    await choose(d, '{"resourceType":"Patient"}');
    must(sugOf(d) === '' && d.els['vcf-form'].innerHTML === '' && d.els['vcf-response'].innerHTML === '', 'a new file clears suggestions, form and response');
    await d.els['vcf-suggestions'].dispatch('click', { target: oldTarget });
    must(opened.length === 0, 'the old bundle text is gone: an old click opens nothing');
    d.els['vcf-form'].innerHTML = '<p>old form</p>'; d.els['vcf-response'].innerHTML = '<p>old response</p>';
    await choose(d, null);
    must(d.els['vcf-form'].innerHTML === '' && d.els['vcf-response'].innerHTML === '' && statusOf(d) === '', 'cancelling the picker clears too');
  }
  // 6. stale response: the first answer arrives after the second file was chosen and must be ignored
  { const rec = recorder(env.base, { holdFirst: true }), { d } = make(rec.fetch);
    const pA = choose(d, T.feverNo);
    for (let i = 0; i < 400 && rec.calls.length < 1; i++) await new Promise(r => setTimeout(r, 5));   // choose again only once the first request is in flight
    await choose(d, T.empty);   // the second answer is drawn first
    rec.release();               // only now does the first answer arrive, late
    await pA;
    must(rec.calls.length === 2 && rec.calls[0].body === T.feverNo, 'both requests were really sent, the first one slow');
    must(sugOf(d).includes('No form suggested for this file.') && !sugOf(d).includes('vcf-demo') && statusOf(d) === 'Done.', 'only the latest answer is shown');
  }
  // 7. server errors: only error.message is shown, escaped by textContent, never a body or a stack
  { const exp404 = 'no such route';
    let { d } = make(recorder(env.base, { rewrite: () => '/nope' }).fetch);
    await choose(d, T.feverNo);
    must(statusOf(d) === exp404 && sugOf(d) === '', 'real 404 shows its message');
    const direct = await fetch(env.base + '/suggest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    const exp400 = (await direct.json()).error.message;
    ({ d } = make(recorder(env.base, { body: '{' }).fetch));
    await choose(d, T.feverNo);
    must(direct.status === 400 && statusOf(d) === exp400, 'real 400 shows its message');
    for (const [code, message] of [[413, 'request body is too large'], [415, 'send JSON'], [404, 'no such route'], [400, 'bad asOf']]) {
      ({ d } = make(stub(code, { error: { code: 'x', message } })));
      await choose(d, T.feverNo);
      must(statusOf(d) === message && sugOf(d) === '', `${code} shows its message`);
    }
    ({ d } = make(stub(500, { error: { code: 'internal', message: 'internal error', stack: 'at secret.js:1:1' } })));
    await choose(d, T.feverNo);
    must(statusOf(d) === 'internal error' && !d.log.statuses.join(' ').includes('secret'), 'no stack, no code');
    ({ d } = make(stub(502, '<html>Bad gateway</html>')));
    await choose(d, T.feverNo);
    must(statusOf(d) === 'The server answered with status 502.' && !statusOf(d).includes('<'), 'a non-JSON error body is not shown');
    ({ d } = make(stub(400, { error: { code: 'x', message: HOSTILE[0] } })));
    await choose(d, T.feverNo);
    must(statusOf(d) === HOSTILE[0] && d.log.statusHtmlWrites === 0, 'the message is set as text, never as HTML');
    const hostile = { status: 'ok', asOf: '2026-12-07', demo: true, suggestions: [{ format: 'vcf/suggestion/1', formId: HOSTILE[1], formVersion: 1, relationshipId: HOSTILE[0], relationshipVersion: 1, matched: [HOSTILE[2]], missing: [], evidence: [], reviewState: 'proposed', demo: true, text: HOSTILE[0] }], suppressed: [], gaps: [], skipped: [] };
    ({ d } = make(stub(200, hostile)));
    await choose(d, T.feverNo);
    must(sugOf(d).includes('class="vcf-demo"') && !/<img/i.test(sugOf(d)) && !/<script/i.test(sugOf(d)), 'hostile strings in an answer are escaped');
    ({ d } = make(stub(200, 'oops')));
    await choose(d, T.feverNo);
    must(sugOf(d).includes('Not enough information to decide.') && !sugOf(d).includes('class="vcf-open"'), 'an unreadable 200 is insufficient-context, never a guess');
    const big = '{"resourceType":"Bundle","x":"' + 'a'.repeat(1000001) + '"}';
    let rec = recorder(env.base); ({ d } = make(rec.fetch));
    await choose(d, big);
    must(rec.calls.length === 0 && statusOf(d) === F.parseBundleText(big).error.message, 'over 1,000,000 bytes: refused here, nothing sent');
    ({ d } = make(stub(413, { error: { code: 'payload-too-large', message: 'request body is too large' } }), { maxBytes: 3000000 }));
    await choose(d, big);
    must(statusOf(d) === 'request body is too large', 'with a higher local limit, the server\'s 413 message is shown');
  }
  // 8. the server is gone
  { const rec = recorder(env.closedBase), { d } = make(rec.fetch);
    await choose(d, T.feverNo);
    must(statusOf(d) === 'Cannot reach the VCF server.' && sugOf(d) === '' && rec.calls.length === 1, 'unreachable server');
    d.log.statuses.forEach(x => fixedStatuses.add(x));
    const { d: d2 } = make(async () => { throw new Error('boom secret'); });
    await choose(d2, T.feverNo);
    must(statusOf(d2) === 'Cannot reach the VCF server.' && !d2.log.statuses.join(' ').includes('secret'), 'a thrown error is not shown');
    const { d: d3 } = make(rec.fetch); d3.els['vcf-file'].files = [{ text: () => Promise.reject(new Error('x')) }];
    await d3.els['vcf-file'].dispatch('change', {});
    must(statusOf(d3) === 'The file could not be read.', 'a file that cannot be read');
    d3.log.statuses.forEach(x => fixedStatuses.add(x));
  }
  // 9. setup errors and the browser entry
  for (const bad of [undefined, null, {}, { doc: fakeDoc() }, { fetch: () => 1 }, { doc: { getElementById: () => null }, fetch: () => 1 }]) assert.throws(() => F.createFillApp(bad), { name: 'TypeError' });   // by name: fill.js runs in its own vm realm
  assert.strictEqual(F.start({}), undefined);
  // 10. the page's own status words have no order-like word
  fixedStatuses.delete('');
  const words = env.orderLikeWords([...fixedStatuses].filter(x => !Object.values(env.parseMessages).includes(x)).join(' '));
  assert.deepStrictEqual(words, [], 'status wording has order-like words: ' + words.join(', '));
  must(fixedStatuses.has('Reading the file…') && fixedStatuses.has('Checking the file…') && fixedStatuses.has('Done.') && fixedStatuses.has('Cannot reach the VCF server.'), 'the fixed status sample holds the page wording');
}

const APP_MUTATIONS = [
  ['stale-response guard off',          'return my !== token;',                       'return false;'],
  ['bad file still sent',               'if (!p.ok) {',                               'if (false) {'],
  ['old form not cleared',              "formEl.innerHTML = '';",                     ''],
  ['old bundle text kept',              'bundleText = null;',                         ''],
  ['server message replaced by the body', "if (isObj(j) && isObj(j.error) && typeof j.error.message === 'string') return j.error.message;", 'return bodyText;'],
  ['escaping off',                      'function esc(x) {',                          'function esc(x) { return String(x);'],
  ['onOpen not called',                 'onOpen({ formId:',                           'void ({ formId:'],
  ['unreachable message dropped',       "'Cannot reach the VCF server.'",             "'Error.'"],
];

async function runAppSection(env) {
  const src = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');
  await appSuite(loadFill(src), env);
  assert.ok(APP_MUTATIONS.length >= 6);
  for (const [name, find, replace] of APP_MUTATIONS) {
    assert.strictEqual(src.split(find).length - 1, 1, `mutation "${name}": the text to change must occur exactly once in ui/fill.js`);
    let caught = false;
    try { await appSuite(loadFill(src.replace(find, () => replace)), env); } catch (e) { caught = true; }
    assert.ok(caught, `mutation "${name}" was not caught`);
  }
}

// ---- T-072d5: open a suggestion -> prefill -> questionnaire -> form (F-041) ----------------------------------------------
const REAL_RENDERER = require('../../ui/renderer.js');
function twoPatients(emptyText) {   // the empty bundle plus a second Patient: the server cannot say whose data to use (insufficient-context)
  const b = JSON.parse(emptyText), p2 = JSON.parse(JSON.stringify(b.entry[0]));
  p2.resource.id = 'pt-second'; if (p2.fullUrl) p2.fullUrl = 'urn:uuid:pt-second';
  b.entry.push(p2); return JSON.stringify(b);
}
const click = (d, formId, version) => d.els['vcf-suggestions'].dispatch('click', { target: { parentNode: null,
  getAttribute: n => n === 'data-form-id' ? formId : n === 'data-form-version' ? (version === undefined ? '' : String(version)) : null } });
function recRenderer(o = {}) { const calls = []; return { calls, mount(root, q, opts) { calls.push({ root, q, o: opts }); if (o.throws) throw o.throws; return {}; } }; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function openSuite(F, env) {
  const must = (cond, msg) => assert.ok(cond, msg);
  const T = env.texts, statusOf = d => d.els['vcf-status'].textContent, formOf = d => d.els['vcf-form'].innerHTML, respOf = d => d.els['vcf-response'].innerHTML;
  const seen = new Set(), keep = d => d.log.statuses.forEach(x => seen.add(x));
  const makeOpen = (fetchFn, renderer) => { const d = fakeDoc(); F.createFillApp({ doc: d, fetch: fetchFn, renderer }).start(); return d; };
  const real = (p, init) => fetch(env.base + p, init);
  const route = over => async (p, init) => { for (const [pre, fn] of over) if (p.startsWith(pre)) return fn(p, init); return real(p, init); };
  const json = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const direct = async (formId, text) => (await real('/prefill?formId=' + formId + '&version=1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text })).json();

  // 1. body temperature from the Fever bundle: the three requests, an empty form in a labelled demo state
  { const rec = recorder(env.base), R = recRenderer(), d = makeOpen(rec.fetch, R);
    await choose(d, T.feverNo);
    await click(d, 'body-temperature', 1);
    must(rec.calls.map(c => c.method + ' ' + c.path).join('|') === 'POST /suggest|POST /prefill?formId=body-temperature&version=1|GET /forms/body-temperature/questionnaire?version=1', 'the three requests, in order');
    must(rec.calls[1].body === T.feverNo && rec.calls[1].type === 'application/json', 'only the stored bundle text is sent to /prefill');
    must(rec.calls.every(c => /^\/[^/]/.test(c.path)), 'every request goes to the page\'s own origin');
    must(R.calls.length === 1 && R.calls[0].q.resourceType === 'Questionnaire' && R.calls[0].q.url === 'urn:vcf:questionnaire:body-temperature', 'mount receives the form\'s Questionnaire');
    must(same(R.calls[0].o.values, {}) && same(R.calls[0].o.notes, {}), 'no observation: empty values and notes');
    must(formOf(d).includes('draft (demo)') && formOf(d).includes('Nothing was prefilled.') && formOf(d).includes('class="vcf-mount"'), 'the labelled DEMO state and the summary are shown above the form');
    must(R.calls[0].root === d.els['vcf-form'].querySelector('.vcf-mount'), 'the form is mounted in its own holder, not over the summary');
    must(statusOf(d) === 'Form ready. Nothing was prefilled.', 'status: form ready, nothing prefilled');
    R.calls[0].o.onResponse({});
    must(statusOf(d) === 'Response ready. Saved nowhere: use the download link.', 'onResponse sets the status');
    keep(d);
  }
  // 2. HbA1c from the DM2 file: value 8.2 and a note built from the server's own source date and age (no hard-coded age)
  { const rec = recorder(env.base), R = recRenderer(), d = makeOpen(rec.fetch, R);
    await choose(d, T.dm2Hba1c);
    await click(d, 'hba1c', 1);
    const src = (await direct('hba1c', T.dm2Hba1c)).prefilled[0].source;
    must(typeof src.ageDays === 'number' && src.date && src.observationId, 'the server gives a source with date, age and id');
    must(R.calls.length === 1 && R.calls[0].q.url === 'urn:vcf:questionnaire:hba1c', 'mount receives the HbA1c Questionnaire');
    must(same(R.calls[0].o.values, { hba1c: '8.2' }), 'mount receives the value 8.2');
    must(R.calls[0].o.notes.hba1c === `Prefilled from Observation ${src.observationId}, ${src.date}, ${src.ageDays} days old: please check`, 'the note is built from the server\'s own date and age');
    must(formOf(d).includes('Prefilled values (please check)') && formOf(d).includes(src.date) && formOf(d).includes('>' + src.ageDays + '<'), 'the summary shows date and age');
    must(statusOf(d) === 'Form ready. Prefilled values are listed above (please check them).', 'status: prefilled');
    const html = REAL_RENDERER.renderHtml(R.calls[0].q, { values: R.calls[0].o.values, notes: R.calls[0].o.notes });
    must(html.includes('8.2') && html.includes('vcf-note'), 'the real renderer accepts exactly what the page passed');
    keep(d);
  }
  // 3. unknown form and unknown version: the server's own message, no form, no mount
  for (const [id, ver, msg] of [['nope', undefined, 'no usable form "nope"'], ['hba1c', 9, 'no usable form "hba1c" version 9']]) {
    const R = recRenderer(), d = makeOpen(recorder(env.base).fetch, R);
    await choose(d, T.dm2Hba1c); await click(d, id, ver);
    must(statusOf(d) === msg && formOf(d) === '' && R.calls.length === 0, `404 for ${id} ${ver}: shown as the server's message, no form`);
  }
  // 4. a bundle the server cannot read as one patient: the form is shown empty with the stated reason, never guessed values
  { const R = recRenderer(), d = makeOpen(recorder(env.base).fetch, R);
    await choose(d, T.twoPatients); await click(d, 'hba1c', 1);
    must(R.calls.length === 1 && same(R.calls[0].o.values, {}) && same(R.calls[0].o.notes, {}), 'an empty form');
    must(formOf(d).includes('Prefill is not available.') && formOf(d).includes('several Patients'), 'the reason is shown');
    must(statusOf(d) === 'Form ready. Nothing was prefilled.', 'status says nothing was prefilled');
    keep(d);
  }
  // 5. an odd server: status insufficient-context but values in `raw`: the form is still empty
  { const R = recRenderer(), d = makeOpen(route([['/prefill', json(200, { status: 'insufficient-context', reason: 'r', form: { id: 'hba1c', version: 1, status: 'draft' }, raw: { hba1c: '9.9' }, prefilled: [{ linkId: 'hba1c', text: 'A1c', source: { observationId: 'o', date: '2026-01-01', ageDays: 3 } }] })]]), R);
    await choose(d, T.dm2Hba1c); await click(d, 'hba1c', 1);
    must(R.calls.length === 1 && same(R.calls[0].o.values, {}) && same(R.calls[0].o.notes, {}), 'an unusable answer never prefills');
  }
  // 6. renderer refusals: shown with their code, no half-built form; other errors never leak their text
  { let exp = ''; try { REAL_RENDERER.mount({}, { resourceType: 'Observation' }, { values: { hba1c: '8.2' }, notes: { hba1c: 'x' } }); } catch (e) { exp = `The form could not be shown (${e.code}): ${e.message}`; }
    must(exp.startsWith('The form could not be shown (') , 'the real renderer refuses a non-Questionnaire');
    const d = makeOpen(route([['/forms/', json(200, { resourceType: 'Observation' })]]), REAL_RENDERER);
    await choose(d, T.dm2Hba1c); await click(d, 'hba1c', 1);
    must(statusOf(d) === exp && formOf(d) === '' && respOf(d) === '', 'a real renderer refusal is shown with its code, and no half-built form is left');
    const d2 = makeOpen(recorder(env.base).fetch, recRenderer({ throws: Object.assign(new Error('<b>y</b>'), { name: 'RendererError', code: 'bad-values' }) }));
    await choose(d2, T.dm2Hba1c); await click(d2, 'hba1c', 1);
    must(statusOf(d2) === 'The form could not be shown (bad-values): <b>y</b>' && formOf(d2) === '', 'a refusal message is set as text, and the form is cleared');
    const d3 = makeOpen(recorder(env.base).fetch, recRenderer({ throws: new Error('secret detail') }));
    await choose(d3, T.dm2Hba1c); await click(d3, 'hba1c', 1);
    must(statusOf(d3) === 'The form could not be shown.' && !d3.log.statuses.join(' ').includes('secret') && formOf(d3) === '', 'any other error is not leaked');
    keep(d3);
  }
  // 7. errors while opening: server messages only, unreachable, unreadable answers; nothing is mounted
  { const cases = [
      ['unreachable prefill', route([['/prefill', async () => { throw new Error('down secret'); }]]), 'Cannot reach the VCF server.'],
      ['unreachable questionnaire', route([['/forms/', async () => { throw new Error('down secret'); }]]), 'Cannot reach the VCF server.'],
      ['prefill 500 with a stack', route([['/prefill', json(500, { error: { code: 'internal', message: 'Internal error.', stack: 'at secret.js:1' } })]]), 'Internal error.'],
      ['prefill 200, not JSON', route([['/prefill', json(200, 'not json')]]), 'The server answered in a way this page does not understand.'],
      ['questionnaire 404', route([['/forms/', json(404, { error: { code: 'not-found', message: 'no usable form "hba1c"' } })]]), 'no usable form "hba1c"'],
      ['questionnaire 200, not JSON', route([['/forms/', json(200, '<html>')]]), 'The server answered in a way this page does not understand.'],
    ];
    for (const [name, f, expect] of cases) {
      const R = recRenderer(), d = makeOpen(f, R);
      await choose(d, T.dm2Hba1c); await click(d, 'hba1c', 1);
      must(statusOf(d) === expect && R.calls.length === 0 && formOf(d) === '', `${name}: ${expect}`);
      must(!d.log.statuses.join(' ').includes('secret'), `${name}: nothing leaked`);
      keep(d);
    }
  }
  // 8. no renderer on the page: said so, and nothing is requested; an empty form id requests nothing either
  { const rec = recorder(env.base), d = makeOpen(rec.fetch, undefined);
    await choose(d, T.dm2Hba1c); await click(d, 'hba1c', 1);
    must(statusOf(d) === 'The form display is not available on this page.' && rec.calls.length === 1, 'no renderer: said so, nothing requested');
    keep(d);
    const rec2 = recorder(env.base), R2 = recRenderer(), d2 = makeOpen(rec2.fetch, R2);
    await choose(d2, T.dm2Hba1c); await click(d2, '', 1);
    must(rec2.calls.length === 1 && R2.calls.length === 0, 'an empty form id requests nothing');
  }
  // 9. stale answers: opening another suggestion replaces the form; only the latest answer is used
  { let slow = true;
    const R = recRenderer(), d = makeOpen(route([['/prefill?formId=body-temperature', async (p, init) => { if (slow) { slow = false; await sleep(250); } return real(p, init); }]]), R);
    await choose(d, T.dm2Hba1c);
    const a = click(d, 'body-temperature', 1), b = click(d, 'hba1c', 1);
    await Promise.all([a, b]);
    must(R.calls.length === 1 && R.calls[0].q.url === 'urn:vcf:questionnaire:hba1c' && formOf(d).includes('Form hba1c'), 'only the latest suggestion\'s form is shown');
  }
  // 10. choosing a new file while a form is still being asked for: the late answer is dropped; a shown form is cleared
  { let slow = true;
    const R = recRenderer(), d = makeOpen(route([['/prefill', async (p, init) => { if (slow) { slow = false; await sleep(250); } return real(p, init); }]]), R);
    await choose(d, T.dm2Hba1c);
    const a = click(d, 'hba1c', 1);
    await choose(d, T.empty);
    await a;
    must(R.calls.length === 0 && formOf(d) === '' && statusOf(d) === 'Done.', 'a late answer for an old file is dropped');
    const R2 = recRenderer(), d2 = makeOpen(recorder(env.base).fetch, R2);
    await choose(d2, T.dm2Hba1c); await click(d2, 'hba1c', 1);
    must(formOf(d2) !== '', 'a form is shown');
    await choose(d2, T.empty);
    must(formOf(d2) === '' && respOf(d2) === '', 'a new file clears the form');
  }
  // 11. the page's own fixed status words: all produced above, none order-like
  const fixed = ['Opening the form…', 'Form ready. Nothing was prefilled.', 'Form ready. Prefilled values are listed above (please check them).', 'Response ready. Saved nowhere: use the download link.',
    'The form display is not available on this page.', 'The server answered in a way this page does not understand.', 'The form could not be shown.', 'Cannot reach the VCF server.'];
  for (const w of fixed) must(seen.has(w), 'the status "' + w + '" was produced');
  const words = env.orderLikeWords(fixed.join(' '));
  assert.deepStrictEqual(words, [], 'status wording has order-like words: ' + words.join(', '));
}

const OPEN_MUTATIONS = [
  ['notes dropped',                       'notes: ro.notes,',                                  'notes: {},'],
  ['values dropped',                      'values: ro.values,',                                'values: {},'],
  ['stale guard off',                     'return my !== openToken;',                          'return false;'],
  ['half-built form kept',                'clearForm();   // no half-built form',              ''],
  ['prefill error swallowed',             'if (pr.status !== 200) { setStatus(serverMessage(pr.body, pr.status)); return; }', 'if (pr.status !== 200) { return; }'],
  ['questionnaire error swallowed',       'if (qa.status !== 200) { setStatus(serverMessage(qa.body, qa.status)); return; }', 'if (qa.status !== 200) { return; }'],
  ['empty form shown as prefilled',       "var ro = vm.status === 'ok' ? rendererOptions(vm) : { values: {}, notes: {} };", 'var ro = { values: copyValues(j.raw), notes: copyValues(j.notes) };'],
  ['new file does not drop an open form', 'openToken++;   // an answer for a form that was asked for before this point is dropped\n', ''],
  ['default onOpen does nothing',         ': openForm;',                                       ': function () {};'],
];

async function runOpenSection(env) {
  const src = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');
  await openSuite(loadFill(src), env);
  assert.ok(OPEN_MUTATIONS.length >= 6);
  for (const [name, find, replace] of OPEN_MUTATIONS) {
    assert.strictEqual(src.split(find).length - 1, 1, `mutation "${name}": the text to change must occur exactly once in ui/fill.js`);
    let caught = false;
    try { await openSuite(loadFill(src.replace(find, () => replace)), env); } catch (e) { caught = true; }
    assert.ok(caught, `mutation "${name}" was not caught`);
  }
}

// ---- 9. T-073b: Observations download after a response is built (real server, recording renderer, stubs, mutations) -------------------
const EXTRACT_MUTATIONS = [
  ['subject left out of the request',   "'&subject=' + encodeURIComponent('Patient/' + subject)", "''"],
  ['no-subject message dropped',        'say(NO_SUBJECT); return Promise.resolve();',             'return Promise.resolve();'],
  ['stale answer guard off',            'if (my !== exToken) return;',                            ''],
  ['server message swallowed',          '{ say(serverMessage(r.body, r.status)); return; }',      '{ return; }'],
  ['unreachable not shown',             'if (r === null) { say(UNREACHABLE); return; }',          'if (r === null) { return; }'],
  ['message not escaped',               "'<p class=\"vcf-note\">' + esc(t) + '</p>'",              "'<p class=\"vcf-note\">' + t + '</p>'"]
];
async function extractSuite(F, env) {
  const must = (cond, msg) => assert.ok(cond, msg);
  const T = env.texts, respOf = d => d.els['vcf-response'].innerHTML;
  const real = (p, init) => fetch(env.base + p, init);
  const mk = (fetchFn, R) => { const d = fakeDoc(); F.createFillApp({ doc: d, fetch: fetchFn, renderer: R }).start(); return d; };
  const slow = ms => new Promise(r => setTimeout(r, ms));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const questionnaire = await (await real('/forms/body-temperature/questionnaire?version=1')).json();
  const num = q => { const f = it => (it.type === 'decimal' ? it : (it.item || []).map(f).find(Boolean)); return q.item.map(f).find(Boolean); };
  const built = REAL_RENDERER.buildResponse(questionnaire, { [num(questionnaire).linkId]: '38.5' }, { authored: '2026-12-08T10:00:00.000Z' });
  must(built.ok, 'the test response builds');
  const resp = built.response;
  const post = (path, body) => real(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const pid = (await (await post('/prefill?formId=body-temperature&version=1', T.feverNo)).json()).patientId;
  must(typeof pid === 'string' && pid !== '', '/prefill names the patient of the Fever bundle');
  const open = async (d, text) => { await choose(d, text); await click(d, 'body-temperature', 1); };

  // 1. real server: the link carries exactly the Bundle the server extracts
  { const rec = recorder(env.base), R = recRenderer(), d = mk(rec.fetch, R);
    await open(d, T.feverNo);
    must(R.calls.length === 1 && typeof R.calls[0].o.onResponse === 'function', 'mount receives onResponse');
    must(respOf(d) === '', 'no link before a response exists');
    await R.calls[0].o.onResponse(resp);
    const call = rec.calls[rec.calls.length - 1];
    must(call.method === 'POST' && call.path === '/extract?formId=body-temperature&version=1&subject=' + encodeURIComponent('Patient/' + pid), 'the extract request names form, version and subject: ' + call.path);
    must(call.body === JSON.stringify(resp) && call.type === 'application/json', 'only the built response is sent');
    must(rec.calls.every(c => /^\/[^/]/.test(c.path)), 'every request goes to the page\'s own origin');
    const m = respOf(d).match(/<a class="vcf-download-obs" download="observations-body-temperature\.json" href="data:application\/json;charset=utf-8,([^"]*)">Download Observations \(local file\)<\/a>/);
    must(m, 'a local download link is shown: ' + respOf(d).slice(0, 200));
    const shown = JSON.parse(decodeURIComponent(m[1]));
    const want = await (await post('/extract?formId=body-temperature&version=1&subject=' + encodeURIComponent('Patient/' + pid), JSON.stringify(resp))).json();
    must(same(shown, want.bundle) && shown.entry[0].resource.valueQuantity.value === 38.5 && shown.entry[0].resource.subject.reference === 'Patient/' + pid, 'the link holds the server\'s Observation Bundle');
    await choose(d, null); must(respOf(d) === '', 'a new file clears the link');
  }
  // 2. no patient in the file: said, and nothing is requested
  { const rec = recorder(env.base), R = recRenderer(), d = mk(rec.fetch, R);
    await open(d, T.twoPatients);
    const before = rec.calls.length;
    await R.calls[0].o.onResponse(resp);
    must(rec.calls.length === before, 'no /extract request without a subject');
    must(respOf(d).includes('The file names no patient') && !respOf(d).includes('vcf-download-obs'), 'the missing subject is said, no link');
    must(env.orderLikeWords(respOf(d)).length === 0, 'the wording has no order-like word');
  }
  // 3. server refusal, hostile message, unreachable, odd answers
  const stubbed = async (over, check) => {
    const R = recRenderer(), d = mk(async (p, init) => (p.startsWith('/extract') ? over(p, init) : real(p, init)), R);
    await open(d, T.feverNo); await R.calls[0].o.onResponse(resp); check(respOf(d), d);
  };
  const reply = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  await stubbed(reply(422, { error: { code: 'not-final', message: 'only a completed response can be extracted' } }), h => must(h.includes('only a completed response can be extracted') && !h.includes('vcf-download-obs'), '422 shows the server\'s message only'));
  await stubbed(reply(422, { error: { code: 'x', message: '<img src=x onerror=alert(1)>' } }), h => must(!h.includes('<img') && h.includes('&lt;img'), 'a hostile message is escaped'));
  await stubbed(reply(500, 'Error at /srv/app.js:12:3\n  at x'), h => must(h.includes('status 500') && !h.includes('/srv/app.js'), 'a non-JSON answer shows a fixed sentence, no stack'));
  await stubbed(async () => { throw new TypeError('fetch failed'); }, h => must(h.includes('Cannot reach the VCF server.') && !h.includes('vcf-download-obs'), 'unreachable is said'));
  await stubbed(reply(200, { status: 'nothing-to-extract' }), h => must(h.includes('No Observations could be made') && !h.includes('vcf-download-obs'), 'nothing to extract is said'));
  await stubbed(reply(200, 'not json'), h => must(h.includes('No Observations could be made'), 'a 200 that is not JSON is not a link'));
  // 4. two responses in a row: only the latest answer is shown
  { let n = 0; const R = recRenderer();
    const d = mk(async (p, init) => {
      if (!p.startsWith('/extract')) return real(p, init);
      const my = ++n; if (my === 1) await slow(80);
      return new Response(JSON.stringify({ status: 'ok', bundle: { resourceType: 'Bundle', type: 'collection', marker: my === 1 ? 'first-answer' : 'second-answer', entry: [] } }), { status: 200 });
    }, R);
    await open(d, T.feverNo);
    const a = R.calls[0].o.onResponse(resp), b = R.calls[0].o.onResponse(resp);
    await Promise.all([a, b]);
    must(respOf(d).includes('second-answer') && !respOf(d).includes('first-answer'), 'a slow earlier answer never replaces the latest one');
  }
}
async function runExtractSection(env) {
  const src = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');
  await extractSuite(loadFill(src), env);
  assert.ok(EXTRACT_MUTATIONS.length >= 6);
  for (const [name, find, replace] of EXTRACT_MUTATIONS) {
    assert.strictEqual(src.split(find).length - 1, 1, `mutation "${name}": the text to change must occur exactly once in ui/fill.js`);
    let caught = false;
    try { await extractSuite(loadFill(src.replace(find, () => replace)), env); } catch (e) { caught = true; }
    assert.ok(caught, `mutation "${name}" was not caught`);
  }
}

async function withAppServer(fn) {
  const os = require('os');
  const { createServer } = require('../server/app.js');
  const { createRelationship } = require('../relationships/store.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-ui-'));
  const servers = [];
  try {
    fs.mkdirSync(path.join(root, 'forms', 'drafts'), { recursive: true });
    for (const f of fs.readdirSync(path.join(ROOT, 'forms', 'drafts'))) fs.copyFileSync(path.join(ROOT, 'forms', 'drafts', f), path.join(root, 'forms', 'drafts', f));
    for (const d of ['released/forms', 'released/packages', 'relationships/reviewed']) fs.mkdirSync(path.join(root, d), { recursive: true });
    createRelationship({ id: 'fever-temperature', trigger: { anyOf: ['http://snomed.info/sct|386661006'],   // proposed, never reviewed; suppressed when a temperature is 7 days old or newer
      when: { not: { op: 'recency', concept: 'http://loinc.org|8310-5', state: 'within', days: 7 } } },
      form: { id: 'body-temperature', version: 1 }, rationale: 'Example only (draft / synthetic).', provenance: { source: 'ui-check selftest (synthetic)' }, createdBy: 'selftest-author' }, { root });
    const listen = async o => { const sv = createServer(o); servers.push(sv); await new Promise(r => sv.listen(0, '127.0.0.1', r)); return sv; };
    const live = await listen({ root, demo: true });
    const gone = await listen({ root, demo: true }); const gonePort = gone.address().port; await new Promise(r => gone.close(r));
    const rd = n => fs.readFileSync(path.join(ROOT, 'fixtures', 'bundles', n), 'utf8');
    const { orderLikeWords } = require('../runtime/explain.js');
    const parseMessages = {};
    for (const b of ['{"resourceType":"Patient"}', '', '{', '[]', '   ']) { const f = loadFill(fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8')); parseMessages[b] = f.parseBundleText(b).error.message; }
    await fn({ base: 'http://127.0.0.1:' + live.address().port, closedBase: 'http://127.0.0.1:' + gonePort, orderLikeWords, parseMessages,
      texts: { feverNo: rd('fever-no-temperature.json'), feverRecent: rd('fever-recent-temperature.json'), empty: rd('empty.json'),
        dm2Hba1c: fs.readFileSync(path.join(ROOT, 'fixtures', 'prefill', 'dm2-with-hba1c.json'), 'utf8'), twoPatients: twoPatients(rd('empty.json')) } });
  } finally {
    for (const sv of servers) if (sv.listening) await new Promise(r => sv.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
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
  assert.deepStrictEqual(Object.keys(fill).sort(), ['createFillApp', 'parseBundleText', 'prefillSummaryHtml', 'prefillView', 'rendererOptions', 'start', 'suggestionsHtml', 'suggestionsView'], 'VCFFill exports start, createFillApp and the d2 and d3 view functions');
  assert.strictEqual(fill.start({}), undefined, 'start does nothing without a document with getElementById');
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

  // 7. T-072d4: createFillApp against the real server (temp root: starter drafts + a proposed Fever relationship, demo on), a minimal fake doc and a real fetch
  await withAppServer(runAppSection);

  // 8. T-072d5: open a suggestion -> prefill -> questionnaire -> form (real server, recording renderer, real renderer refusal, mutations)
  await withAppServer(runOpenSection);

  // 9. T-073b: Observations download after a response is built (real server, recording renderer, stubs, 6 mutations)
  await withAppServer(runExtractSection);

  console.log('ui-check selftest OK');
}

module.exports = { checkFile, RULES, BANNER, ALLOWED_SRC };

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/ui-check.js --selftest');
}

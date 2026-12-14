#!/usr/bin/env node
'use strict';
// VCF CDS Hooks wrapper (T-074): patient-view or encounter-start (S20.05b) request -> link cards. Pure: no clock, no I/O, no network (the self-test aside).
//   discovery()                         -> the GET /cds-services body
//   bundleFromRequest(request, hook)    -> { bundle, patientId, asOf? }   (asOf: S20.05e3a, the caller's date from extension[EXT].asOf; hook: the called service's, patient-view by default; throws CdsError with status 400 or 412)
//   cardsFor(result, { baseUrl, titles }) -> { cards, extension }  (S20.05e1: extension says status, so no cards is never read as "nothing to suggest"; result is the T-062 suggestion result; form cards, then S20.05c pathway cards)
//   checkResponse(response)             -> list of problems with the CDS Hooks card shape used here (empty = clean)
// Rules (F-053): cards only link; there are never `suggestions`, `systemActions` or any write action. Only `prefetch` is read here:
// this module fetches nothing (S19.06: fhir-fetch.js fills missing prefetch first, from a listed fhirServer only). A missing, null or paged search result is 412,
// because "not sent" must not be read as "not on file".
// Self-test:  node src/server/cds-hooks.js --selftest
const R = require('../relationships/schema');

const SERVICE_ID = 'vcf-form-suggestions';
// a CDS Hooks service has one hook, so each hook is its own service (S20.05b); same prefetch and same cards
const SERVICES = { [SERVICE_ID]: 'patient-view', [`${SERVICE_ID}-encounter-start`]: 'encounter-start' };
const SEARCHES = { conditions: 'Condition', observations: 'Observation', responses: 'QuestionnaireResponse' };
const SOURCE_LABEL = 'VCF prototype (synthetic data only)';
const EXT = 'com.viberounds.recommendation';   // S20.05a: the card's facts for a client that is a program
const MAX_SUMMARY = 139;                       // CDS Hooks: under 140 characters
const FHIR_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;

class CdsError extends Error {
  constructor(status, code, message) { super(message); this.name = 'CdsError'; this.status = status; this.code = code; }
}
const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = x => typeof x === 'string' && x.length > 0;
const isDay = x => { if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return false; const d = new Date(`${x}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === x; };

function discovery() {
  const prefetch = { patient: 'Patient/{{context.patientId}}' };
  for (const [k, type] of Object.entries(SEARCHES)) prefetch[k] = `${type}?patient={{context.patientId}}`;
  return { services: Object.entries(SERVICES).map(([id, hook]) => ({ hook, id, title: 'VCF form suggestions (prototype)',
    description: 'Prototype, synthetic data only, not for clinical use. Links to forms, and names of pathways, that are available for the recorded conditions.', prefetch: { ...prefetch } })) };
}

function bundleFromRequest(request, hook = 'patient-view') {
  const bad = (code, message) => { throw new CdsError(400, code, message); };
  const missing = message => { throw new CdsError(412, 'missing-prefetch', message); };
  if (!isObj(request)) bad('bad-body', 'the request must be a JSON object');
  if (request.hook !== hook) bad('wrong-hook', `hook must be "${hook}"`);
  if (!isStr(request.hookInstance)) bad('bad-hook-instance', 'hookInstance is required');
  const context = request.context;
  if (!isObj(context) || !isStr(context.userId) || typeof context.patientId !== 'string' || !FHIR_ID.test(context.patientId)) bad('bad-context', 'context needs userId and a patientId that is a FHIR id');
  if (hook === 'encounter-start' && (typeof context.encounterId !== 'string' || !FHIR_ID.test(context.encounterId))) bad('bad-context', 'encounter-start context needs an encounterId that is a FHIR id');
  // S20.05e3a: a CDS Hooks call has no date; a caller in another time zone may name its own. A date that is wrong is refused, never replaced by ours.
  const own = isObj(request.extension) ? request.extension[EXT] : undefined;
  if (own !== undefined && (!isObj(own) || (own.asOf !== undefined && !isDay(own.asOf)))) bad('bad-as-of', `extension ${EXT}.asOf must be a real date like 2026-12-08`);
  const asOf = own && own.asOf;
  const patientId = context.patientId, prefetch = request.prefetch;
  if (!isObj(prefetch)) missing('prefetch is required; this service does not fetch from a FHIR server');

  // the Patient is optional (without it, age conditions stay undecided), but it must be the patient in context
  let patient = { resourceType: 'Patient', id: patientId };
  if (prefetch.patient !== undefined && prefetch.patient !== null) {
    if (!isObj(prefetch.patient) || prefetch.patient.resourceType !== 'Patient' || prefetch.patient.id !== patientId) bad('wrong-patient', 'prefetch.patient is not the patient in context');
    patient = prefetch.patient;
  }
  const entry = [{ resource: patient }];
  for (const [key, type] of Object.entries(SEARCHES)) {
    const set = prefetch[key];
    if (!isObj(set) || set.resourceType !== 'Bundle') missing(`prefetch.${key} must be a Bundle`);
    if (Array.isArray(set.link) && set.link.some(l => isObj(l) && l.relation === 'next')) missing(`prefetch.${key} is only one page of the results`);
    if (set.entry !== undefined && !Array.isArray(set.entry)) bad('bad-prefetch', `prefetch.${key}.entry must be a list`);
    for (const e of set.entry || []) if (isObj(e) && isObj(e.resource) && e.resource.resourceType === type) entry.push({ resource: e.resource });
  }
  return { bundle: { resourceType: 'Bundle', type: 'collection', entry }, patientId, ...(asOf === undefined ? {} : { asOf }) };
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const md = s => String(s).replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}[\]()<>#+!|~-]/g, '\\$&');   // authored text must not become markup or links

// S20.05c: a pathway card names a Marketplace pathway and carries its steps as data. VCF does not serve the pathway itself, so there is no link, and no action.
function pathwayCard(p) {
  const head = 'Consider the pathway "', tail = '" (available).';
  const label = p.demo ? R.DEMO_LABEL : '';
  const steps = p.steps ? p.steps.map((s, i) => `${i + 1}. ${md(s.label)}`).join('\n') : null;
  return {
    summary: label + head + cut(p.pathwayName, MAX_SUMMARY - label.length - head.length - tail.length) + tail,
    indicator: 'info',
    extension: { [EXT]: { kind: 'pathway', pathwayId: p.pathwayId, pathwayVersion: p.pathwayVersion, pathwayName: p.pathwayName, relationshipId: p.relationshipId,
      reviewState: p.reviewState, demo: p.demo, text: p.text, matched: p.matched, missing: p.missing, ...(p.reason === undefined ? {} : { reason: p.reason }), steps: p.steps } },
    source: { label: SOURCE_LABEL },
    detail: [md(p.text), ...(p.reason === undefined ? [] : [`Reason: ${md(p.reason)}`]), `Relationship ${md(p.relationshipId)} (${md(p.reviewState)}). Pathway version ${md(p.pathwayVersion)}.`,
      steps ? `Steps:\n${steps}` : 'Steps: not known.'].join('\n\n')
  };
}

function cardsFor(result, { baseUrl, titles = new Map() }) {
  return { cards: [...result.suggestions.map(s => {
    const title = titles.get(`${s.formId}@${s.formVersion}`) || s.formId;
    const label = s.demo ? R.DEMO_LABEL : '';
    const head = 'Consider the form "', tail = '" (available).';
    const evidence = s.evidence.map(e => `${md(e.type)}: ${md(e.ref)}`).join('; ') || 'none';
    return {
      summary: label + head + cut(title, MAX_SUMMARY - label.length - head.length - tail.length) + tail,
      indicator: 'info',
      extension: { [EXT]: { kind: 'form', formId: s.formId, formVersion: s.formVersion, relationshipId: s.relationshipId, relationshipVersion: s.relationshipVersion,
        reviewState: s.reviewState, demo: s.demo, text: s.text, matched: s.matched, missing: s.missing, evidence: s.evidence.map(e => ({ type: e.type, ref: e.ref })) } },
      source: { label: SOURCE_LABEL },
      detail: [md(s.text), `Relationship ${md(s.relationshipId)} version ${s.relationshipVersion} (${md(s.reviewState)}). Form version ${s.formVersion}.`, `Evidence: ${evidence}.`].join('\n\n'),
      links: [
        { label: 'Open the VCF form page', url: `${baseUrl}/ui/fill.html`, type: 'absolute' },
        { label: 'Questionnaire (JSON)', url: `${baseUrl}/forms/${encodeURIComponent(s.formId)}/questionnaire?version=${s.formVersion}`, type: 'absolute' }
      ]
    };
  }), ...(result.pathways || []).map(pathwayCard)],
    // S20.05e1: what a card list cannot say, as /suggest says it
    extension: { [EXT]: { status: result.status, ...(result.reason === undefined ? {} : { reason: result.reason }), asOf: result.asOf, demo: result.demo,
      gaps: result.gaps || [], suppressed: result.suppressed || [], skipped: result.skipped || [] } } };
}

function checkResponse(response) {
  const out = [];
  if (!isObj(response) || !Array.isArray(response.cards)) return ['cards must be a list'];
  for (const k of Object.keys(response)) if (k !== 'cards' && k !== 'extension') out.push(`unexpected field ${k}`);
  const all = isObj(response.extension) ? response.extension[EXT] : null;
  if (!isObj(all) || !['ok', 'insufficient-context'].includes(all.status) || !Array.isArray(all.gaps) || !Array.isArray(all.suppressed) || !Array.isArray(all.skipped)) out.push(`response extension ${EXT} is missing or incomplete`);
  response.cards.forEach((c, i) => {
    const p = m => out.push(`cards[${i}]: ${m}`);
    if (!isObj(c)) return p('not an object');
    if (!isStr(c.summary) || c.summary.length > MAX_SUMMARY) p('summary must be 1-139 characters');
    if (!['info', 'warning', 'critical'].includes(c.indicator)) p('bad indicator');
    if (!isObj(c.source) || !isStr(c.source.label)) p('source.label is required');
    if ('suggestions' in c || 'selectionBehavior' in c) p('a card must not carry actions');
    const x = isObj(c.extension) ? c.extension[EXT] : null;
    const common = isObj(x) && isStr(x.relationshipId) && isStr(x.reviewState) && typeof x.demo === 'boolean';
    if (common && x.kind === 'pathway') {
      if (!isStr(x.pathwayId) || !isStr(x.pathwayVersion) || !isStr(x.pathwayName) || !(x.steps === null || Array.isArray(x.steps))) p(`extension ${EXT} is missing or incomplete`);
      if (c.links !== undefined) p('a pathway card has no links');
      return;
    }
    if (!common || x.kind !== 'form' || !isStr(x.formId) || !Number.isInteger(x.formVersion) || !Number.isInteger(x.relationshipVersion) || !Array.isArray(x.evidence)) p(`extension ${EXT} is missing or incomplete`);
    if (!Array.isArray(c.links) || !c.links.length) p('links are required');
    else for (const l of c.links) if (!isObj(l) || !isStr(l.label) || !/^https?:\/\//.test(l.url || '') || !['absolute', 'smart'].includes(l.type)) p('bad link');
  });
  return out;
}

module.exports = { SERVICE_ID, SERVICES, EXT, CdsError, discovery, bundleFromRequest, cardsFor, checkResponse };

async function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const http = require('http');
  const FS = require('../forms/store');
  const { createServer } = require('./app');
  const { orderLikeWords } = require('../runtime/explain');
  const repo = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(repo, f), 'utf8'));
  const sample = () => read('fixtures/cds/fever-patient-view.json');
  const refused = (change, status) => { const r = sample(); change(r); assert.throws(() => bundleFromRequest(r), e => e instanceof CdsError && e.status === status, String(change)); };

  refused(r => { r.hook = 'order-select'; }, 400);
  refused(r => { r.hook = 'encounter-start'; r.context.encounterId = 'e1'; }, 400);   // not on the patient-view service
  const atStart = () => { const r = sample(); r.hook = 'encounter-start'; r.context.encounterId = 'enc-1'; return r; };
  assert.deepStrictEqual(bundleFromRequest(atStart(), 'encounter-start'), bundleFromRequest(sample()));
  for (const bad of [undefined, '../x']) { const r = atStart(); r.context.encounterId = bad; assert.throws(() => bundleFromRequest(r, 'encounter-start'), e => e.code === 'bad-context'); }
  assert.deepStrictEqual(discovery().services.map(s => s.hook), ['patient-view', 'encounter-start']);
  refused(r => { delete r.hookInstance; }, 400);
  for (const asOf of ['2026-02-30', 'today', 5, null]) refused(r => { r.extension = { [EXT]: { asOf } }; }, 400);
  refused(r => { r.extension = { [EXT]: 'x' }; }, 400);
  const dated = () => { const r = sample(); r.extension = { [EXT]: { asOf: '2026-12-08' } }; return r; };
  assert.strictEqual(bundleFromRequest(dated()).asOf, '2026-12-08');
  assert.ok(!('asOf' in bundleFromRequest(sample())));
  refused(r => { delete r.context.userId; }, 400);
  refused(r => { r.context.patientId = '../x'; }, 400);
  refused(r => { r.prefetch.patient.id = 'someone-else'; }, 400);
  refused(r => { delete r.prefetch; }, 412);
  for (const k of Object.keys(SEARCHES)) { refused(r => { delete r.prefetch[k]; }, 412); refused(r => { r.prefetch[k] = null; }, 412); }
  refused(r => { r.prefetch.observations.link = [{ relation: 'next', url: 'x' }]; }, 412);

  const long = cardsFor({ status: 'ok', asOf: null, demo: true, suggestions: [{ formId: 'f', formVersion: 1, relationshipId: 'r', relationshipVersion: 1, reviewState: 'proposed', demo: true, text: '[x](http://evil)', evidence: [] }] },
    { baseUrl: 'http://127.0.0.1:1', titles: new Map([['f@1', 'T'.repeat(300)]]) });
  assert.deepStrictEqual(checkResponse(long), []);
  assert.ok(long.cards[0].summary.startsWith(R.DEMO_LABEL));
  assert.ok(!long.cards[0].detail.includes('](http'), 'authored text cannot make a link');
  assert.ok(checkResponse({ ...long, cards: [{ ...long.cards[0], suggestions: [] }] }).length, 'an action is reported');
  assert.deepStrictEqual(long.cards[0].extension[EXT], { kind: 'form', formId: 'f', formVersion: 1, relationshipId: 'r', relationshipVersion: 1, reviewState: 'proposed', demo: true, text: '[x](http://evil)', matched: undefined, missing: undefined, evidence: [] });
  const bare = { ...long.cards[0] }; delete bare.extension;
  assert.deepStrictEqual(checkResponse({ ...long, cards: [bare] }), [`cards[0]: extension ${EXT} is missing or incomplete`]);

  const unsure = cardsFor({ status: 'insufficient-context', reason: 'why', asOf: '2026-12-15', demo: false, suggestions: [], gaps: [{ source: 's', code: 'c', message: 'm' }] }, { baseUrl: 'http://127.0.0.1:1' });
  assert.deepStrictEqual(checkResponse(unsure), []);
  assert.deepStrictEqual([unsure.cards, unsure.extension[EXT].status, unsure.extension[EXT].reason, unsure.extension[EXT].gaps.length], [[], 'insufficient-context', 'why', 1]);
  assert.ok(checkResponse({ cards: [] }).length, 'an answer that does not say its status is reported');
  const pw = { pathwayId: 'dm', pathwayVersion: '0.1.0', pathwayName: 'P'.repeat(300), relationshipId: 'r', reviewState: 'draft', demo: true, text: 't', steps: [{ id: 'a', label: '[x](http://evil)' }] };
  const pc = cardsFor({ status: 'ok', asOf: null, demo: true, suggestions: [], pathways: [pw] }, { baseUrl: 'http://127.0.0.1:1' });
  assert.deepStrictEqual(pc.cards.length, 1);
  assert.deepStrictEqual(checkResponse({ ...pc, extension: unsure.extension }), []);
  assert.ok(pc.cards[0].summary.length <= MAX_SUMMARY && pc.cards[0].summary.startsWith(R.DEMO_LABEL));
  assert.ok(!pc.cards[0].detail.includes('](http'), 'a step label cannot make a link');
  assert.deepStrictEqual([pc.cards[0].extension[EXT].steps, 'links' in pc.cards[0]], [pw.steps, false]);
  assert.ok(checkResponse({ ...unsure, cards: [{ ...pc.cards[0], suggestions: [] }] }).length);

  // the real server, demo mode, a starter draft and the demo slice (draft relations) in a temp folder
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-cds-'));
  FS.saveDraft(read('forms/drafts/body-temperature.json'), { root });
  const installDemoSlice = r => { const d = path.join(r, 'slices'); fs.mkdirSync(d, { recursive: true }); fs.copyFileSync(path.join(repo, 'fixtures', 'slices', 'fever-dm2.slice.json'), path.join(d, 'fever-dm2.slice.json')); fs.writeFileSync(path.join(d, 'installed.json'), JSON.stringify({ format: 'vcf/installed-slices/1', slices: ['when.fever-dm2.slice'], activated: ['fever-signals-body-temperature', 'type-2-diabetes-signals-hba1c'] })); };
  installDemoSlice(root);
  const servers = [];
  const open = async demo => { const s = createServer({ root, demo }); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return s.address().port; };
  const call = (port, method, p, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
    const rq = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let t = ''; res.setEncoding('utf8'); res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
    });
    rq.on('error', reject);
    rq.end(payload === null ? undefined : payload);
  });
  try {
    const port = await open(true), url = `/cds-services/${SERVICE_ID}`;
    const d = await call(port, 'GET', '/cds-services');
    assert.deepStrictEqual([d.status, d.json], [200, discovery()]);
    const res = await call(port, 'POST', url, sample());
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(checkResponse(res.json), []);
    assert.strictEqual(res.json.cards.length, 1);
    const card = res.json.cards[0];
    assert.deepStrictEqual([card.extension[EXT].formId, card.extension[EXT].formVersion, card.extension[EXT].demo], ['body-temperature', 1, true]);
    assert.ok(card.links[1].url.includes(`/forms/${card.extension[EXT].formId}/`), 'the data and the link name the same form');
    assert.strictEqual(card.links[0].url, `http://127.0.0.1:${port}/ui/fill.html`);
    assert.deepStrictEqual(orderLikeWords([card.summary, card.source.label, ...card.links.map(l => l.label)].join(' ')), []);
    const onDate = await call(port, 'POST', url, dated());
    assert.deepStrictEqual([onDate.status, onDate.json.extension[EXT].asOf], [200, '2026-12-08'], 'the caller\'s date is the one used');
    const startUrl = `${url}-encounter-start`;
    const started = await call(port, 'POST', startUrl, atStart());
    assert.deepStrictEqual([started.status, started.json], [200, res.json], 'the same patient gets the same cards from both hooks');
    assert.strictEqual((await call(port, 'POST', startUrl, sample())).status, 400, 'each service takes its own hook only');
    const none = sample(); none.prefetch.conditions.entry = [];
    assert.deepStrictEqual((await call(port, 'POST', url, none)).json.cards, []);
    const partial = sample(); delete partial.prefetch.observations;
    assert.strictEqual((await call(port, 'POST', url, partial)).status, 412);
    assert.strictEqual((await call(port, 'POST', '/cds-services/other', sample())).status, 404);
    assert.strictEqual((await call(port, 'GET', url)).status, 405);
    assert.deepStrictEqual((await call(await open(false), 'POST', url, sample())).json.cards, [], 'a draft relation never fires without demo');
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('cds-hooks selftest OK');
}

if (require.main === module && process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });

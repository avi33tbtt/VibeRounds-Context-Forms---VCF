#!/usr/bin/env node
'use strict';
// S5.04 / EMR-2: contract test for /suggest, /prefill and /extract with the EMR's own synthetic Bundles
// (fixtures/emr/, copied from the EMR repo, pinned by checksum). Starts a temp server on a loopback port
// chosen by the OS, in demo mode (no reviewed relationship exists yet, see S5.02), with a fixed clock.
// Run: node src/integration/emr-contract.js --selftest
const fs = require('fs'), path = require('path'), http = require('http'), crypto = require('crypto');
const assert = require('assert');
const { createServer } = require('../server/app');

const DIR = path.join(__dirname, '..', '..', 'fixtures', 'emr');
const ASOF = '2026-12-08';
const IDS = ['pt-dm2-a', 'pt-htn-b', 'pt-dm2htn-c', 'pt-fever-d'];
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');
const load = id => JSON.parse(read(id + '.json'));

function call(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, res => {
      let s = ''; res.on('data', c => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(s) }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

// the pt-dm2-a Bundle as a CDS Hooks prefetch (every search the service declares)
const prefetchOf = id => {
  const all = load(id).entry.map(e => e.resource), out = { patient: all.find(r => r.resourceType === 'Patient') };
  for (const [k, q] of Object.entries(require('../server/cds-hooks').discovery().services[0].prefetch)) {
    if (k !== 'patient') out[k] = { resourceType: 'Bundle', type: 'searchset', entry: all.filter(r => r.resourceType === q.split('?')[0]).map(resource => ({ resource })) };
  }
  return out;
};

async function run() {
  // 0. The copies are the EMR's files, unchanged.
  const pin = JSON.parse(read('PIN.json'));
  for (const id of IDS) assert.strictEqual(crypto.createHash('sha256').update(read(id + '.json')).digest('hex'), pin.sha256[id + '.json'], id + ': copy differs from the pin');
  for (const id of IDS) for (const e of load(id).entry) for (const k of ['effectiveDateTime', 'onsetDateTime']) {
    const v = e.resource[k]; if (typeof v === 'string' && v.includes('T')) assert.ok(/(Z|[+-]\d\d:\d\d)$/.test(v), `${id}: ${k} ${v} has a time but no offset (FHIR requires one; VCF then cannot read the date)`);
  }
  // S5.11: the shipped demo slice is installed but not activated, so this test installs and activates it in a temp folder
  const act = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vcf-contract-'));
  for (const n of fs.readdirSync(path.join(DIR, '..', '..', 'slices'))) fs.copyFileSync(path.join(DIR, '..', '..', 'slices', n), path.join(act, n));
  fs.writeFileSync(path.join(act, 'installed.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(act, 'installed.json'), 'utf8')), activated: ['fever-signals-body-temperature', 'type-2-diabetes-signals-hba1c'] }));
  const srv = createServer({ demo: true, slicesDir: act, now: () => new Date(ASOF + 'T06:40:26.807Z') });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
  try {
    const sug = id => call(port, 'POST', `/suggest?asOf=${ASOF}&patientId=${id}`, load(id));
    // 1. /suggest: the contract shape, and the expected answer per Bundle
    const want = { 'pt-dm2-a': { forms: ['hba1c'] }, 'pt-htn-b': { forms: [] }, 'pt-dm2htn-c': { forms: [], suppressed: 'hba1c' }, 'pt-fever-d': { forms: [], suppressed: 'body-temperature' } };
    for (const id of IDS) {
      const r = await sug(id); assert.strictEqual(r.status, 200, id); const j = r.json;
      assert.strictEqual(j.status, 'ok', id + ': ' + (j.reason || '')); assert.strictEqual(j.asOf, ASOF); assert.strictEqual(j.demo, true);
      for (const k of ['suggestions', 'suppressed', 'gaps', 'skipped']) assert.ok(Array.isArray(j[k]), `${id}: ${k} is a list`);
      assert.deepStrictEqual(j.gaps, [], id + ' has no undecided relationship');
      assert.deepStrictEqual(j.suggestions.map(s => s.formId), want[id].forms, id);
      for (const s of j.suggestions) { assert.strictEqual(s.format, 'vcf/suggestion/1'); assert.strictEqual(s.demo, true); assert.strictEqual(s.reviewState, 'draft'); assert.ok(s.text.startsWith('DEMO ')); }
      if (want[id].suppressed) assert.deepStrictEqual(j.suppressed.map(s => s.formId), [want[id].suppressed], id + ': a recent result suppresses the form (not suggested twice)');
    }
    // fever with no temperature on record is suggested (the other half of "not suggested twice")
    const noTemp = load('pt-fever-d'); noTemp.entry = noTemp.entry.filter(e => !(e.resource.resourceType === 'Observation' && e.resource.code.coding[0].code === '8310-5'));
    const ft = (await call(port, 'POST', `/suggest?asOf=${ASOF}&patientId=pt-fever-d`, noTemp)).json;
    assert.deepStrictEqual(ft.suggestions.map(s => s.formId), ['body-temperature']); assert.strictEqual(ft.suggestions[0].relationshipId, 'fever-signals-body-temperature');
    // S5.09d3b: these answers come from the connectome slices, and the server says so
    const health = (await call(port, 'GET', '/health')).json;
    assert.deepStrictEqual([health.relationshipSource, health.counts.relationships, health.problems.slices], ['slices', 2, []]);
    const rels = (await call(port, 'GET', '/relationships')).json.relationships;
    assert.deepStrictEqual(rels.map(x => [x.relationship.id, x.reviewState, x.demo]), [['fever-signals-body-temperature', 'draft', true], ['type-2-diabetes-signals-hba1c', 'draft', true]]);
    const card = (await call(port, 'POST', '/cds-services/vcf-form-suggestions', { hook: 'patient-view', hookInstance: '00000000-0000-4000-8000-000000000000', context: { userId: 'Practitioner/x', patientId: 'pt-dm2-a' }, prefetch: prefetchOf('pt-dm2-a') })).json;
    assert.ok(card.cards && card.cards.length === 1 && card.cards[0].detail.includes('signals'), 'CDS Hooks answers from the slices');
    // an altered slice suggests nothing and is reported, never replaced by the old files
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vcf-slices-'));
    for (const n of fs.readdirSync(path.join(DIR, '..', '..', 'slices'))) fs.writeFileSync(path.join(tmp, n), fs.readFileSync(path.join(DIR, '..', '..', 'slices', n), 'utf8').replace('"0.1.0"', '"0.1.1"'));
    const alt = createServer({ demo: true, slicesDir: tmp });
    await new Promise(r => alt.listen(0, '127.0.0.1', r));
    try {
      const h = (await call(alt.address().port, 'GET', '/health')).json;
      assert.deepStrictEqual([h.status, h.counts.relationships, h.problems.slices.map(x => x.reason)], ['degraded', 0, ['invalid-or-altered']]);
      assert.deepStrictEqual((await call(alt.address().port, 'POST', `/suggest?asOf=${ASOF}&patientId=pt-dm2-a`, load('pt-dm2-a'))).json.suggestions, []);
    } finally { alt.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    // 2. /prefill and 3. /extract, one form per scenario
    const cases = [['pt-dm2-a', 'hba1c', { hba1c: 8.2 }, '4548-4'], ['pt-htn-b', 'blood-pressure', { systolic: 148, diastolic: 92 }, '8480-6'], ['pt-fever-d', 'body-temperature', { 'body-temperature': 38.6 }, '8310-5']];
    for (const [id, form, values, firstCode] of cases) {
      const p = await call(port, 'POST', `/prefill?formId=${form}&asOf=${ASOF}&patientId=${id}`, load(id)); assert.strictEqual(p.status, 200, form);
      const j = p.json; assert.strictEqual(j.status, 'ok'); assert.strictEqual(j.patientId, id); assert.strictEqual(j.form.id, form);
      assert.deepStrictEqual(Object.fromEntries(j.prefilled.map(x => [x.linkId, x.value])), values, form + ' prefilled values');
      for (const x of j.prefilled) assert.ok(x.source && x.source.observationId && /^\d{4}-\d\d-\d\d/.test(x.source.date), form + ': every value names its source');
      assert.strictEqual(j.response.status, 'in-progress', 'a prefilled response is never final'); assert.deepStrictEqual(j.response.subject, { reference: 'Patient/' + id });
      const ex = `/extract?formId=${form}&subject=Patient/${id}`;
      const refused = await call(port, 'POST', ex, j.response); assert.strictEqual(refused.status, 422); assert.strictEqual(refused.json.error.code, 'not-final');
      const done = await call(port, 'POST', ex, { ...j.response, status: 'completed' }); assert.strictEqual(done.status, 200, form); assert.strictEqual(done.json.status, 'ok');
      assert.strictEqual(done.json.bundle.type, 'collection');
      const obs = done.json.bundle.entry.map(e => e.resource); assert.strictEqual(obs.length, Object.keys(values).length);
      assert.strictEqual(obs[0].code.coding[0].system, 'http://loinc.org'); assert.strictEqual(obs[0].code.coding[0].code, firstCode);
      for (const o of obs) { assert.strictEqual(o.resourceType, 'Observation'); assert.strictEqual(o.status, 'final'); assert.deepStrictEqual(o.subject, { reference: 'Patient/' + id }); assert.ok(o.valueQuantity && typeof o.valueQuantity.value === 'number'); }
    }
    // 4. Refusals use the contract's error shape
    const bad = await call(port, 'POST', `/prefill?formId=nope&asOf=${ASOF}`, load('pt-dm2-a')); assert.strictEqual(bad.status, 404); assert.ok(bad.json.error && typeof bad.json.error.code === 'string' && typeof bad.json.error.message === 'string');
  } finally { srv.close(); }
}

if (process.argv.includes('--selftest')) {
  run().then(() => { console.log('emr-contract selftest ok'); }, e => { console.error(e && e.stack || e); process.exit(1); });
} else console.log('Usage: node src/integration/emr-contract.js --selftest');

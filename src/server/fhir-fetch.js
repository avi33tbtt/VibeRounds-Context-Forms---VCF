#!/usr/bin/env node
'use strict';
// S19.06 (W12): fill a CDS Hooks request's missing prefetch from the caller's FHIR server. PROTOTYPE. Synthetic data only. Not for clinical use.
//   fillPrefetch(request, { servers, fetch }) -> the request, with each missing (or null) prefetch key read from request.fhirServer
// `fhirServer` comes from the caller, so it is used ONLY when it is exactly one of `servers` (VCF_FHIR_SERVERS, none by default): VCF can never be pointed at another address.
// The caller's fhirAuthorization token goes only there. No redirects, a time limit, a size limit, next pages only under the same base. Reads only; nothing is stored or logged.
// Any failure throws FetchError with words and no token; a partly read search is never used ("not read" must not become "not on file").
// Self-test:  node src/server/fhir-fetch.js --selftest
const CDS = require('./cds-hooks');

const MAX_PAGES = 20, MAX_BYTES = 5000000, TIMEOUT_MS = 10000;
const FHIR_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;
const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);

class FetchError extends Error { constructor(message) { super(message); this.name = 'FetchError'; } }
const trim = s => String(s).replace(/\/+$/, '');

// The list of allowed bases: https, or http on loopback; no user, query or fragment. A bad entry stops the start-up.
function serverList(entries) {
  return (entries || []).map(e => trim(e.trim())).filter(Boolean).map(e => {
    let u; try { u = new URL(e); } catch { throw new TypeError(`not a FHIR server URL: ${e}`); }
    const loop = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.username || u.password || u.search || u.hash || !(u.protocol === 'https:' || (u.protocol === 'http:' && loop))) throw new TypeError(`a FHIR server must be https (http only on loopback), without user, query or fragment: ${e}`);
    return trim(u.href);
  });
}

async function getJson(url, headers, fetchImpl, budget) {
  let r, text;
  try {
    r = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (r.ok) text = await r.text();
  } catch { throw new FetchError('the FHIR server could not be reached, redirected or did not answer in time'); }
  if (!r.ok) throw new FetchError(`the FHIR server answered ${r.status}`);
  if ((budget.left -= text.length) < 0) throw new FetchError('the FHIR server sent too much data');
  try { return JSON.parse(text); } catch { throw new FetchError('the FHIR server answer is not JSON'); }
}

async function search(base, query, headers, fetchImpl, budget) {
  const entry = [];
  let url = `${base}/${query}`;
  for (let page = 1; url; page++) {
    if (page > MAX_PAGES) throw new FetchError(`more than ${MAX_PAGES} pages`);
    const b = await getJson(url, headers, fetchImpl, budget);
    if (!isObj(b) || b.resourceType !== 'Bundle') throw new FetchError('a search answer is not a Bundle');
    entry.push(...(b.entry || []));
    const next = (b.link || []).find(l => l && l.relation === 'next');
    url = next ? new URL(next.url, base + '/').href : null;
    if (url && !url.startsWith(base + '/') && !url.startsWith(base + '?')) throw new FetchError('a next link points outside the FHIR server');
  }
  return { resourceType: 'Bundle', type: 'searchset', entry };
}

// A request that is wrong in some other way is returned unchanged: bundleFromRequest says what is wrong with it.
async function fillPrefetch(request, { servers = [], fetch: fetchImpl = fetch } = {}) {
  if (!servers.length || !isObj(request) || request.hook !== 'patient-view' || request.fhirServer === undefined) return request;
  const patientId = isObj(request.context) ? request.context.patientId : undefined;
  if (typeof patientId !== 'string' || !FHIR_ID.test(patientId)) return request;
  const given = request.prefetch === undefined || request.prefetch === null ? {} : request.prefetch;
  if (!isObj(given)) return request;
  const wanted = Object.entries(CDS.discovery().services[0].prefetch).filter(([k]) => given[k] === undefined || given[k] === null);
  if (!wanted.length) return request;
  const base = typeof request.fhirServer === 'string' ? trim(request.fhirServer) : '';
  if (!servers.includes(base)) throw new FetchError('fhirServer is not one this service is allowed to read from');
  const headers = { accept: 'application/fhir+json' };
  const auth = request.fhirAuthorization;
  if (auth !== undefined) {
    if (!isObj(auth) || typeof auth.access_token !== 'string' || !/^[\x21-\x7e]{1,8000}$/.test(auth.access_token)) throw new FetchError('fhirAuthorization has no usable access_token');
    headers.authorization = `Bearer ${auth.access_token}`;
  }
  const prefetch = { ...given }, budget = { left: MAX_BYTES };
  for (const [key, template] of wanted) {
    const query = template.replace('{{context.patientId}}', patientId);
    prefetch[key] = query.includes('?') ? await search(base, query, headers, fetchImpl, budget) : await getJson(`${base}/${query}`, headers, fetchImpl, budget);
  }
  return { ...request, prefetch };
}

module.exports = { fillPrefetch, serverList, FetchError };

async function selftest() {
  const assert = require('assert');
  const base = 'https://fhir.example.org/r4';
  const req = o => ({ hook: 'patient-view', hookInstance: 'x', fhirServer: base, context: { userId: 'Practitioner/1', patientId: 'p1' }, ...o });
  const asked = [];
  const reply = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  const server = (over = {}) => async (url, init) => {
    asked.push([url, init.headers.authorization, init.redirect]);
    if (over[url]) return over[url];
    if (url === `${base}/Patient/p1`) return reply({ resourceType: 'Patient', id: 'p1' });
    if (url === `${base}/Condition?patient=p1`) return reply({ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Condition', id: 'a' } }], link: [{ relation: 'next', url: `${base}?page=2` }] });
    if (url === `${base}?page=2`) return reply({ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Condition', id: 'b' } }] });
    return reply({ resourceType: 'Bundle' });
  };
  const run = (r, over, servers = [base]) => fillPrefetch(r, { servers, fetch: server(over) });

  // everything missing: all four read, both pages, the token only as a bearer header, redirects refused
  const full = await run(req({ fhirAuthorization: { access_token: 'tok' } }));
  assert.deepStrictEqual(CDS.bundleFromRequest(full).bundle.entry.map(e => e.resource.id), ['p1', 'a', 'b']);
  assert.ok(asked.length === 5 && asked.every(a => a[1] === 'Bearer tok' && a[2] === 'error'));
  // what was sent is kept and not read again
  asked.length = 0;
  const sent = { resourceType: 'Bundle' };
  assert.strictEqual((await run(req({ prefetch: { conditions: sent } }))).prefetch.conditions, sent);
  assert.ok(!asked.some(a => a[0].includes('Condition')));
  // no list, or no fhirServer: unchanged and nothing asked
  asked.length = 0;
  const r = req();
  assert.strictEqual(await run(r, {}, []), r);
  const none = req({ fhirServer: undefined });
  assert.strictEqual(await run(none), none);
  assert.strictEqual(asked.length, 0);
  // any other address is refused before a request is made
  for (const fhirServer of ['http://169.254.169.254/latest', 'https://fhir.example.org/r4/../x', 'https://fhir.example.org.evil.test/r4', 'https://fhir.example.org', 5]) {
    await assert.rejects(run(req({ fhirServer })), /not one this service is allowed/);
  }
  assert.strictEqual(asked.length, 0);
  // failures are said, and give no partial answer
  await assert.rejects(run(req(), { [`${base}/Condition?patient=p1`]: { ok: false, status: 401 } }), /answered 401/);
  await assert.rejects(run(req(), { [`${base}?page=2`]: { ok: false, status: 500 } }), /answered 500/);
  await assert.rejects(run(req(), { [`${base}/Condition?patient=p1`]: reply({ resourceType: 'Bundle', link: [{ relation: 'next', url: 'https://evil.test/x' }] }) }), /outside/);
  assert.ok(!asked.some(a => a[0].includes('evil')));
  await assert.rejects(run(req({ fhirAuthorization: { access_token: 'a b' } })), /access_token/);
  assert.deepStrictEqual(serverList([' http://localhost:8090/fhir/ ', '']), ['http://localhost:8090/fhir']);
  for (const bad of ['http://fhir.example.org', 'https://u:p@x.test', 'nonsense']) assert.throws(() => serverList([bad]), TypeError);

  // end to end: the fever sample without its prefetch gives the same cards, read from a mock FHIR server on loopback
  const http = require('http'), { createServer } = require('./app');
  const sample = require('../../fixtures/cds/fever-patient-view.json');
  const mock = http.createServer((q, s) => {
    const u = new URL(q.url, 'http://x');
    const key = u.pathname.endsWith(`/Patient/${sample.context.patientId}`) ? 'patient' : { '/fhir/Condition': 'conditions', '/fhir/Observation': 'observations', '/fhir/QuestionnaireResponse': 'responses' }[u.pathname];
    s.writeHead(key ? 200 : 404, { 'content-type': 'application/fhir+json' });
    s.end(JSON.stringify(sample.prefetch[key] || {}));
  });
  const listen = x => new Promise(r => x.listen(0, '127.0.0.1', r));
  await listen(mock);
  const fhirServer = `http://127.0.0.1:${mock.address().port}/fhir`;
  // the repo's demo slice with its relations switched on, in a temporary folder
  const fs = require('fs'), path = require('path');
  const slicesDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vcf-fetch-'));
  const from = path.join(__dirname, '..', '..', 'slices');
  const slice = JSON.parse(fs.readFileSync(path.join(from, 'fever-dm2.slice.json'), 'utf8'));
  fs.copyFileSync(path.join(from, 'fever-dm2.slice.json'), path.join(slicesDir, 'fever-dm2.slice.json'));
  fs.writeFileSync(path.join(slicesDir, 'installed.json'), JSON.stringify({ format: 'vcf/installed-slices/1', slices: [slice.id], activated: slice.relations.map(r => r.id) }));
  const vcf = createServer({ demo: true, slicesDir, fhirServers: [fhirServer] });
  await listen(vcf);
  const post = async body => { const r = await fetch(`http://127.0.0.1:${vcf.address().port}/cds-services/vcf-form-suggestions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  try {
    const withData = await post(sample);
    const { prefetch, ...bare } = sample;
    const fetched = await post({ ...bare, fhirServer });
    assert.ok(withData.body.cards.length > 0, 'the sample suggests something');
    assert.deepStrictEqual(fetched, withData);
    assert.strictEqual((await post({ ...bare, fhirServer: 'http://127.0.0.1:1/fhir' })).status, 412);
  } finally { vcf.close(); mock.close(); fs.rmSync(slicesDir, { recursive: true, force: true }); }
  console.log('fhir-fetch selftest OK');
}

if (require.main === module && process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });

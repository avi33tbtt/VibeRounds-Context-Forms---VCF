#!/usr/bin/env node
'use strict';
// S19.06 (W12): fill a CDS Hooks request's missing prefetch from the caller's FHIR server. PROTOTYPE. Synthetic data only. Not for clinical use.
//   fillPrefetch(request, { servers, fetch }) -> the request, with each missing (or null) prefetch key read from request.fhirServer
// `fhirServer` comes from the caller, so it is used ONLY when it is exactly one of `servers` (VCF_FHIR_SERVERS, none by default): VCF can never be pointed at another address.
// The caller's fhirAuthorization token goes only there. No redirects, a time limit, a size limit, next pages only under the same base. Reads only (fillPrefetch, bundleForPopulate); nothing is stored or logged.
// S20.04c: `writeTransaction` is the one write: it POSTs a transaction Bundle to a listed server, only when the caller of `$extract` gave `fhirServer`. Same list, same limits, same token rule.
// Any failure throws FetchError with words and no token; a partly read search is never used ("not read" must not become "not on file").
// Self-test:  node src/server/fhir-fetch.js --selftest
const CDS = require('./cds-hooks');
const SDC = require('./sdc-ops');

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
  if (!servers.length || !isObj(request) || !Object.values(CDS.SERVICES).includes(request.hook) || request.fhirServer === undefined) return request;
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

// S20.04b (W19): SDC $populate with no `bundle`: the patient is read from a listed FHIR server. Parameters in (extra to S20.04a):
//   fhirServer (valueUri, must be exactly one of `servers`), fhirAuthorization (valueString, a bearer token, sent only to that server), subject (valueReference Patient/<id>, required then).
// Returns the Parameters with `bundle` filled in and the two extra parameters removed (so sdc-ops.populate sees the same input as in S20.04a). Reads only, the same limits as fillPrefetch.
// A body without `fhirServer` is returned unchanged. `bundle` together with `fhirServer` is refused: no guessing which one is meant.
async function bundleForPopulate(body, { servers = [], fetch: fetchImpl = fetch } = {}) {
  if (!isObj(body) || body.resourceType !== 'Parameters' || !Array.isArray(body.parameter)) return body;
  const named = n => body.parameter.filter(p => isObj(p) && p.name === n);
  const [srv, auth, subj, bnd] = ['fhirServer', 'fhirAuthorization', 'subject', 'bundle'].map(named);
  if (!srv.length && !auth.length) return body;
  const bad = m => new SDC.OpError('bad-parameters', m);
  if (srv.length !== 1) throw bad(srv.length ? 'parameter "fhirServer" is given twice' : 'parameter "fhirAuthorization" needs "fhirServer"');
  if (bnd.length) throw bad('give either "bundle" or "fhirServer", not both');
  if (auth.length > 1 || subj.length > 1) throw bad('parameter given twice');
  if (typeof srv[0].valueUri !== 'string' || !srv[0].valueUri) throw bad('fhirServer must be a valueUri');
  const ref = subj.length && isObj(subj[0].valueReference) ? subj[0].valueReference.reference : undefined;
  if (typeof ref !== 'string' || !/^Patient\//.test(ref) || !FHIR_ID.test(ref.slice(8))) throw bad('with fhirServer, subject must be a valueReference "Patient/<id>"');
  if (auth.length && (typeof auth[0].valueString !== 'string' || !auth[0].valueString)) throw bad('fhirAuthorization must be a valueString (the access token)');
  if (!servers.length) throw new FetchError('no FHIR server is configured (VCF_FHIR_SERVERS)');
  const request = { hook: 'patient-view', hookInstance: 'sdc-populate', fhirServer: srv[0].valueUri, context: { userId: 'Practitioner/sdc-populate', patientId: ref.slice(8) }, ...(auth.length ? { fhirAuthorization: { access_token: auth[0].valueString } } : {}) };
  const filled = await fillPrefetch(request, { servers, fetch: fetchImpl });
  const bundle = CDS.bundleFromRequest(filled).bundle;
  return { ...body, parameter: [...body.parameter.filter(p => !(isObj(p) && (p.name === 'fhirServer' || p.name === 'fhirAuthorization'))), { name: 'bundle', resource: bundle }] };
}

// S20.04c (W19): SDC $extract with `fhirServer`: POST the transaction Bundle (PUT Observation/<id>, deterministic ids) to the base of a listed FHIR server.
//   target = { server, token? } (from sdc-ops.extract `write`), bundle = the transaction Bundle. Returns the server's transaction-response Bundle.
// Used ONLY when target.server is exactly one of `servers`; the token goes only there; no redirects, a time limit, a size limit. The server answers a transaction all or nothing, so a failure leaves nothing half written.
// Any failure throws FetchError with words (and never the token). Nothing is stored or logged here.
async function writeTransaction(target, bundle, { servers = [], fetch: fetchImpl = fetch } = {}) {
  if (!servers.length) throw new FetchError('no FHIR server is configured (VCF_FHIR_SERVERS)');
  const base = isObj(target) && typeof target.server === 'string' ? trim(target.server) : '';
  if (!servers.includes(base)) throw new FetchError('fhirServer is not one this service is allowed to write to');
  if (!isObj(bundle) || bundle.type !== 'transaction' || !Array.isArray(bundle.entry) || !bundle.entry.length) throw new TypeError('a transaction Bundle with entries is required');
  const headers = { accept: 'application/fhir+json', 'content-type': 'application/fhir+json' };
  if (target.token !== undefined) {
    if (typeof target.token !== 'string' || !/^[\x21-\x7e]{1,8000}$/.test(target.token)) throw new FetchError('fhirAuthorization has no usable access_token');
    headers.authorization = `Bearer ${target.token}`;
  }
  let r, text;
  try {
    r = await fetchImpl(base, { method: 'POST', headers, body: JSON.stringify(bundle), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    text = await r.text();
  } catch { throw new FetchError('the FHIR server could not be reached, redirected or did not answer in time'); }
  if (!r.ok) throw new FetchError(`the FHIR server refused the write (answered ${r.status}); nothing was written`);
  if (text.length > MAX_BYTES) throw new FetchError('the FHIR server sent too much data');
  let out; try { out = JSON.parse(text); } catch { throw new FetchError('the FHIR server answer is not JSON'); }
  if (!isObj(out) || out.resourceType !== 'Bundle' || out.type !== 'transaction-response') throw new FetchError('the FHIR server did not answer with a transaction-response Bundle');
  return out;
}

module.exports = { fillPrefetch, bundleForPopulate, writeTransaction, serverList, FetchError };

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
  // S20.04b: bundleForPopulate
  {
    const P = (...parameter) => ({ resourceType: 'Parameters', parameter }), sub = { name: 'subject', valueReference: { reference: 'Patient/p1' } }, srv = { name: 'fhirServer', valueUri: base };
    asked.length = 0;
    const out = await bundleForPopulate(P(sub, srv, { name: 'fhirAuthorization', valueString: 'tok' }, { name: 'asOf', valueDate: '2026-12-14' }), { servers: [base], fetch: server() });
    assert.deepStrictEqual(out.parameter.map(x => x.name), ['subject', 'asOf', 'bundle'], 'server and token parameters are removed, bundle added');
    assert.deepStrictEqual(out.parameter[2].resource.entry.map(e => e.resource.id), ['p1', 'a', 'b'], 'patient and both condition pages');
    assert.ok(asked.length === 5 && asked.every(a => a[1] === 'Bearer tok'), 'token goes only as a bearer header');
    const plain = P({ name: 'bundle', resource: { resourceType: 'Bundle' } }); asked.length = 0;
    assert.strictEqual(await bundleForPopulate(plain, { servers: [base], fetch: server() }), plain, 'no fhirServer: unchanged'); assert.strictEqual(asked.length, 0);
    const bad = (body, re, servers = [base]) => assert.rejects(bundleForPopulate(body, { servers, fetch: server() }), re);
    await bad(P(sub, srv, { name: 'bundle', resource: { resourceType: 'Bundle' } }), /either "bundle" or "fhirServer"/);
    await bad(P(srv), /subject must be/); await bad(P({ name: 'subject', valueReference: { reference: 'Patient/a b' } }, srv), /subject must be/);
    await bad(P(sub, srv, srv), /twice/); await bad(P(sub, { name: 'fhirAuthorization', valueString: 'x' }), /needs "fhirServer"/); await bad(P(sub, { name: 'fhirServer', valueUri: 5 }), /valueUri/);
    await bad(P(sub, srv), /no FHIR server is configured/, []);
    asked.length = 0;
    await bad(P(sub, { name: 'fhirServer', valueUri: 'http://169.254.169.254/latest' }), /not one this service is allowed/); assert.strictEqual(asked.length, 0, 'an unlisted address is never asked');
    await assert.rejects(bundleForPopulate(P(sub, srv), { servers: [base], fetch: server({ [`${base}/Patient/p1`]: { ok: false, status: 404 } }) }), /answered 404/);
  }
  // S20.04c: writeTransaction
  {
    const store = new Map(), seen = [], bundleOf = ids => ({ resourceType: 'Bundle', type: 'transaction', entry: ids.map(id => ({ resource: { resourceType: 'Observation', id }, request: { method: 'PUT', url: `Observation/${id}` } })) });
    const srv = http.createServer((rq, rs) => {
      let raw = ''; rq.on('data', c => { raw += c; }); rq.on('end', () => {
        seen.push([rq.method, rq.url, rq.headers.authorization]);
        rs.setHeader('content-type', 'application/fhir+json');
        if (rq.method === 'POST' && rq.url === '/fhir') {
          const b = JSON.parse(raw); b.entry.forEach(e => store.set(e.request.url, e.resource));
          return rs.end(JSON.stringify({ resourceType: 'Bundle', type: 'transaction-response', entry: b.entry.map(() => ({ response: { status: '201 Created' } })) }));
        }
        const hit = store.get(rq.url.replace(/^\/fhir\//, '')); rs.statusCode = hit ? 200 : 404; rs.end(JSON.stringify(hit || { resourceType: 'OperationOutcome', issue: [] }));
      });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}/fhir`;
    try {
      const tx = bundleOf(['vcf-aaaaaaaaaaaa-1', 'vcf-aaaaaaaaaaaa-2']);
      const out = await writeTransaction({ server: url + '/', token: 'tok' }, tx, { servers: [url] });
      assert.strictEqual(out.type, 'transaction-response'); assert.deepStrictEqual(seen[0], ['POST', '/fhir', 'Bearer tok']);
      const back = await (await fetch(`${url}/Observation/vcf-aaaaaaaaaaaa-2`)).json();
      assert.deepStrictEqual(back, tx.entry[1].resource, 'written and read back');
      await writeTransaction({ server: url }, tx, { servers: [url] }); assert.strictEqual(store.size, 2, 'the same Bundle twice changes nothing (PUT, same ids)');
      seen.length = 0;
      const no = (target, b, re, servers = [url]) => assert.rejects(writeTransaction(target, b, { servers }), re);
      await no({ server: 'http://169.254.169.254/fhir' }, tx, /not one this service is allowed to write to/); await no({ server: url }, tx, /no FHIR server is configured/, []);
      assert.strictEqual(seen.length, 0, 'an unlisted address is never written to');
      await no({ server: url, token: 'a b' }, tx, /access_token/); await no({ server: url }, { ...tx, type: 'collection' }, TypeError); await no({ server: url }, { ...tx, entry: [] }, TypeError);
      await assert.rejects(writeTransaction({ server: url }, tx, { servers: [url], fetch: async () => ({ ok: false, status: 422, text: async () => '{}' }) }), /refused the write \(answered 422\); nothing was written/);
      await assert.rejects(writeTransaction({ server: url, token: 'sekret-tok' }, tx, { servers: [url], fetch: async () => { throw new Error('boom sekret-tok'); } }), e => e instanceof FetchError && !/sekret/.test(e.message));
      await assert.rejects(writeTransaction({ server: url }, tx, { servers: [url], fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ resourceType: 'Bundle', type: 'searchset' }) }) }), /transaction-response/);
    } finally { await new Promise(r => srv.close(r)); }
  }
  console.log('fhir-fetch selftest OK');
}

if (require.main === module && process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });

#!/usr/bin/env node
'use strict';
// VCF HTTP API (T-070). PROTOTYPE. Synthetic data only. Not for clinical use. Read-only toward the EMR (F-008): it returns suggestions and files, it never writes to an EMR.
//
//   node src/server/app.js [--port 8080] [--host 127.0.0.1] [--root DIR] [--demo] [--allow-authoring] [--allow-admin] [--market DIR] [--installed DIR]
//
// Read routes (always on):
//   GET  /                                redirects to /ui/home.html
//   GET  /health                          status, mode, counts, store problems
//   GET  /forms                           the available forms (latest usable version of each, with the list of versions)
//   GET  /forms/:id/questionnaire[?version=N]   the SDC Questionnaire (application/fhir+json)
//   GET  /relationships                   the relationships that may produce suggestions (reviewed, latest version, verified)
//   POST /suggest[?asOf=YYYY-MM-DD&patientId=ID]   body: a FHIR Bundle (application/json or application/fhir+json) -> the T-062 result
//   POST /prefill?formId=ID[&version=N&asOf=YYYY-MM-DD&patientId=ID]   body: a FHIR Bundle -> the T-071 prefill result for that form (simple prefill, nothing stored, F-035)
//   POST /Questionnaire/ID/$populate[?version=N]   body: FHIR Parameters (subject?, bundle, asOf?; or fhirServer + subject, S20.04b) -> Parameters (response, issues) (S20.04a, SDC; same rules as /prefill)
//   POST /Questionnaire/ID/$extract[?version=N]    body: FHIR Parameters (questionnaire-response, subject?, transaction?; fhirServer + fhirAuthorization? to write it, S20.04c) -> Parameters (return, issues, written?); a refusal is a 422 OperationOutcome (S20.04a)
//   POST /extract?formId=ID[&version=N&subject=Patient/ID]   body: a completed QuestionnaireResponse -> Bundle of Observations (T-073b, F-044; simple extraction, nothing stored)
//   GET  /cds-services, POST /cds-services/vcf-form-suggestions[-encounter-start]   CDS Hooks patient-view, encounter-start -> link cards only (T-074, F-053; prefetch only, nothing stored)
//   GET  /ui/<name>                       the Fill page files from a FIXED allowlist (fill.html, renderer.js, fill.js, vcf-ui.css and the other pages), with a strict Content-Security-Policy (F-036)
// Admin routes (S5.10b; exist ONLY with --allow-admin, which also requires a loopback --host; no login: whoever uses the machine is admin):
//   GET  /admin/relations                 installed slices and their relations, on or off
//   PUT  /admin/relations                 body: { "activated": ["<relation id>"] } -> saved to slices/installed.json (S5.11: only activated relations are suggested)
//   GET  /admin/demo                      S12.03: { demo, initial }: is demo mode on now (initial = the --demo start value)
//   PUT  /admin/demo                      body: { "demo": true|false } -> switches demo mode at once, no restart; kept in memory only (a restart returns to the start value)
//   GET  /admin/packs                     S12.08c: installed packs with name, version, review state, on or off, how many relations speak or are hidden, and the parts skipped at install
//   PUT  /admin/packs                     body: { "pack": "<id>", "on": true|false } -> switches the pack's relations on or off together (only what the pack turned on is turned off again)
//   GET  /admin/market                    S5.16b: what the Marketplace offers VCF and what is installed (needs --market DIR, a local Marketplace folder; no network). 409 no-market without it
//   POST /admin/market/install            (S12.08b: kind "pack" installs the pack's relation sets and lists every other part as `skipped` with a reason) body: { kind, id, version } -> checksum-verified install into --installed DIR (default <root>/market-installed, ignored by git). A refusal (altered file, not offered, bad path) changes nothing. S5.16c2: also converted to a slice in the slices folder, elements checksum-verified. Installing is not activating
// S12.14b: sign-in and host names for a public deployment (read from the environment by the start-up code, below; none set = nothing changes):
//   VCF_API_TOKEN       16 to 200 printable characters, no spaces. When set, POST /suggest, /prefill, /extract, /Questionnaire/ID/$populate and $extract, GET /forms/:id/questionnaire and /cds-services* need
//                       `Authorization: Bearer <token>` (compared in constant time); 401 `unauthorized` without it. /health, /forms, /relationships and /ui stay open.
//   VCF_FHIR_SERVERS    comma list of FHIR base URLs (S19.06). When a CDS Hooks call lacks prefetch and its fhirServer is exactly one of these, VCF reads from it. None: nothing is fetched.
//   VCF_ALLOWED_HOSTS   comma list of host names (no ports); RENDER_EXTERNAL_HOSTNAME is added. When any is known, a request to another Host is refused with 421 `bad-host`
//                       (/health is exempt, so a platform health check cannot take the service down).
// Authoring routes (exist ONLY with --allow-authoring, which also requires a loopback --host; otherwise they are an ordinary 404):
//   PUT  /authoring/forms/:id             body: a vcf/form/1 with status "draft" -> forms/drafts/<id>.json (saveDraft; a released version is never touched)
//   GET  /authoring/concepts?q=TEXT[&system=URI]   search the demo terminology (T-034)
//   POST /authoring/build                 body: a form builder spec -> { form } or 422 with errors; writes nothing (T-034)
//   POST /authoring/llm-log               body: { kind, model, subject, createdBy, messages, reply } -> one line in forms/audit-llm.jsonl (T-102; append only)
//   There is no route that reviews, promotes, publishes, retires or releases anything (F-033).
// Demo mode (--demo): draft forms and draft/proposed relationships are loaded too, and the runtime labels every such suggestion "DEMO (relationship not reviewed): " (F-004).
//
// The server reads files on every request, so a release or a new draft shows up without a restart. Only the request handler of the authoring
// routes calls a writing function, and only the form store's saveDraft (VCF no longer writes relationships: they are written in the Marketplace, D-11). No CORS headers are sent.
// Self-test:  node src/server/app.js --selftest   (temp folders and a loopback port chosen by the OS; never touches the real forms/ or relationships/)
const http = require('http');
const nodeCrypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('../forms/schema');
const Q = require('../forms/questionnaire');
const FS = require('../forms/store');
const FB = require('../forms/builder');
const T = require('../terminology/index.js');
const CX = require('../runtime/context');
const PF = require('../runtime/prefill');
const EX = require('../runtime/extract');
const SDC = require('./sdc-ops');
const CDS = require('./cds-hooks');
const FF = require('./fhir-fetch');
const LL = require('../llm-log');
const SL = require('../slices/source');
const SS = require('../slices/suggest');
const AD = require('../slices/admin');
const PK = require('../slices/packs');   // S12.08c
const MK = require('../market/install');
const { installRelation } = require('../market/add-slice');
const { installPack, describePack } = require('../market/add-pack');   // S12.08b

const REPO_ROOT = path.join(__dirname, '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const NOTICE = 'PROTOTYPE. Synthetic data only. Not for clinical use.';
const MAX_BODY = 1000000;            // bytes accepted for a request body (a Bundle or a form)
const MAX_DRAIN = 10 * MAX_BODY;     // beyond this an over-long upload is cut off instead of drained
const MAX_URL = 2000;
const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];
const UI_FILES = { 'home.html': 'text/html; charset=utf-8', 'fill.html': 'text/html; charset=utf-8', 'renderer.js': 'text/javascript; charset=utf-8', 'fill.js': 'text/javascript; charset=utf-8', 'builder.html': 'text/html; charset=utf-8', 'builder.js': 'text/javascript; charset=utf-8', 'llm.html': 'text/html; charset=utf-8', 'llm.js': 'text/javascript; charset=utf-8', 'vcf-ui.css': 'text/css; charset=utf-8', 'admin.html': 'text/html; charset=utf-8', 'admin.js': 'text/javascript; charset=utf-8' };   // the only files /ui/ will ever serve (F-036)
const UI_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'";
// F-010 (T-100a): the AI page is the one page that may call out, and only to OpenRouter (the key and model live in that browser, never on this server).
const LLM_CSP = UI_CSP.replace("connect-src 'self'", "connect-src 'self' https://openrouter.ai");
const UI_CSP_FOR = { 'llm.html': LLM_CSP };   // a page not listed here gets UI_CSP
const JSON_TYPE = /^application\/(?:fhir\+)?json\s*(?:;.*)?$/i;

class ApiError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; if (extra) this.extra = extra; }
}
const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const errCode = e => (e && typeof e.code === 'string' ? e.code : 'error');

// ---- data (read fresh on every request) -------------------------------------------------------------------------------
function loadForms(root, demo) {
  const entries = [], unavailable = [];
  const base = path.join(root, 'released', 'forms');
  if (fs.existsSync(base)) {
    for (const d of fs.readdirSync(base, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => x.name).sort()) {
      if (!S.RE.slug.test(d)) { unavailable.push({ id: d, version: null, code: 'bad-id' }); continue; }
      for (const v of FS.listVersions(d, { root })) {
        try { entries.push({ form: FS.readReleased(d, v, { root }), source: 'released' }); }
        catch (e) { unavailable.push({ id: d, version: v, code: errCode(e) }); }
      }
    }
  }
  const dir = path.join(root, 'forms', 'drafts');
  if (demo && fs.existsSync(dir)) {
    for (const n of fs.readdirSync(dir).filter(x => x.endsWith('.json')).sort()) {
      const id = n.slice(0, -5);
      try {
        const form = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        if (!Q.validateFormDeep(form).ok || form.id !== id || form.status !== 'draft') throw new Error('invalid draft');
        if (entries.some(e => e.form.id === id && e.form.version === form.version)) continue;
        entries.push({ form, source: 'draft' });
      } catch (e) { unavailable.push({ id, version: null, code: 'invalid-draft' }); }
    }
  }
  return { entries, unavailable };
}
// the version shown for an id: the highest released one; only if none is released, the highest draft (demo mode)
function bestOf(list) {
  const released = list.filter(e => e.source === 'released');
  const pool = released.length ? released : list;
  return pool.reduce((a, b) => (b.form.version > a.form.version ? b : a));
}
function formSummaries(entries) {
  return [...new Set(entries.map(e => e.form.id))].sort().map(id => {
    const mine = entries.filter(e => e.form.id === id), pick = bestOf(mine);
    return {
      id, version: pick.form.version, status: pick.form.status, demo: pick.source === 'draft', title: pick.form.title, contextConcepts: pick.form.contextConcepts,
      versions: mine.map(e => ({ version: e.form.version, status: e.form.status })).sort((a, b) => a.version - b.version)
    };
  });
}
// S5.09d4b4a: suggestions and /relationships come from the installed connectome slices ONLY. VCF never reads its own
// relationship files. With no install list there are no relationships, and /health says so ('no-install-list').
function loadSliceSource(ctx, forms) {
  return SL.loadSlices({ dir: ctx.slicesDir, forms: forms.entries.map(e => e.form), demo: ctx.demo });
}
function suggestFor(ctx, bundle, forms, options) {
  const slices = loadSliceSource(ctx, forms);
  const { asOf, patientId, ...rest } = options;
  return SS.suggestFromSlices(CX.resolveContext(bundle, { asOf, patientId }), slices, rest);
}

// ---- request plumbing -------------------------------------------------------------------------------------------------
function send(res, status, body, extraHeaders) {
  const text = JSON.stringify(body, null, 2) + '\n';
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'", 'X-VCF-Notice': NOTICE, ...extraHeaders
  });
  res.end(text);
}
function sendRaw(res, status, buf, type, csp) {       // a static file (the Fill page); same hardening headers as send(), but the UI's own CSP
  res.writeHead(status, {
    'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': csp || UI_CSP, 'X-VCF-Notice': NOTICE
  });
  res.end(buf);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, over = false, done = false;
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    req.on('data', c => {
      size += c.length;
      if (size > MAX_DRAIN) { over = true; finish(reject, new ApiError(413, 'too-large', `request body is larger than ${MAX_BODY} bytes`)); req.destroy(); return; }
      if (size > MAX_BODY) over = true; else if (!over) chunks.push(c);
    });
    req.on('end', () => (over ? finish(reject, new ApiError(413, 'too-large', `request body is larger than ${MAX_BODY} bytes`)) : finish(resolve, Buffer.concat(chunks).toString('utf8'))));
    req.on('error', e => finish(reject, e));
  });
}
async function readJson(req) {
  if (!JSON_TYPE.test(String(req.headers['content-type'] || ''))) throw new ApiError(415, 'unsupported-media-type', 'send Content-Type: application/json (or application/fhir+json)');
  const raw = await readBody(req);
  if (!raw.trim()) throw new ApiError(400, 'empty-body', 'the request body is empty');
  let x; try { x = JSON.parse(raw); } catch (e) { throw new ApiError(400, 'bad-json', 'the request body is not valid JSON'); }
  if (!isObj(x)) throw new ApiError(400, 'bad-body', 'the request body must be a JSON object');
  return x;
}
function needSlug(id) { if (!S.RE.slug.test(id)) throw new ApiError(400, 'bad-id', 'the id must be a slug (lowercase letters, digits, hyphen)'); return id; }

function pickForm(root, demo, id, v) {
  needSlug(id);
  const mine = loadForms(root, demo).entries.filter(e => e.form.id === id);
  let pick;
  if (v !== null) {
    if (!/^[1-9][0-9]{0,8}$/.test(v)) throw new ApiError(400, 'bad-version', 'version must be a whole number from 1');
    pick = mine.find(e => e.form.version === parseInt(v, 10));
  } else if (mine.length) pick = bestOf(mine);
  if (!pick) throw new ApiError(404, 'not-found', `no usable form "${id}"${v !== null ? ` version ${v}` : ''}`);
  return pick;
}

// ---- routes -----------------------------------------------------------------------------------------------------------
function route(method, segs, ctx) {
  const { root, demo, allowAuthoring } = ctx;
  const [a, b, c] = segs, n = segs.length;

  if (n === 1 && a === '' && ctx.rawPath === '/') return { allow: ['GET'], run: async () => ({ status: 302, body: { see: '/ui/home.html', notice: NOTICE }, headers: { Location: '/ui/home.html' } }) };

  if (n === 1 && a === 'health') return { allow: ['GET'], run: async () => {
    const f = loadForms(root, demo);
    const slices = loadSliceSource(ctx, f);
    const problems = { forms: FS.verifyReleased({ root }), unavailableForms: f.unavailable, slices: slices.leftOut.filter(x => !['draft-hidden', 'not-installed', 'not-activated'].includes(x.reason)) };
    const bad = problems.forms.length + f.unavailable.length + problems.slices.length;
    return { status: 200, body: {
      status: bad ? 'degraded' : 'ok', name: PKG.name, version: PKG.version, notice: NOTICE, readOnlyTowardEmr: true,
      mode: { demo, authoring: allowAuthoring }, counts: { forms: formSummaries(f.entries).length, relationships: slices.relationships.length }, relationshipSource: 'slices', problems
    } };
  } };

  if (n === 1 && a === 'forms') return { allow: ['GET'], run: async () => {
    const f = loadForms(root, demo);
    return { status: 200, body: { demo, forms: formSummaries(f.entries), unavailable: f.unavailable } };
  } };

  if (n === 3 && a === 'forms' && c === 'questionnaire') return { allow: ['GET'], run: async (req, url) => {
    const pick = pickForm(root, demo, b, url.searchParams.get('version'));
    return { status: 200, body: pick.form.questionnaire, headers: { 'Content-Type': 'application/fhir+json; charset=utf-8', 'X-VCF-Status': pick.source === 'draft' ? 'draft (demo)' : 'released', 'X-VCF-Form-Version': String(pick.form.version) } };
  } };

  if (n === 1 && a === 'relationships') return { allow: ['GET'], run: async () => {
    const slices = loadSliceSource(ctx, loadForms(root, demo));
    return { status: 200, body: { demo, relationships: slices.relationships.map(x => SS.relationshipView(x, slices.merged)), unavailable: slices.leftOut.filter(x => x.reason !== 'not-installed') } };
  } };

  if (n === 1 && a === 'suggest') return { allow: ['POST'], run: async (req, url) => {
    const bundle = await readJson(req);
    const asOf = url.searchParams.get('asOf') !== null ? url.searchParams.get('asOf') : ctx.now().toISOString().slice(0, 10);   // the clock is read here, at the edge; the runtime stays pure
    const patientId = url.searchParams.get('patientId');
    const f = loadForms(root, demo);
    const options = { asOf, forms: f.entries.map(e => ({ id: e.form.id, version: e.form.version, status: e.form.status })), demo };
    if (patientId !== null) options.patientId = patientId;
    let result;
    try { result = suggestFor(ctx, bundle, f, options); }
    catch (e) { if (e instanceof TypeError) throw new ApiError(400, 'bad-option', e.message); throw e; }
    return { status: 200, body: result };
  } };

  if (n === 1 && a === 'prefill') return { allow: ['POST'], run: async (req, url) => {
    const formId = url.searchParams.get('formId');
    if (formId === null) throw new ApiError(400, 'missing-form', 'formId is required');
    const pick = pickForm(root, demo, formId, url.searchParams.get('version'));       // the form is checked before the body is read
    const bundle = await readJson(req);
    const now = ctx.now(), asOf = url.searchParams.get('asOf') !== null ? url.searchParams.get('asOf') : now.toISOString().slice(0, 10);   // the clock is read here, at the edge
    const patientId = url.searchParams.get('patientId');
    const copts = { asOf }; if (patientId !== null) copts.patientId = patientId;
    let result, ctxOut;
    try { ctxOut = CX.resolveContext(bundle, copts); result = PF.prefill(pick.form.questionnaire, ctxOut, { authored: now.toISOString() }); }
    catch (e) { if (e instanceof TypeError) throw new ApiError(400, 'bad-option', e.message); throw e; }
    const pid = ctxOut && ctxOut.status === 'ok' && ctxOut.patient && typeof ctxOut.patient.id === 'string' && ctxOut.patient.id ? ctxOut.patient.id : null;   // lets the Fill page name the subject for /extract (F-044)
    return { status: 200, body: { demo, form: { id: pick.form.id, version: pick.form.version, status: pick.source === 'draft' ? 'draft (demo)' : 'released' }, asOf, patientId: pid, ...result } };
  } };

  if (n === 1 && a === 'extract') return { allow: ['POST'], run: async (req, url) => {   // T-073b, F-044: read-only, same guards as /prefill
    const formId = url.searchParams.get('formId');
    if (formId === null) throw new ApiError(400, 'missing-form', 'formId is required');
    const pick = pickForm(root, demo, formId, url.searchParams.get('version'));       // the form is checked before the body is read
    const response = await readJson(req);
    const subject = url.searchParams.get('subject');
    let result;
    try { result = EX.extract(pick.form.questionnaire, response, subject !== null ? { subject } : {}); }
    catch (e) { if (e instanceof TypeError) throw new ApiError(400, 'bad-option', e.message); throw e; }
    const info = { demo, form: { id: pick.form.id, version: pick.form.version, status: pick.source === 'draft' ? 'draft (demo)' : 'released' } };
    if (result.status === 'refused') throw new ApiError(422, result.code || 'refused', typeof result.message === 'string' ? result.message : 'the response cannot be extracted', { ...info, ...(Array.isArray(result.errors) ? { errors: result.errors } : {}) });
    return { status: 200, body: { ...info, ...result } };
  } };

  // S20.04a (W19): SDC operations, FHIR Parameters in and out; same rules as /prefill and /extract (see src/server/sdc-ops.js). Nothing stored here; the one write is $extract with `fhirServer` to a listed FHIR server (S20.04c).
  if (n === 3 && a === 'Questionnaire' && (c === '$populate' || c === '$extract')) return { allow: ['POST'], run: async (req, url) => {
    const pick = pickForm(root, demo, b, url.searchParams.get('version'));            // the form is checked before the body is read
    const body = await readJson(req);
    const now = ctx.now(), info = { 'X-VCF-Status': pick.source === 'draft' ? 'draft (demo)' : 'released', 'X-VCF-Form-Version': String(pick.form.version), 'Content-Type': 'application/fhir+json; charset=utf-8' };
    let out;
    try {
      if (c === '$populate') out = SDC.populate(pick.form.questionnaire, await FF.bundleForPopulate(body, { servers: ctx.fhirServers }), { authored: now.toISOString(), asOf: now.toISOString().slice(0, 10) });
      else {
        out = SDC.extract(pick.form.questionnaire, body);
        if (out.status === 'refused') return { status: 422, body: out.outcome, headers: info };
        if (out.write) {   // S20.04c: the only write, and only because the caller gave fhirServer; the server must be one of VCF_FHIR_SERVERS
          const sent = out.parameters.parameter.find(x => x.name === 'return').resource;
          out.parameters.parameter.push({ name: 'written', resource: await FF.writeTransaction(out.write, sent, { servers: ctx.fhirServers }) });
        }
      }
    } catch (e) {
      if (e instanceof FF.FetchError) throw new ApiError(412, 'fhir-server', e.message);   // S20.04b: same answer as the CDS Hooks route
      if (e instanceof SDC.OpError) throw new ApiError(400, e.code, e.message);
      if (e instanceof TypeError) throw new ApiError(400, 'bad-option', e.message);
      throw e;
    }
    return { status: 200, body: out.parameters, headers: info };
  } };

  if (n === 1 && a === 'cds-services') return { allow: ['GET'], run: async () => ({ status: 200, body: CDS.discovery() }) };

  if (n === 2 && a === 'cds-services' && Object.prototype.hasOwnProperty.call(CDS.SERVICES, b)) return { allow: ['POST'], run: async req => {   // T-074, F-053
    const request = await readJson(req);
    const host = String(req.headers.host || '');
    if (!/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/.test(host)) throw new ApiError(400, 'bad-host', 'unexpected Host header');   // it goes into the card links
    let input;
    try { input = CDS.bundleFromRequest(await FF.fillPrefetch(request, { servers: ctx.fhirServers }), CDS.SERVICES[b]); }   // S19.06: reads only from a listed fhirServer
    catch (e) { if (e instanceof FF.FetchError) throw new ApiError(412, 'fhir-server', e.message); if (e instanceof CDS.CdsError) throw new ApiError(e.status, e.code, e.message); throw e; }
    const f = loadForms(root, demo);
    const options = { asOf: input.asOf || ctx.now().toISOString().slice(0, 10), patientId: input.patientId, forms: f.entries.map(e => ({ id: e.form.id, version: e.form.version, status: e.form.status })), demo };
    const result = suggestFor(ctx, input.bundle, f, options);
    const titles = new Map(f.entries.map(e => [`${e.form.id}@${e.form.version}`, e.form.title]));
    return { status: 200, body: CDS.cardsFor(result, { baseUrl: `http://${host}`, titles }) };
  } };

  if (n === 2 && a === 'ui' && Object.prototype.hasOwnProperty.call(UI_FILES, b)) return { allow: ['GET'], run: async () => {   // fixed allowlist: the name is looked up, never joined from the request
    let buf;
    try { buf = fs.readFileSync(path.join(ctx.uiDir, b)); }
    catch (e) { throw new ApiError(404, 'not-found', 'no such file'); }
    return { status: 200, raw: buf, type: UI_FILES[b], csp: Object.prototype.hasOwnProperty.call(UI_CSP_FOR, b) ? UI_CSP_FOR[b] : UI_CSP };
  } };

  if (ctx.allowAdmin && n === 2 && a === 'admin' && b === 'demo') return { allow: ['GET', 'PUT'], authoring: true, run: async req => {   // S12.03: demo mode is a switch, not a start flag
    if (req.method === 'PUT') {
      const input = await readJson(req);
      if (!isObj(input) || typeof input.demo !== 'boolean') throw new ApiError(422, 'bad-demo', 'body must be { \"demo\": true or false }');
      ctx.shared.demo = input.demo;       // each request gets a copy of ctx; the shared one is what the next request copies
      return { status: 200, body: { demo: input.demo, initial: ctx.demoInitial } };
    }
    return { status: 200, body: { demo: ctx.demo, initial: ctx.demoInitial } };
  } };

  if (ctx.allowAdmin && n === 2 && a === 'admin' && b === 'relations') return { allow: ['GET', 'PUT'], authoring: true, run: async req => {   // authoring: true = same-origin guard
    const o = { dir: ctx.slicesDir, forms: loadForms(root, demo).entries.map(e => e.form), demo };
    if (req.method === 'GET') return { status: 200, body: AD.listChoice(o) };
    const input = await readJson(req);
    try { return { status: 200, body: AD.saveActivated(o, input.activated) }; }
    catch (e) { if (e instanceof AD.AdminError) throw new ApiError(e.code === 'no-install-list' ? 409 : 422, e.code, e.message); throw e; }
  } };

  if (ctx.allowAdmin && n === 2 && a === 'admin' && b === 'packs') return { allow: ['GET', 'PUT'], authoring: true, run: async req => {   // S12.08c
    const o = { dir: ctx.slicesDir, installedDir: ctx.installedDir, forms: loadForms(root, demo).entries.map(e => e.form), demo };
    const wrap = fn => { try { return fn(); } catch (e) {
      if (e instanceof PK.PackError) throw new ApiError(422, e.code, e.message);
      if (e instanceof AD.AdminError) throw new ApiError(e.code === 'no-install-list' ? 409 : 422, e.code, e.message);
      if (e instanceof MK.MarketError) throw new ApiError(e.code === 'bad-record' ? 409 : 422, e.code, e.message);
      throw e;
    } };
    if (req.method === 'GET') return { status: 200, body: { packs: wrap(() => PK.listPacks(o)) } };
    const input = await readJson(req);
    if (!isObj(input) || typeof input.pack !== 'string') throw new ApiError(422, 'bad-body', 'body must be { "pack": "<pack id>", "on": true or false }');
    return { status: 200, body: { packs: wrap(() => PK.savePack(o, input.pack, input.on)) } };
  } };

  if (ctx.allowAdmin && a === 'admin' && b === 'market' && (n === 2 || (n === 3 && c === 'install'))) return { allow: n === 2 ? ['GET'] : ['POST'], authoring: true, run: async req => {   // S5.16b
    if (!ctx.marketDir) throw new ApiError(409, 'no-market', 'no Marketplace folder was given (start VCF with --market DIR)');
    const o = { marketDir: ctx.marketDir, dir: ctx.installedDir };
    const wrap = fn => { try { return fn(); } catch (e) {
      if (!(e instanceof MK.MarketError)) throw e;
      const status = ['no-list', 'bad-list', 'bad-record', 'bad-slice-list', 'slice-exists', 'slice-conflict'].includes(e.code) ? 409 : e.code === 'not-offered' ? 404 : 422;
      throw new ApiError(status, e.code, e.message);
    } };
    if (n === 2) return { status: 200, body: wrap(() => ({ offered: MK.offered(o.marketDir).map(x => (x.kind === 'pack' ? { ...x, contents: describePack(o.marketDir, x) } : x)), installed: MK.loadRecord(o.dir).items })) };
    const input = await readJson(req);
    if (!isObj(input)) throw new ApiError(400, 'bad-body', 'the body must be an object { kind, id, version }');
    const record = wrap(() => (input.kind === 'pack' ? installPack : installRelation)({ ...o, slicesDir: ctx.slicesDir }, { kind: input.kind, id: input.id, version: input.version }, { at: ctx.now().toISOString() }));
    return { status: 200, body: { installed: record.items } };
  } };

  if (!allowAuthoring) return null;                       // authoring routes do not exist without the flag: an ordinary 404

  if (n === 2 && a === 'authoring' && b === 'concepts') return { allow: ['GET'], authoring: true, run: async (req, url) => {   // T-034: search the demo terminology
    const system = url.searchParams.get('system'), opts = system !== null ? { system } : {};
    try { return { status: 200, body: { concepts: T.demo().search(url.searchParams.get('q') || '', opts) } }; }
    catch (e) { if (e instanceof T.TerminologyError) throw new ApiError(400, e.code, e.message); throw e; }
  } };

  if (n === 2 && a === 'authoring' && b === 'build') return { allow: ['POST'], authoring: true, run: async req => {   // T-034: spec -> checked draft form; writes nothing
    const spec = await readJson(req);
    try { return { status: 200, body: { form: FB.buildForm(spec) } }; }
    catch (e) {
      if (e instanceof FB.BuilderError) throw new ApiError(422, e.code, e.message, { errors: e.errors });
      if (e instanceof T.TerminologyError) throw new ApiError(400, e.code, e.message);
      throw e;
    }
  } };

  if (n === 3 && a === 'authoring' && b === 'forms') return { allow: ['PUT'], authoring: true, run: async req => {
    needSlug(c);
    const form = await readJson(req);
    if (form.id !== c) throw new ApiError(400, 'id-mismatch', `the path id "${c}" must equal the form's id`);
    try { FS.saveDraft(form, { root }); }
    catch (e) {
      if (!(e instanceof FS.StoreError)) throw e;
      throw new ApiError(e.code === 'version-released' ? 409 : 422, e.code, e.message, e.errors ? { errors: e.errors } : undefined);
    }
    return { status: 200, body: { saved: `forms/drafts/${form.id}.json`, id: form.id, version: form.version, status: form.status, checksum: form.checksum } };
  } };

  if (n === 2 && a === 'authoring' && b === 'llm-log') return { allow: ['POST'], authoring: true, run: async req => {   // T-102: one line per LLM call (prompt + raw reply); append only
    const entry = await readJson(req);
    let line;
    try { line = LL.append(root, entry, { now: () => ctx.now().toISOString() }); }
    catch (e) { if (e instanceof LL.LlmLogError) throw new ApiError(422, e.code, e.message); throw e; }
    return { status: 201, body: { logged: 'forms/audit-llm.jsonl', seq: line.seq } };
  } };


  return null;
}

// ---- server -----------------------------------------------------------------------------------------------------------
function createServer(options) {
  const o = options === undefined ? {} : options;
  if (!isObj(o)) throw new TypeError('options must be an object');
  const { root = REPO_ROOT, demo = false, allowAuthoring = false, allowAdmin = false, host = '127.0.0.1', apiToken, allowedHosts = [], fhirServers = [], now = () => new Date(), log = () => {}, uiDir = path.join(REPO_ROOT, 'ui') } = o;
  const slicesDir = o.slicesDir === undefined ? path.join(root, 'slices') : o.slicesDir;
  if (typeof slicesDir !== 'string' || !slicesDir) throw new TypeError('slicesDir must be a folder path');
  const marketDir = o.marketDir === undefined ? null : o.marketDir;
  const installedDir = o.installedDir === undefined ? path.join(root, 'market-installed') : o.installedDir;
  if (marketDir !== null && (typeof marketDir !== 'string' || !marketDir)) throw new TypeError('marketDir must be a folder path');
  if (typeof installedDir !== 'string' || !installedDir) throw new TypeError('installedDir must be a folder path');
  if (typeof root !== 'string' || !root) throw new TypeError('root must be a folder path');
  if (typeof demo !== 'boolean') throw new TypeError('demo must be true or false');
  if (typeof allowAuthoring !== 'boolean') throw new TypeError('allowAuthoring must be true or false');
  if (typeof allowAdmin !== 'boolean') throw new TypeError('allowAdmin must be true or false');
  if (typeof host !== 'string' || !host) throw new TypeError('host must be a host name or address');
  if (typeof uiDir !== 'string' || !uiDir) throw new TypeError('uiDir must be a folder path');
  if (apiToken !== undefined && apiToken !== '' && !(typeof apiToken === 'string' && /^[\x21-\x7e]{16,200}$/.test(apiToken))) throw new TypeError('apiToken must be 16 to 200 printable characters with no spaces');
  if (!Array.isArray(allowedHosts) || allowedHosts.some(h => typeof h !== 'string')) throw new TypeError('allowedHosts must be a list of host names');
  if (!Array.isArray(fhirServers) || fhirServers.some(h => typeof h !== 'string')) throw new TypeError('fhirServers must be a list of URLs');
  const readFrom = FF.serverList(fhirServers);
  const hostNames = allowedHosts.map(h => h.trim().toLowerCase()).filter(Boolean);
  const digest = x => nodeCrypto.createHash('sha256').update(String(x)).digest();
  const tokenDigest = apiToken ? digest(apiToken) : null;
  if (typeof now !== 'function' || typeof log !== 'function') throw new TypeError('now and log must be functions');
  const loopback = LOOPBACK.includes(host);
  if (allowAuthoring && !loopback) throw new TypeError('--allow-authoring needs a loopback host (127.0.0.1, ::1 or localhost)');
  if (allowAdmin && !loopback) throw new TypeError('--allow-admin needs a loopback host (127.0.0.1, ::1 or localhost)');
  const ctx = { root, demo, demoInitial: demo, allowAuthoring, allowAdmin, now, uiDir, slicesDir, marketDir, installedDir, fhirServers: readFrom };

  const server = http.createServer(async (req, res) => {
    try {
      if (typeof req.url !== 'string' || req.url.length > MAX_URL || !req.url.startsWith('/')) throw new ApiError(400, 'bad-url', 'bad request URL');
      if (loopback) {          // DNS-rebinding guard: a loopback server answers only to its own loopback names
        const port = req.socket.localPort, hostHeader = String(req.headers.host || '').toLowerCase();
        if (!['127.0.0.1', 'localhost', '[::1]'].some(h => hostHeader === `${h}:${port}`)) throw new ApiError(403, 'bad-host', 'unexpected Host header');
      }
      const url = new URL(req.url, 'http://localhost');
      let segs;
      try { segs = url.pathname.split('/').slice(1).map(decodeURIComponent); } catch (e) { throw new ApiError(400, 'bad-url', 'bad percent-encoding in the path'); }
      if (hostNames.length && !(segs.length === 1 && segs[0] === 'health')) {   // S12.14b: a public deployment answers only to its own names
        const name = String(req.headers.host || '').toLowerCase().replace(/:\d{1,5}$/, '');
        if (!hostNames.includes(name)) throw new ApiError(421, 'bad-host', 'this host name is not allowed');
      }
      if (tokenDigest && ((segs.length === 1 && ['suggest', 'prefill', 'extract'].includes(segs[0])) || (segs.length === 3 && segs[0] === 'Questionnaire') || (segs.length === 3 && segs[0] === 'forms' && segs[2] === 'questionnaire') || segs[0] === 'cds-services')) {
        const m = /^Bearer ([\x21-\x7e]+)$/i.exec(String(req.headers.authorization || ''));
        if (!m || !nodeCrypto.timingSafeEqual(digest(m[1]), tokenDigest)) { send(res, 401, { error: { code: 'unauthorized', message: 'a bearer token is required' } }, { 'WWW-Authenticate': 'Bearer' }); return; }
      }
      const r = route(req.method, segs, { ...ctx, rawPath: req.url.split('?')[0], shared: ctx });
      if (!r) throw new ApiError(404, 'not-found', 'no such route');
      if (!r.allow.includes(req.method)) { send(res, 405, { error: { code: 'method-not-allowed', message: `use ${r.allow.join(' or ')}` } }, { Allow: r.allow.join(', ') }); return; }
      if (r.authoring && req.headers.origin !== undefined) {   // a browser page on another origin must not drive the authoring routes
        const port = req.socket.localPort;
        if (!['127.0.0.1', 'localhost', '[::1]'].some(h => req.headers.origin === `http://${h}:${port}`)) throw new ApiError(403, 'bad-origin', 'cross-origin request refused');
      }
      const out = await r.run(req, url);
      if (out.raw) sendRaw(res, out.status, out.raw, out.type, out.csp); else send(res, out.status, out.body, out.headers);
    } catch (e) {
      if (e instanceof ApiError) {
        send(res, e.status, { error: { code: e.code, message: e.message, ...(e.extra || {}) } }, e.status === 413 ? { Connection: 'close' } : undefined);
      } else {
        log(e);
        if (!res.headersSent) send(res, 500, { error: { code: 'internal', message: 'internal error' } });
        else res.end();
      }
    }
  });
  server.requestTimeout = 30000;
  return server;
}

function start(options) {
  const o = options || {};
  const server = createServer(o);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port === undefined ? 8080 : o.port, o.host || '127.0.0.1', () => resolve(server));
  });
}

function parseArgs(argv) {
  const out = { port: 8080, host: '127.0.0.1', root: REPO_ROOT, demo: false, allowAuthoring: false, allowAdmin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--port') { const v = val(); if (!/^\d{1,5}$/.test(v) || parseInt(v, 10) > 65535) throw new Error('--port must be a number from 0 to 65535'); out.port = parseInt(v, 10); }
    else if (a === '--host') out.host = val();
    else if (a === '--root') out.root = path.resolve(val());
    else if (a === '--slices') out.slicesDir = path.resolve(val());
    else if (a === '--market') out.marketDir = path.resolve(val());
    else if (a === '--installed') out.installedDir = path.resolve(val());
    else if (a === '--demo') out.demo = true;
    else if (a === '--allow-authoring') out.allowAuthoring = true;
    else if (a === '--allow-admin') out.allowAdmin = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (out.allowAuthoring && !LOOPBACK.includes(out.host)) throw new Error('--allow-authoring needs a loopback --host (127.0.0.1, ::1 or localhost)');
  if (out.allowAdmin && !LOOPBACK.includes(out.host)) throw new Error('--allow-admin needs a loopback --host (127.0.0.1, ::1 or localhost)');
  return out;
}

module.exports = { createServer, start, parseArgs, MAX_BODY, UI_FILES, UI_CSP, LLM_CSP };

// ---- self-test --------------------------------------------------------------------------------------------------------
async function selftest() {
  const assert = require('assert');
  const os = require('os');
  const crypto = require('crypto');
  const clone = x => JSON.parse(JSON.stringify(x));
  const read = f => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8'));
  const man = read('fixtures/bundles/manifest.json'), ASOF = man.asOf;
  const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc;
  const FEVER = `${SN}|386661006`, DM2 = `${SN}|44054006`, HTN = `${SN}|38341003`, TEMP = `${LN}|8310-5`, A1C = `${LN}|4548-4`, SYS = `${LN}|8480-6`;
  const STARTERS = ['body-temperature', 'hba1c', 'blood-pressure'];
  const tmpDirs = [];
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-api-')); tmpDirs.push(d); return d; };
  const now = () => new Date(`${ASOF}T10:00:00.000Z`);

  // content of the temp stores: forms, and a connectome slice folder (the only relationship source since S5.09d4b4a)
  const VS = require('../../vendor/vcc/slice');
  const baseSlice = read('fixtures/slices/fever-dm2.slice.json');
  const REVIEWED_BY = { reviewer: 'dr-test-reviewer', evidence: 'synthetic test evidence' };
  const sealSlice = x => { const y = clone(x); delete y.checksum; y.checksum = VS.sliceChecksum(y); return y; };
  const rel = (id, from, to, when, reviewStatus) => ({ id, relationType: 'signals', from: { kind: 'element', id: from }, to: { kind: 'element', id: to }, rationale: 'Synthetic test relation (draft / synthetic): not a clinical claim.', source: 'authored', reviewStatus, version: '0.1.0', when, ...(reviewStatus === 'reviewed' ? REVIEWED_BY : {}) });
  function testSlice(reviewStatus, only) {      // three relations at reviewStatus, plus one draft that must never fire without demo
    const x = clone(baseSlice);
    x.nodes.push({ kind: 'element', id: 'core.hypertension', version: '0.1.0', name: 'Hypertension' }, { kind: 'element', id: 'core.systolic', version: '0.1.0', name: 'Systolic blood pressure' });
    x.concepts.push({ element: 'core.hypertension', codes: [{ system: SN, code: '38341003', version: 'demo-1' }] }, { element: 'core.systolic', codes: [{ system: LN, code: '8480-6', version: 'demo-1' }] });
    const [fever, dm2] = x.relations;
    Object.assign(fever, { reviewStatus }, reviewStatus === 'reviewed' ? REVIEWED_BY : {}); Object.assign(dm2, { reviewStatus }, reviewStatus === 'reviewed' ? REVIEWED_BY : {});
    x.relations = [fever, dm2, rel('htn-signals-blood-pressure', 'core.hypertension', 'core.systolic', { not: { op: 'recency', concept: SYS, state: 'within', days: 90 } }, reviewStatus),
      rel('proposed-fever-hba1c', 'core.fever', 'dm.hba1c', undefined, 'draft')];
    x.relations.forEach(r => { if (r.when === undefined) delete r.when; });
    if (only) x.relations = x.relations.filter(r => only.includes(r.id));
    return sealSlice(x);
  }
  function writeSlices(root, slice) {
    const d = path.join(root, 'slices'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${slice.id}.slice.json`), JSON.stringify(slice, null, 2));
    fs.writeFileSync(path.join(d, 'installed.json'), JSON.stringify({ format: 'vcf/installed-slices/1', slices: [slice.id], activated: slice.relations.filter(r => r.relationType === 'signals').map(r => r.id) }, null, 2));   // test helper: activates all
  }
  function releasedRoot() {
    const root = tmp();
    for (const id of STARTERS) { FS.saveDraft(read(`forms/drafts/${id}.json`), { root }); FS.publishForm(id, { reviewedBy: 'dr-test-reviewer', root }); }
    writeSlices(root, testSlice('reviewed'));       // three reviewed relations and one draft: the draft may never be listed or fire when demo is off
    return root;
  }
  function demoRoot() {                       // drafts only: nothing released, one draft relation
    const root = tmp();
    for (const id of STARTERS) FS.saveDraft(read(`forms/drafts/${id}.json`), { root });
    writeSlices(root, testSlice('draft', ['fever-signals-body-temperature']));
    return root;
  }
  const snapshot = (root, skip = []) => {     // every file: relative path -> sha256 (so a write, delete or rename anywhere shows)
    const out = {};
    const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const rel = path.relative(root, p).split(path.sep).join('/'); if (!skip.some(s => rel === s || rel.startsWith(s + '/'))) out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } } };
    walk(root); return out;
  };

  // a tiny HTTP client that can set any Host header
  const open = async opts => { const s = createServer({ now, ...opts }); await new Promise(r => s.listen(0, '127.0.0.1', r)); s.port = s.address().port; return s; };
  const call = (server, method, p, { body, type, headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const h = { Host: `127.0.0.1:${server.port}`, ...headers };
    if (payload !== null) { h['Content-Type'] = type === undefined ? 'application/json' : type; h['Content-Length'] = Buffer.byteLength(payload); }
    const rq = http.request({ host: '127.0.0.1', port: server.port, method, path: p, headers: h }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch (e) { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    rq.on('error', reject);
    if (payload !== null) rq.write(payload);
    rq.end();
  });
  const errorCode = r => r.json && r.json.error && r.json.error.code;

  const expected = { 'fever-no-temperature': ['body-temperature'], 'fever-recent-temperature': [], 'dm2-no-hba1c': ['hba1c'], 'dm2-htn': ['blood-pressure', 'hba1c'], 'htn-only': ['blood-pressure'], empty: [] };
  assert.deepStrictEqual(man.bundles.map(m => m.file.replace('.json', '')).sort(), Object.keys(expected).sort(), 'all six fixtures are covered');
  const bundleOf = n => read(`fixtures/bundles/${n}.json`);
  const sg = (server, n, q = `?asOf=${ASOF}`) => call(server, 'POST', '/suggest' + q, { body: bundleOf(n) });

  // 0. the real repo is not touched by this test, and the module has no writing code of its own
  const realBefore = snapshot(REPO_ROOT, ['.git', 'node_modules']);
  const src = fs.readFileSync(__filename, 'utf8').split('\n// ---- self-test')[0];
  assert.ok(!/writeFile|appendFile|mkdir|rmSync|unlink|rename|createWriteStream|copyFile|chmod/.test(src.replace(/\/\/.*$/gm, '')), 'server code never writes files directly: authoring goes through saveDraft only');
  assert.ok(!/Access-Control|\bcors\b/i.test(src.replace(/\/\/.*$/gm, '')), 'no CORS headers are ever set');
  assert.ok(!/\.promoteToReviewed|\.retireRelationship|\.reviseRelationship|\.publishForm|releasePackage/.test(src), 'no code path reviews, promotes, retires, publishes or releases');

  // 1. read-only server over a released store
  const root = releasedRoot();
  const before = snapshot(root);
  const srv = await open({ root });
  try {
    // 1a. health, forms, questionnaires, relationships
    let r = await call(srv, 'GET', '/health');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'ok', JSON.stringify(r.json.problems)); assert.strictEqual(r.json.name, 'vcf');
    assert.deepStrictEqual(r.json.mode, { demo: false, authoring: false }); assert.strictEqual(r.json.readOnlyTowardEmr, true);
    assert.deepStrictEqual(r.json.counts, { forms: 3, relationships: 3 }, 'a draft relation is not counted');
    assert.ok(/synthetic/i.test(r.json.notice) && /not for clinical use/i.test(r.json.notice) && /synthetic/i.test(r.headers['x-vcf-notice']));
    assert.strictEqual(r.headers['cache-control'], 'no-store'); assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
    assert.ok(!Object.keys(r.headers).some(k => k.startsWith('access-control-')), 'no CORS headers');

    r = await call(srv, 'GET', '/forms');
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json.forms.map(f => f.id), ['blood-pressure', 'body-temperature', 'hba1c']); assert.deepStrictEqual(r.json.unavailable, []);
    for (const f of r.json.forms) { assert.strictEqual(f.version, 1); assert.strictEqual(f.status, 'released'); assert.strictEqual(f.demo, false); assert.deepStrictEqual(f.versions, [{ version: 1, status: 'released' }]); assert.ok(f.title && Array.isArray(f.contextConcepts)); }

    for (const id of STARTERS) {
      const want = FS.readReleased(id, 1, { root }).questionnaire;
      r = await call(srv, 'GET', `/forms/${id}/questionnaire`);
      assert.strictEqual(r.status, 200, id); assert.ok(/^application\/fhir\+json/.test(r.headers['content-type'])); assert.deepStrictEqual(r.json, want, id + ': the stored Questionnaire, unchanged');
      assert.strictEqual(r.json.resourceType, 'Questionnaire'); assert.strictEqual(r.headers['x-vcf-status'], 'released'); assert.strictEqual(r.headers['x-vcf-form-version'], '1');
      assert.deepStrictEqual((await call(srv, 'GET', `/forms/${id}/questionnaire?version=1`)).json, want);
    }
    for (const [p, st, code] of [['/forms/hba1c/questionnaire?version=2', 404, 'not-found'], ['/forms/nope/questionnaire', 404, 'not-found'], ['/forms/hba1c/questionnaire?version=0', 400, 'bad-version'], ['/forms/hba1c/questionnaire?version=abc', 400, 'bad-version'],
      ['/forms/hba1c/questionnaire?version=1.5', 400, 'bad-version'], ['/forms/hba1c/questionnaire?version=-1', 400, 'bad-version'], ['/forms/Bad_Id/questionnaire', 400, 'bad-id'], ['/forms/..%2f..%2fpackage/questionnaire', 400, 'bad-id'],
      ['/forms/%E0%A4%A/questionnaire', 400, 'bad-url'], ['/forms/hba1c/questionnaire/', 404, 'not-found'], ['/forms/', 404, 'not-found'], ['/nope', 404, 'not-found'], ['/forms/hba1c', 404, 'not-found']]) {
      r = await call(srv, 'GET', p); assert.strictEqual(r.status, st, p); assert.strictEqual(errorCode(r), code, p);
    }

    r = await call(srv, 'GET', '/relationships');
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json.relationships.map(x => x.relationship.id), ['fever-signals-body-temperature', 'htn-signals-blood-pressure', 'type-2-diabetes-signals-hba1c']);
    for (const x of r.json.relationships) { assert.strictEqual(x.reviewState, 'reviewed'); assert.strictEqual(x.demo, false); assert.strictEqual(x.relationship.status, 'reviewed'); assert.ok(x.relationship.trigger.anyOf.length && x.relationship.form.id); }
    assert.deepStrictEqual(r.json.unavailable.map(u => u.reason), ['draft-hidden'], 'the draft relation is said to be hidden, not served')

    // 1b. suggestions: all six fixtures; same answer as calling the runtime directly on the same stored data
    const forms = STARTERS.map(id => ({ id, version: 1, status: 'released' })), slicesNow = () => require('../slices/source').loadSlices({ dir: path.join(root, 'slices'), forms: STARTERS.map(id => FS.readReleased(id, 1, { root })), demo: false });
    const SSR = require('../slices/suggest'), CXR0 = require('../runtime/context');
    for (const name of Object.keys(expected)) {
      r = await sg(srv, name);
      assert.strictEqual(r.status, 200, name); assert.strictEqual(r.json.status, 'ok', name); assert.strictEqual(r.json.demo, false);
      assert.deepStrictEqual(r.json.suggestions.map(s => s.formId).sort(), expected[name], name);
      r.json.suggestions.forEach(s => { assert.strictEqual(s.demo, false); assert.strictEqual(s.reviewState, 'reviewed'); assert.ok(!s.text.startsWith('DEMO')); });
      assert.deepStrictEqual(r.json, SSR.suggestFromSlices(CXR0.resolveContext(bundleOf(name), { asOf: ASOF }), slicesNow(), { forms, demo: false }), name + ': the API adds nothing and drops nothing');
      assert.deepStrictEqual((await sg(srv, name, '')).json, r.json, name + ': the default asOf is the (injected) clock date at the edge');
      assert.deepStrictEqual((await call(srv, 'POST', `/suggest?asOf=${ASOF}`, { body: bundleOf(name), type: 'application/fhir+json; charset=utf-8' })).json, r.json, name + ': fhir+json accepted');
    }
    r = await sg(srv, 'fever-no-temperature'); assert.deepStrictEqual(r.json.suggestions.map(s => s.relationshipId), ['fever-signals-body-temperature'], 'the draft rule never fires');
    r = await sg(srv, 'fever-recent-temperature'); assert.strictEqual(r.json.suppressed.length, 1, 'suppression is reported, not hidden');

    // 1c. S5.13c3: pathway recommendations through the API (a separate list; never a form; S20.05c: one CDS Hooks card each)
    {
      const proot = releasedRoot(), sdir = path.join(proot, 'slices'), base = testSlice('reviewed', ['type-2-diabetes-signals-hba1c']);
      const pslice = sealSlice({ ...base, id: 'dm-pathway.slice', nodes: [...base.nodes, { kind: 'pathway', id: 'dm', version: '0.1.0', name: 'dm' }],
        relations: [{ id: 'dm2-signals-dm-pathway', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'pathway', id: 'dm' },
          rationale: 'Synthetic test relation (draft / synthetic): not a clinical claim.', source: 'authored', reviewStatus: 'reviewed', version: '0.1.0', ...REVIEWED_BY }] });
      fs.writeFileSync(path.join(sdir, `${pslice.id}.json`.replace('.json', '.slice.json')), JSON.stringify(pslice));
      const PSTEPS = require('../slices/pathway-steps'), dmSteps = [{ id: 'documentation', label: 'Documentation' }, { id: 'review', label: 'Review the plan', dueWithinHours: 24 }];
      fs.writeFileSync(path.join(sdir, PSTEPS.sidecarName(pslice.id)), PSTEPS.buildSidecar(pslice.id, [{ id: 'dm', version: '0.1.0', steps: dmSteps }]));   // S12.09b: written at install in real use
      const setList = activated => fs.writeFileSync(path.join(sdir, 'installed.json'), JSON.stringify({ format: 'vcf/installed-slices/1', slices: [testSlice('reviewed').id, pslice.id], activated }));
      const ps = await open({ root: proot });
      try {
        const base0 = ['type-2-diabetes-signals-hba1c'];
        setList(base0);
        r = await sg(ps, 'dm2-no-hba1c');
        assert.deepStrictEqual([r.status, r.json.pathways, r.json.suggestions.map(x => x.formId)], [200, [], ['hba1c']], 'not activated: no pathway; the form still comes');
        setList([...base0, 'dm2-signals-dm-pathway']);
        r = await sg(ps, 'dm2-no-hba1c');
        assert.deepStrictEqual(r.json.pathways.map(x => [x.pathwayId, x.pathwayVersion, x.relationshipId, x.reviewState, x.demo]), [['dm', '0.1.0', 'dm2-signals-dm-pathway', 'reviewed', false]]);
        assert.deepStrictEqual(r.json.suggestions.map(x => x.formId), ['hba1c'], 'the forms list is unchanged');
        r.json.pathways.forEach(x => assert.deepStrictEqual(require('../relationships/schema').validatePathwayRecommendation(x).errors, []));
        assert.deepStrictEqual([r.json.pathways[0].steps, r.json.pathways[0].reason], [dmSteps, 'Synthetic test relation (draft / synthetic): not a clinical claim.'], 'S12.09b: /suggest lists the pathway steps and the reason');
        fs.writeFileSync(path.join(sdir, PSTEPS.sidecarName(pslice.id)), fs.readFileSync(path.join(sdir, PSTEPS.sidecarName(pslice.id)), 'utf8').replace('Documentation', 'Changed'));
        r = await sg(ps, 'dm2-no-hba1c');
        assert.deepStrictEqual([r.status, r.json.pathways.length, r.json.pathways[0].steps], [200, 1, null], 'S12.09b: an edited steps file gives no steps; the pathway is still suggested');
        fs.writeFileSync(path.join(sdir, PSTEPS.sidecarName(pslice.id)), PSTEPS.buildSidecar(pslice.id, [{ id: 'dm', version: '0.1.0', steps: dmSteps }]));
        assert.ok(r.json.pathways[0].text.includes('pathway "dm"') && !r.json.pathways[0].text.startsWith('DEMO'));
        assert.deepStrictEqual((await sg(ps, 'fever-no-temperature')).json.pathways, [], 'fever gives no pathway');
        assert.deepStrictEqual((await sg(ps, 'empty')).json.pathways, [], 'an empty record gives none');
        const ins = await call(ps, 'POST', '/suggest', { body: {} });
        assert.deepStrictEqual([ins.status, ins.json.status, ins.json.pathways], [200, 'insufficient-context', []], 'insufficient context carries an empty list');
        // S20.05c: CDS Hooks gives one card for an activated pathway relation and none for an inactive one
        const dmRecord = bundleOf('dm2-no-hba1c').entry.map(e => e.resource), dmPatient = dmRecord.find(x => x.resourceType === 'Patient');
        const set = type => ({ resourceType: 'Bundle', type: 'searchset', entry: dmRecord.filter(x => x.resourceType === type).map(resource => ({ resource })) });
        const cdsReq = { hook: 'patient-view', hookInstance: 'x', context: { userId: 'Practitioner/1', patientId: dmPatient.id },
          prefetch: { patient: dmPatient, conditions: set('Condition'), observations: set('Observation'), responses: set('QuestionnaireResponse') } };
        const cardKinds = async () => { const c = await call(ps, 'POST', '/cds-services/vcf-form-suggestions', { body: cdsReq }); assert.strictEqual(c.status, 200);
          assert.deepStrictEqual(require('./cds-hooks').checkResponse(c.json), []); return c.json.cards.map(x => x.extension['com.viberounds.recommendation'].kind); };
        assert.deepStrictEqual(await cardKinds(), ['form', 'pathway']);
        setList(base0);
        assert.deepStrictEqual(await cardKinds(), ['form'], 'not activated: no pathway card');
      } finally { await new Promise(res => ps.close(res)); }
    }
    r = await sg(srv, 'dm2-htn', `?asOf=${ASOF}&patientId=nobody`); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'insufficient-context'); assert.deepStrictEqual(r.json.suggestions, []);
    r = await call(srv, 'POST', '/suggest', { body: {} }); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'insufficient-context'); assert.deepStrictEqual(r.json.suggestions, [], 'a non-Bundle object gives insufficient context, never a guess');

    // 1c. bad requests
    for (const [label, args, st, code] of [
      ['not JSON', ['POST', '/suggest', { raw: '{nope' }], 400, 'bad-json'], ['empty', ['POST', '/suggest', { raw: '  ' }], 400, 'empty-body'], ['array', ['POST', '/suggest', { raw: '[]' }], 400, 'bad-body'],
      ['string', ['POST', '/suggest', { raw: '"x"' }], 400, 'bad-body'], ['null', ['POST', '/suggest', { raw: 'null' }], 400, 'bad-body'], ['wrong type', ['POST', '/suggest', { body: {}, type: 'text/plain' }], 415, 'unsupported-media-type'],
      ['form type', ['POST', '/suggest', { body: {}, type: 'application/x-www-form-urlencoded' }], 415, 'unsupported-media-type'], ['bad asOf', ['POST', `/suggest?asOf=nonsense`, { body: bundleOf('empty') }], 400, 'bad-option'],
      ['empty asOf', ['POST', `/suggest?asOf=`, { body: bundleOf('empty') }], 400, 'bad-option'], ['empty patientId', ['POST', `/suggest?asOf=${ASOF}&patientId=`, { body: bundleOf('empty') }], 400, 'bad-option'],
      ['too large', ['POST', '/suggest', { raw: JSON.stringify({ resourceType: 'Bundle', pad: 'x'.repeat(MAX_BODY + 10) }) }], 413, 'too-large']]) {
      r = await call(srv, ...args); assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label); assert.ok(!/at .*\.js:\d+/.test(r.text), label + ': no stack trace');
    }
    r = await call(srv, 'POST', '/suggest'); assert.strictEqual(r.status, 415, 'no body, no content type');
    assert.strictEqual((await sg(srv, 'empty')).status, 200, 'the server still works after the errors');

    // 1c2. prefill (T-072a, F-035): simple prefill through the API; same answer as the runtime called directly; nothing is written
    {
      const PFR = require('../runtime/prefill'), CXR = require('../runtime/context');
      const withA1c = read('fixtures/prefill/dm2-with-hba1c.json');
      const pf = (n, form, q = '', b) => call(srv, 'POST', `/prefill?formId=${form}&asOf=${ASOF}${q}`, { body: b || bundleOf(n) });
      r = await pf(null, 'hba1c', '', withA1c);
      assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'ok'); assert.strictEqual(r.json.demo, false); assert.deepStrictEqual(r.json.form, { id: 'hba1c', version: 1, status: 'released' }); assert.strictEqual(r.json.asOf, ASOF);
      assert.strictEqual(r.json.prefilled.length, 1); const p0 = r.json.prefilled[0];
      assert.strictEqual(p0.value, 8.2, 'the latest HbA1c reading wins'); assert.ok(/^2026-08-20/.test(p0.source.date)); assert.strictEqual(p0.source.ageDays, 109, 'the age is returned so the screen can show it');
      assert.strictEqual(r.json.raw[p0.linkId], '8.2'); assert.strictEqual(r.json.response.status, 'in-progress', 'a prefilled response is never completed'); assert.ok(r.json.response.authored.startsWith(ASOF), 'authored comes from the injected clock');
      const want = PFR.prefill(FS.readReleased('hba1c', 1, { root }).questionnaire, CXR.resolveContext(withA1c, { asOf: ASOF }), { authored: now().toISOString() });
      const { demo: _d, form: _f, asOf: _a, patientId: _p, ...rest } = r.json; assert.strictEqual(typeof _p, 'string', 'patientId is the one added field (F-044)'); assert.deepStrictEqual(rest, want, 'the API adds nothing and drops nothing');
      assert.deepStrictEqual((await call(srv, 'POST', `/prefill?formId=hba1c&version=1&asOf=${ASOF}`, { body: withA1c, type: 'application/fhir+json' })).json, r.json, 'version pin and fhir+json give the same answer');
      assert.deepStrictEqual((await call(srv, 'POST', '/prefill?formId=hba1c', { body: withA1c })).json.asOf, ASOF, 'the default asOf is the (injected) clock date at the edge');
      r = await pf('dm2-no-hba1c', 'hba1c');
      assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json.prefilled, []); assert.strictEqual(r.json.response, null, 'nothing known: nothing filled, no response'); assert.ok(r.json.leftEmpty.some(x => x.reason === 'no-observation'));
      r = await pf('dm2-htn', 'blood-pressure'); assert.strictEqual(r.status, 200); assert.ok(r.json.prefilled.length >= 1 && r.json.prefilled.every(x => x.source.ageDays > 365), 'an old reading is filled but shows its age');
      r = await pf('fever-recent-temperature', 'body-temperature'); assert.strictEqual(r.json.prefilled.length, 1);
      r = await pf('empty', 'hba1c'); assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json.prefilled, []);
      r = await pf(null, 'hba1c', '&patientId=nobody', withA1c); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'insufficient-context'); assert.deepStrictEqual(r.json.prefilled, [], 'another patient\'s data is never used');
      r = await call(srv, 'POST', '/prefill?formId=hba1c', { body: {} }); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'insufficient-context'); assert.deepStrictEqual(r.json.prefilled, []);
      for (const [label, args, st, code] of [
        ['no formId', ['POST', `/prefill?asOf=${ASOF}`, { body: bundleOf('empty') }], 400, 'missing-form'], ['bad id', ['POST', '/prefill?formId=Bad_Id', { body: bundleOf('empty') }], 400, 'bad-id'],
        ['traversal', ['POST', '/prefill?formId=..%2f..%2fpackage', { body: bundleOf('empty') }], 400, 'bad-id'], ['unknown form', ['POST', '/prefill?formId=nope', { body: bundleOf('empty') }], 404, 'not-found'],
        ['unknown version', ['POST', '/prefill?formId=hba1c&version=2', { body: bundleOf('empty') }], 404, 'not-found'], ['bad version', ['POST', '/prefill?formId=hba1c&version=0', { body: bundleOf('empty') }], 400, 'bad-version'],
        ['bad asOf', ['POST', '/prefill?formId=hba1c&asOf=nonsense', { body: bundleOf('empty') }], 400, 'bad-option'], ['empty patientId', ['POST', '/prefill?formId=hba1c&patientId=', { body: bundleOf('empty') }], 400, 'bad-option'],
        ['not JSON', ['POST', '/prefill?formId=hba1c', { raw: '{nope' }], 400, 'bad-json'], ['empty body', ['POST', '/prefill?formId=hba1c', { raw: ' ' }], 400, 'empty-body'], ['array', ['POST', '/prefill?formId=hba1c', { raw: '[]' }], 400, 'bad-body'],
        ['wrong type', ['POST', '/prefill?formId=hba1c', { body: {}, type: 'text/plain' }], 415, 'unsupported-media-type'],
        ['too large', ['POST', '/prefill?formId=hba1c', { raw: JSON.stringify({ resourceType: 'Bundle', pad: 'x'.repeat(MAX_BODY + 10) }) }], 413, 'too-large'],
        ['GET', ['GET', '/prefill?formId=hba1c'], 405, 'method-not-allowed'], ['PUT', ['PUT', '/prefill?formId=hba1c', { body: {} }], 405, 'method-not-allowed'], ['trailing slash', ['POST', '/prefill/?formId=hba1c', { body: {} }], 404, 'not-found']]) {
        r = await call(srv, ...args); assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label); assert.ok(!/at .*\.js:\d+/.test(r.text), label + ': no stack trace');
      }
      const prePrefill = JSON.stringify((await call(srv, 'GET', '/forms')).json);
      await pf(null, 'hba1c', '', withA1c); assert.strictEqual(JSON.stringify((await call(srv, 'GET', '/forms')).json), prePrefill, 'prefill changes nothing');
      {   // S20.04a: SDC $populate and $extract over HTTP give what /prefill and /extract give, as Parameters
        const PR = ps => ({ resourceType: 'Parameters', parameter: ps }), fever = bundleOf('fever-recent-temperature');
        let o = await call(srv, 'POST', `/Questionnaire/body-temperature/$populate`, { body: PR([{ name: 'bundle', resource: fever }]), type: 'application/fhir+json' });
        assert.strictEqual(o.status, 200); assert.ok(/^application\/fhir\+json/.test(o.headers['content-type'])); assert.strictEqual(o.json.resourceType, 'Parameters');
        const qr = o.json.parameter.find(x => x.name === 'response').resource; assert.strictEqual(qr.resourceType, 'QuestionnaireResponse'); assert.strictEqual(qr.status, 'in-progress');
        const legacy = await call(srv, 'POST', `/prefill?formId=body-temperature`, { body: fever });
        assert.deepStrictEqual(qr.item, legacy.json.response.item, '$populate fills the same items as /prefill');
        const done = JSON.parse(JSON.stringify(qr)); done.status = 'completed';
        o = await call(srv, 'POST', `/Questionnaire/body-temperature/$extract`, { body: PR([{ name: 'questionnaire-response', resource: done }]) });
        assert.strictEqual(o.status, 200); const bnd = o.json.parameter.find(x => x.name === 'return').resource; assert.strictEqual(bnd.resourceType, 'Bundle');
        assert.deepStrictEqual(bnd, (await call(srv, 'POST', `/extract?formId=body-temperature`, { body: done })).json.bundle, '$extract returns the same Bundle as /extract');
        {   // S20.04b: no bundle, the patient is read from a listed FHIR server (a real loopback server here; the token goes only there)
          const feverRes = fever.entry.map(e => e.resource), seen = [];
          const fhir = require('http').createServer((rq, rs) => {
            seen.push([rq.url, rq.headers.authorization]);
            const u = new URL(rq.url, 'http://x'), m = /^\/fhir\/(\w+)(?:\/([\w-]+))?$/.exec(u.pathname); let body = { resourceType: 'Bundle', type: 'searchset', entry: [] };
            if (m && m[2]) body = feverRes.find(r => r.resourceType === m[1] && r.id === m[2]) || { resourceType: 'OperationOutcome', issue: [] };
            else if (m) body.entry = feverRes.filter(r => r.resourceType === m[1]).map(resource => ({ resource }));
            rs.setHeader('content-type', 'application/fhir+json'); rs.end(JSON.stringify(body));
          });
          await new Promise(r => fhir.listen(0, '127.0.0.1', r));
          const url = `http://127.0.0.1:${fhir.address().port}/fhir`, s2 = await open({ fhirServers: [url] });
          try {
            const sub = { name: 'subject', valueReference: { reference: 'Patient/pt-fever-b' } }, via = ps => call(s2, 'POST', '/Questionnaire/body-temperature/$populate', { body: PR(ps), type: 'application/fhir+json' });
            o = await via([sub, { name: 'fhirServer', valueUri: url }, { name: 'fhirAuthorization', valueString: 'tok-1234' }]);
            assert.strictEqual(o.status, 200, o.text); const got = o.json.parameter.find(x => x.name === 'response').resource;
            assert.deepStrictEqual(got.item, qr.item, 'read from the server gives the same items as the bundle in the request');
            assert.ok(seen.length >= 3 && seen.every(x => x[1] === 'Bearer tok-1234'), 'the token is sent to the listed server');
            for (const [label, ps, st, code] of [['both', [sub, { name: 'fhirServer', valueUri: url }, { name: 'bundle', resource: fever }], 400, 'bad-parameters'], ['no subject', [{ name: 'fhirServer', valueUri: url }], 400, 'bad-parameters'],
              ['not listed', [sub, { name: 'fhirServer', valueUri: 'http://127.0.0.1:9/fhir' }], 412, 'fhir-server'], ['server says 404', [{ name: 'subject', valueReference: { reference: 'Patient/pt-fever-b' } }, { name: 'fhirServer', valueUri: url + '/nope' }], 412, 'fhir-server']]) {
              seen.length = 0; r = await via(ps); assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label); if (label === 'not listed') assert.strictEqual(seen.length, 0, 'an unlisted server is never asked');
            }
            o = await call(srv, 'POST', '/Questionnaire/body-temperature/$populate', { body: PR([sub, { name: 'fhirServer', valueUri: url }]), type: 'application/fhir+json' });
            assert.strictEqual(o.status, 412, 'a server with no list reads nothing'); assert.strictEqual(errorCode(o), 'fhir-server');
          } finally { await new Promise(r => s2.close(r)); await new Promise(r => fhir.close(r)); }
        }
        {   // S20.04c: $extract as a transaction Bundle, written to a listed FHIR server only when the caller asks, then read back
          const store = new Map(), seen = [];
          const fhir = require('http').createServer((rq, rs) => {
            let raw = ''; rq.on('data', c => { raw += c; }); rq.on('end', () => {
              seen.push([rq.method, rq.url, rq.headers.authorization]); rs.setHeader('content-type', 'application/fhir+json');
              if (rq.method === 'POST' && rq.url === '/fhir') { const b = JSON.parse(raw); b.entry.forEach(e => store.set(e.request.url, e.resource)); return rs.end(JSON.stringify({ resourceType: 'Bundle', type: 'transaction-response', entry: b.entry.map(() => ({ response: { status: '201 Created' } })) })); }
              const hit = store.get(rq.url.replace(/^\/fhir\//, '')); rs.statusCode = hit ? 200 : 404; rs.end(JSON.stringify(hit || { resourceType: 'OperationOutcome', issue: [] }));
            });
          });
          await new Promise(r => fhir.listen(0, '127.0.0.1', r));
          const url = `http://127.0.0.1:${fhir.address().port}/fhir`, s2 = await open({ fhirServers: [url] });
          try {
            const ex = (server, ps) => call(server, 'POST', '/Questionnaire/body-temperature/$extract', { body: PR([{ name: 'questionnaire-response', resource: done }, ...ps]), type: 'application/fhir+json' });
            o = await ex(s2, [{ name: 'transaction', valueBoolean: true }]);   // asked for the transaction form only: nothing is written
            assert.strictEqual(o.status, 200); const tx = o.json.parameter.find(x => x.name === 'return').resource; assert.strictEqual(tx.type, 'transaction');
            assert.ok(!o.json.parameter.some(x => x.name === 'written') && seen.length === 0, 'no fhirServer: nothing is written');
            o = await ex(s2, [{ name: 'fhirServer', valueUri: url }, { name: 'fhirAuthorization', valueString: 'tok-1234' }]);
            assert.strictEqual(o.status, 200, o.text); assert.deepStrictEqual(o.json.parameter.find(x => x.name === 'return').resource, tx, 'the same transaction Bundle');
            assert.strictEqual(o.json.parameter.find(x => x.name === 'written').resource.type, 'transaction-response');
            assert.deepStrictEqual(seen[0], ['POST', '/fhir', 'Bearer tok-1234'], 'the token goes only to the listed server');
            const obs = tx.entry[0].resource, back = await (await fetch(`${url}/Observation/${obs.id}`)).json();
            assert.deepStrictEqual(back, obs, 'the extracted Observation is written and read back');
            await ex(s2, [{ name: 'fhirServer', valueUri: url }]); assert.strictEqual(store.size, tx.entry.length, 'writing again changes nothing (same ids)');
            seen.length = 0;
            for (const [label, server, ps, st, code] of [['not listed', s2, [{ name: 'fhirServer', valueUri: 'http://127.0.0.1:9/fhir' }], 412, 'fhir-server'], ['no list', srv, [{ name: 'fhirServer', valueUri: url }], 412, 'fhir-server'],
              ['listed base plus a path', s2, [{ name: 'fhirServer', valueUri: url + '/nope' }], 412, 'fhir-server'], ['token alone', s2, [{ name: 'fhirAuthorization', valueString: 'x' }], 400, 'bad-parameters'], ['transaction false', s2, [{ name: 'fhirServer', valueUri: url }, { name: 'transaction', valueBoolean: false }], 400, 'bad-parameters']]) {
              r = await ex(server, ps); assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label);
            }
            o = await call(s2, 'POST', '/Questionnaire/body-temperature/$extract', { body: PR([{ name: 'questionnaire-response', resource: qr }, { name: 'fhirServer', valueUri: url }]), type: 'application/fhir+json' });
            assert.strictEqual(o.status, 422, 'a refused response is never written'); assert.ok(!seen.some(x => x[0] === 'POST'), 'nothing was posted for a refusal or a bad parameter');
          } finally { await new Promise(r => s2.close(r)); await new Promise(r => fhir.close(r)); }
        }
        o = await call(srv, 'POST', `/Questionnaire/body-temperature/$extract`, { body: PR([{ name: 'questionnaire-response', resource: qr }]) });
        assert.strictEqual(o.status, 422); assert.strictEqual(o.json.resourceType, 'OperationOutcome'); assert.strictEqual(o.json.issue[0].diagnostics, 'not-final');
        for (const [label, m, pth, body, st, code] of [
          ['bad id', 'POST', '/Questionnaire/Bad_Id/$populate', PR([]), 400, 'bad-id'], ['unknown form', 'POST', '/Questionnaire/nope/$populate', PR([]), 404, 'not-found'],
          ['not Parameters', 'POST', '/Questionnaire/body-temperature/$populate', fever, 400, 'bad-parameters'], ['no bundle', 'POST', '/Questionnaire/body-temperature/$populate', PR([]), 400, 'bad-parameters'],
          ['no response', 'POST', '/Questionnaire/body-temperature/$extract', PR([]), 400, 'bad-parameters'], ['GET', 'GET', '/Questionnaire/body-temperature/$populate', undefined, 405, 'method-not-allowed'],
          ['other operation', 'POST', '/Questionnaire/body-temperature/$validate', PR([]), 404, 'not-found']]) {
          o = await call(srv, m, pth, body === undefined ? {} : { body }); assert.strictEqual(o.status, st, label); assert.strictEqual(errorCode(o), code, label);
        }
      }

      // 1c3. extract (T-073b, F-044): completed response -> Observation Bundle through the API; same answer as the runtime; refusals are 422 with the runtime's code; nothing is written
      {
        const RN = require('../../ui/renderer'), EXR = require('../runtime/extract');
        const qT = FS.readReleased('body-temperature', 1, { root }).questionnaire, qH = FS.readReleased('hba1c', 1, { root }).questionnaire;
        const num = q => { const f = it => (it.type === 'decimal' ? it : (it.item || []).map(f).find(Boolean)); return q.item.map(f).find(Boolean); };
        const mk = (q, v, st) => { const b = RN.buildResponse(q, { [num(q).linkId]: v }, { authored: now().toISOString(), ...(st ? { status: st } : {}) }); assert.ok(b.ok, 'test response builds'); return b.response; };
        const done = mk(qT, '38.5'), ex = (form, qs, body, o = {}) => call(srv, 'POST', `/extract?formId=${form}${qs}`, { body, ...o });
        const preExtract = JSON.stringify((await call(srv, 'GET', '/forms')).json);
        r = await ex('body-temperature', '&subject=Patient/p1', done);
        assert.strictEqual(r.status, 200); assert.strictEqual(r.json.status, 'ok'); assert.strictEqual(r.json.demo, false); assert.deepStrictEqual(r.json.form, { id: 'body-temperature', version: 1, status: 'released' });
        const ob = r.json.bundle.entry[0].resource; assert.strictEqual(ob.resourceType, 'Observation'); assert.strictEqual(ob.code.coding[0].code, '8310-5'); assert.strictEqual(ob.valueQuantity.value, 38.5); assert.strictEqual(ob.subject.reference, 'Patient/p1');
        const wantEx = EXR.extract(FS.readReleased('body-temperature', 1, { root }).questionnaire, done, { subject: 'Patient/p1' });
        const { demo: _d2, form: _f2, ...restEx } = r.json; assert.deepStrictEqual(restEx, wantEx, 'the API adds nothing and drops nothing');
        assert.deepStrictEqual((await ex('body-temperature', '&version=1&subject=Patient/p1', done, { type: 'application/fhir+json' })).json, r.json, 'version pin and fhir+json give the same answer');
        for (const [label, args, st, code] of [
          ['no subject anywhere', ['body-temperature', '', done], 422, 'no-subject'],
          ['in-progress response', ['body-temperature', '&subject=Patient/p1', mk(qT, '38.5', 'in-progress')], 422, 'not-final'],
          ['response for another form', ['body-temperature', '&subject=Patient/p1', mk(qH, '7.0')], 422, 'wrong-form'],
          ['not a response', ['body-temperature', '&subject=Patient/p1', { resourceType: 'Patient' }], 422, 'bad-response'],
          ['no formId', null, 400, 'missing-form'], ['bad subject', ['body-temperature', '&subject=nobody', done], 400, 'bad-option'], ['bad id', ['Bad_Id', '', done], 400, 'bad-id'], ['unknown form', ['nope', '', done], 404, 'not-found'],
          ['unknown version', ['body-temperature', '&version=2', done], 404, 'not-found'], ['bad version', ['body-temperature', '&version=0', done], 400, 'bad-version']]) {
          r = args === null ? await call(srv, 'POST', '/extract', { body: done }) : await ex(...args);
          assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label); assert.ok(!/at .*\.js:\d+/.test(r.text), label + ': no stack trace');
          if (st === 422) assert.deepStrictEqual(r.json.error.form, { id: 'body-temperature', version: 1, status: 'released' }, label + ': a refusal still names the form');
        }
        for (const [label, args, st, code] of [
          ['not JSON', ['POST', '/extract?formId=body-temperature', { raw: '{nope' }], 400, 'bad-json'], ['empty body', ['POST', '/extract?formId=body-temperature', { raw: ' ' }], 400, 'empty-body'], ['array', ['POST', '/extract?formId=body-temperature', { raw: '[]' }], 400, 'bad-body'],
          ['wrong type', ['POST', '/extract?formId=body-temperature', { body: {}, type: 'text/plain' }], 415, 'unsupported-media-type'],
          ['too large', ['POST', '/extract?formId=body-temperature', { raw: JSON.stringify({ resourceType: 'QuestionnaireResponse', pad: 'x'.repeat(MAX_BODY + 10) }) }], 413, 'too-large'],
          ['GET', ['GET', '/extract?formId=body-temperature'], 405, 'method-not-allowed'], ['PUT', ['PUT', '/extract?formId=body-temperature', { body: {} }], 405, 'method-not-allowed'], ['trailing slash', ['POST', '/extract/?formId=body-temperature', { body: {} }], 404, 'not-found']]) {
          r = await call(srv, ...args); assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label); assert.ok(!/at .*\.js:\d+/.test(r.text), label + ': no stack trace');
        }
        assert.strictEqual(JSON.stringify((await call(srv, 'GET', '/forms')).json), preExtract, 'extract changes nothing');
        r = await pf('fever-no-temperature', 'body-temperature'); assert.strictEqual(typeof r.json.patientId, 'string', '/prefill names the patient so the page can pass a subject'); assert.ok(r.json.patientId.length > 0);
        r = await call(srv, 'POST', `/prefill?formId=body-temperature&asOf=${ASOF}`, { body: {} }); assert.strictEqual(r.json.patientId, null, 'no patient: null, never a guess');
      }
    }

    // 1d. methods, hosts, no CORS, no HEAD, nothing under /authoring
    for (const [m, p, allow] of [['GET', '/suggest', 'POST'], ['PUT', '/suggest', 'POST'], ['DELETE', '/suggest', 'POST'], ['POST', '/health', 'GET'], ['DELETE', '/health', 'GET'], ['POST', '/forms', 'GET'], ['PUT', '/forms', 'GET'], ['POST', '/relationships', 'GET'], ['PUT', '/relationships', 'GET'], ['DELETE', '/forms/hba1c/questionnaire', 'GET'], ['OPTIONS', '/suggest', 'POST'], ['HEAD', '/health', 'GET'], ['PATCH', '/relationships', 'GET']]) {
      r = await call(srv, m, p, m === 'GET' || m === 'HEAD' || m === 'OPTIONS' ? {} : { body: {} }); assert.strictEqual(r.status, 405, m + ' ' + p); assert.strictEqual(r.headers.allow, allow, m + ' ' + p); assert.ok(!Object.keys(r.headers).some(k => k.startsWith('access-control-')));
    }
    for (const host of ['evil.example', `evil.example:${srv.port}`, '127.0.0.1.evil.example', `localhost.evil.example:${srv.port}`, '0.0.0.0:' + srv.port]) {
      r = await call(srv, 'GET', '/health', { headers: { Host: host } }); assert.strictEqual(r.status, 403, 'host ' + JSON.stringify(host)); assert.strictEqual(errorCode(r), 'bad-host');
    }
    assert.strictEqual((await call(srv, 'GET', '/health', { headers: { Host: `localhost:${srv.port}` } })).status, 200); assert.strictEqual((await call(srv, 'GET', '/health', { headers: { Host: `[::1]:${srv.port}` } })).status, 200);
    const unknown = await call(srv, 'GET', '/authoring/forms/hba1c');
    for (const [m, p, body] of [['GET', '/authoring/forms/hba1c'], ['PUT', '/authoring/forms/hba1c', read('forms/drafts/hba1c.json')], ['POST', '/authoring/relationships', { id: 'x' }], ['DELETE', '/authoring/forms/hba1c'], ['POST', '/authoring/relationships/x/promote', {}], ['POST', '/authoring', {}], ['PUT', '/authoring/relationships', {}]]) {
      r = await call(srv, m, p, body === undefined ? {} : { body });
      assert.strictEqual(r.status, 404, `${m} ${p} is a plain 404 without --allow-authoring`); assert.deepStrictEqual(r.json, unknown.json, `${m} ${p}: the same answer as any unknown route`);
    }
    assert.deepStrictEqual(snapshot(root), before, 'nothing on disk changed after every read, error and refused write above');
  } finally { await new Promise(r => srv.close(r)); }

  // 1e. the Fill page files (T-072c, F-036): a fixed allowlist, GET only, a strict CSP, no traversal, no listing
  {
    const UICSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'";
    const uiTmp = tmp(); fs.writeFileSync(path.join(uiTmp, 'fill.html'), '<!doctype html><title>fill</title>'); fs.writeFileSync(path.join(uiTmp, 'fill.js'), 'void 0;\n');
    fs.writeFileSync(path.join(uiTmp, 'secret.txt'), 'not for the browser'); fs.writeFileSync(path.join(uiTmp, 'preview.html'), '<p>not allowlisted</p>');
    const emptyUi = tmp();
    const uroot = releasedRoot(), ubefore = snapshot(uroot), uisnap = snapshot(uiTmp);
    const real = await open({ root: uroot });                                  // default uiDir: the repo's own ui/ folder
    const fake = await open({ root: uroot, uiDir: uiTmp });
    const none = await open({ root: uroot, uiDir: emptyUi });
    const withAuth = await open({ root: uroot, uiDir: uiTmp, allowAuthoring: true });
    try {
      // served with the right type and the CSP
      let r = await call(real, 'GET', '/ui/renderer.js');
      assert.strictEqual(r.status, 200); assert.strictEqual(r.text, fs.readFileSync(path.join(REPO_ROOT, 'ui', 'renderer.js'), 'utf8'), 'the real renderer is served byte for byte');
      assert.strictEqual(r.headers['content-type'], 'text/javascript; charset=utf-8'); assert.strictEqual(r.headers['content-security-policy'], UICSP);
      r = await call(real, 'GET', '/ui/vcf-ui.css');
      assert.strictEqual(r.status, 200); assert.strictEqual(r.text, fs.readFileSync(path.join(REPO_ROOT, 'ui', 'vcf-ui.css'), 'utf8'), 'the shared stylesheet is served byte for byte');
      assert.strictEqual(r.headers['content-type'], 'text/css; charset=utf-8'); assert.strictEqual(r.headers['content-security-policy'], UICSP);
      for (const srvx of [real, fake]) for (const [n, type, body] of [['fill.html', 'text/html; charset=utf-8', '<!doctype html><title>fill</title>'], ['fill.js', 'text/javascript; charset=utf-8', 'void 0;\n']]) {
        if (srvx === real) continue;                                           // fill.* do not exist in the repo until T-072d
        r = await call(srvx, 'GET', '/ui/' + n); assert.strictEqual(r.status, 200, n); assert.strictEqual(r.text, body, n); assert.strictEqual(r.headers['content-type'], type, n);
        assert.strictEqual(r.headers['content-security-policy'], UICSP, n); assert.strictEqual(r.headers['content-length'], String(Buffer.byteLength(body)), n);
        assert.strictEqual(r.headers['x-content-type-options'], 'nosniff'); assert.strictEqual(r.headers['cache-control'], 'no-store'); assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
        assert.ok(/synthetic/i.test(r.headers['x-vcf-notice'])); assert.ok(!Object.keys(r.headers).some(k => k.startsWith('access-control-')), 'no CORS headers on static files either');
      }
      r = await call(fake, 'GET', '/ui/fill.js?cache=1'); assert.strictEqual(r.status, 200, 'a query string is ignored');
      for (const n of ['fill.html', 'fill.js', 'renderer.js']) { r = await call(none, 'GET', '/ui/' + n); assert.strictEqual(r.status, 404, 'an allowlisted name with no file is a 404: ' + n); assert.strictEqual(errorCode(r), 'not-found'); assert.ok(!/ENOENT|\/tmp|vcf-api/.test(r.text), 'no path in the error'); }
      r = await call(real, 'GET', '/health'); assert.strictEqual(r.headers['content-security-policy'], "default-src 'none'", 'API answers keep the locked-down policy');

      // everything that is not exactly an allowlisted name is a plain 404, the same answer as any unknown route
      const home = await call(fake, 'GET', '/');
      assert.deepStrictEqual([home.status, home.headers.location], [302, '/ui/home.html'], 'the root address leads to the home page');
      const unknownBody = (await call(fake, 'GET', '/nothing-here')).json;
      for (const p of ['/ui', '/ui/', '/ui//', '/ui/fill.html/', '/ui/fill.html/x', '/ui/FILL.HTML', '/ui/Fill.js', '/ui/fill.htm', '/ui/fill.js.map', '/ui/preview.html', '/ui/secret.txt', '/ui/__proto__', '/ui/constructor', '/ui/hasOwnProperty', '/ui/toString',
        '/ui/../secret.txt', '/ui/../package.json', '/ui/..', '/ui/.', '/ui/..%2fsecret.txt', '/ui/..%2Fpackage.json', '/ui/%2e%2e%2fpackage.json', '/ui/%2e%2e/package.json', '/ui/..%5cpackage.json', '/ui/sub%2ffill.html', '/ui/%2ffill.html', '/ui/fill.html%00', '/ui/fill.html%2500', '/ui/fill.html%20',
        '/ui/fill.html;x', '/ui/\\\\fill.html', '/ui/....//fill.js', '/UI/fill.html', '/ui%2ffill.html', '/forms/ui/fill.html']) {
        r = await call(fake, 'GET', p); assert.strictEqual(r.status, 404, `GET ${p} must be a 404, got ${r.status}`); assert.ok(!r.text.includes('not for the browser') && !r.text.includes('not allowlisted') && !r.text.includes('<title>'), `GET ${p} leaked a file`);
        assert.strictEqual(r.headers['content-type'], 'application/json; charset=utf-8'); assert.strictEqual(errorCode(r), 'not-found'); assert.deepStrictEqual(r.json, unknownBody, `GET ${p}: the same answer as any unknown route`);
      }
      r = await call(fake, 'GET', '/ui/%'); assert.strictEqual(r.status, 400, 'bad percent-encoding is a 400'); assert.strictEqual(errorCode(r), 'bad-url');

      // GET only
      for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) for (const n of ['fill.html', 'fill.js', 'renderer.js']) {
        r = await call(real, m, '/ui/' + n, { body: {} }); assert.strictEqual(r.status, 405, `${m} /ui/${n}`); assert.strictEqual(r.headers.allow, 'GET', `${m} /ui/${n}`); assert.strictEqual(errorCode(r), 'method-not-allowed');
      }
      for (const m of ['POST', 'PUT', 'DELETE']) { r = await call(fake, m, '/ui/secret.txt', { body: {} }); assert.strictEqual(r.status, 404, `${m} on a name that is not allowlisted`); }
      r = await call(fake, 'POST', '/ui/fill.html', { body: { a: 1 }, type: 'text/plain' }); assert.strictEqual(r.status, 405);

      // the host guard still applies; the authoring flag changes nothing here
      for (const host of ['evil.example', `evil.example:${fake.port}`, '127.0.0.1.evil.example']) { r = await call(fake, 'GET', '/ui/fill.html', { headers: { Host: host } }); assert.strictEqual(r.status, 403, host); assert.strictEqual(errorCode(r), 'bad-host'); assert.ok(!r.text.includes('<title>')); }
      r = await call(withAuth, 'GET', '/ui/fill.html'); assert.strictEqual(r.status, 200); assert.strictEqual(r.headers['content-security-policy'], UICSP);
      r = await call(withAuth, 'GET', '/ui/secret.txt'); assert.strictEqual(r.status, 404);

      // options and the source text of the route
      for (const bad of ['', 5, null, {}]) assert.throws(() => createServer({ uiDir: bad }), TypeError, 'uiDir ' + JSON.stringify(bad));
      const code = src.replace(/\/\/.*$/gm, '');
      assert.ok(/script-src 'self'/.test(UI_CSP) && !/unsafe-eval|unsafe-inline'?\s*[;]?[^;]*script-src/.test(UI_CSP) && !/script-src[^;]*unsafe/.test(UI_CSP) && !/https?:|\*/.test(UI_CSP), 'the CSP allows only own scripts and no remote origin');
      assert.strictEqual(UI_CSP, UICSP); assert.deepStrictEqual(Object.keys(UI_FILES).sort(), ['admin.html', 'admin.js', 'builder.html', 'builder.js', 'fill.html', 'fill.js', 'home.html', 'llm.html', 'llm.js', 'renderer.js', 'vcf-ui.css'], 'the allowlist is exactly these eleven names');
      assert.ok(!/readdirSync\([^)]*uiDir|createReadStream|readFileSync\([^)]*(?:req|url|segs)/.test(code), 'no directory listing and no file read from a request value');
      assert.deepStrictEqual(snapshot(uroot), ubefore, 'serving files changes nothing in the store'); assert.deepStrictEqual(snapshot(uiTmp), uisnap, 'serving files changes nothing in the ui folder');
    } finally { for (const x of [real, fake, none, withAuth]) await new Promise(rs => x.close(rs)); }
  }

  // 2. a new release or draft shows up without a restart; a tampered file is reported and never served
  {
    const rt = releasedRoot(), s = await open({ root: rt });
    try {
      assert.strictEqual((await call(s, 'GET', '/forms')).json.forms.length, 3);
      const f = FS.readReleased('hba1c', 1, { root: rt }), v2 = clone(f); v2.version = 2; v2.questionnaire.version = '2'; v2.title = 'HbA1c (v2, synthetic)'; delete v2.checksum; v2.status = 'draft'; delete v2.reviewedBy;
      FS.saveDraft(S.seal(v2), { root: rt }); FS.publishForm('hba1c', { reviewedBy: 'dr-test-reviewer', root: rt });
      let r = await call(s, 'GET', '/forms'); const h = r.json.forms.find(x => x.id === 'hba1c');
      assert.strictEqual(h.version, 2); assert.deepStrictEqual(h.versions.map(x => x.version), [1, 2]); assert.strictEqual(h.title, 'HbA1c (v2, synthetic)');
      assert.strictEqual((await call(s, 'GET', '/forms/hba1c/questionnaire')).headers['x-vcf-form-version'], '2'); assert.strictEqual((await call(s, 'GET', '/forms/hba1c/questionnaire?version=1')).headers['x-vcf-form-version'], '1');
      // tamper with the released body-temperature file
      const file = path.join(rt, 'released', 'forms', 'body-temperature', '1.json'); fs.chmodSync(file, 0o644);
      const t = JSON.parse(fs.readFileSync(file, 'utf8')); t.title = 'tampered'; fs.writeFileSync(file, JSON.stringify(t, null, 2));
      r = await call(s, 'GET', '/forms'); assert.deepStrictEqual(r.json.forms.map(x => x.id), ['blood-pressure', 'hba1c']); assert.deepStrictEqual(r.json.unavailable.map(x => [x.id, x.version]), [['body-temperature', 1]]);
      assert.strictEqual((await call(s, 'GET', '/forms/body-temperature/questionnaire')).status, 404, 'a tampered form is never served');
      r = await call(s, 'GET', '/health'); assert.strictEqual(r.json.status, 'degraded'); assert.ok(r.json.problems.forms.some(p => p.file.includes('body-temperature')));
      r = await sg(s, 'fever-no-temperature'); assert.deepStrictEqual(r.json.suggestions, [], 'a suggestion for a form that cannot be served is not made');
      // an altered slice file (content changed, checksum not) is not served, is said in /health, and nothing fires from it
      const sf = path.join(rt, 'slices', `${baseSlice.id}.slice.json`);
      const x = JSON.parse(fs.readFileSync(sf, 'utf8')); x.version = '0.9.9'; fs.writeFileSync(sf, JSON.stringify(x, null, 2));
      r = await call(s, 'GET', '/relationships'); assert.deepStrictEqual(r.json.relationships, []); assert.ok(r.json.unavailable.some(u => u.reason === 'invalid-or-altered'));
      assert.deepStrictEqual((await sg(s, 'dm2-no-hba1c')).json.suggestions, [], 'an altered slice never fires');
      r = await call(s, 'GET', '/health'); assert.ok(r.json.problems.slices.some(p => p.reason === 'invalid-or-altered'));
      // no install list at all: no relationships, said in /health, still answers 200 (a missing source is shown as missing)
      fs.rmSync(path.join(rt, 'slices'), { recursive: true });
      r = await call(s, 'GET', '/relationships'); assert.deepStrictEqual([r.status, r.json.relationships], [200, []]);
      r = await sg(s, 'dm2-no-hba1c'); assert.deepStrictEqual([r.status, r.json.suggestions], [200, []]);
      r = await call(s, 'GET', '/health'); assert.ok(r.json.problems.slices.some(p => p.reason === 'no-install-list') && r.json.counts.relationships === 0 && r.json.relationshipSource === 'slices');
      // junk in the stores: stray files and bad names are reported, the rest keeps working
      fs.writeFileSync(path.join(rt, 'released', 'forms', 'hba1c', 'notes.txt'), 'x'); fs.mkdirSync(path.join(rt, 'released', 'forms', 'Bad_Name'));
      r = await call(s, 'GET', '/forms'); assert.ok(r.json.unavailable.some(u => u.code === 'bad-id')); assert.strictEqual((await call(s, 'GET', '/health')).status, 200);
    } finally { await new Promise(r => s.close(r)); }
  }

  // 3. demo mode: drafts only appear when the server is started with it, and every suggestion is labelled
  {
    const rd = demoRoot(), plain = await open({ root: rd }), demo = await open({ root: rd, demo: true });
    try {
      let r = await call(plain, 'GET', '/forms'); assert.deepStrictEqual(r.json.forms, []); assert.strictEqual((await call(plain, 'GET', '/forms/hba1c/questionnaire')).status, 404, 'a draft form is not served without demo');
      assert.deepStrictEqual((await call(plain, 'GET', '/relationships')).json.relationships, []); assert.deepStrictEqual((await sg(plain, 'fever-no-temperature')).json.suggestions, []);
      r = await call(demo, 'GET', '/forms'); assert.deepStrictEqual(r.json.forms.map(f => [f.id, f.status, f.demo]), [['blood-pressure', 'draft', true], ['body-temperature', 'draft', true], ['hba1c', 'draft', true]]);
      r = await call(demo, 'GET', '/forms/hba1c/questionnaire'); assert.strictEqual(r.status, 200); assert.strictEqual(r.headers['x-vcf-status'], 'draft (demo)');
      r = await call(demo, 'GET', '/relationships'); assert.deepStrictEqual(r.json.relationships.map(x => [x.relationship.id, x.reviewState, x.demo]), [['fever-signals-body-temperature', 'draft', true]]);
      assert.strictEqual((await call(demo, 'GET', '/health')).json.mode.demo, true);
      r = await sg(demo, 'fever-no-temperature'); assert.strictEqual(r.json.demo, true); assert.strictEqual(r.json.suggestions.length, 1);
      const s = r.json.suggestions[0]; assert.strictEqual(s.demo, true); assert.strictEqual(s.reviewState, 'draft'); assert.ok(s.text.startsWith('DEMO (relationship not reviewed): '));
      assert.deepStrictEqual((await sg(demo, 'empty')).json.suggestions, []);
      const pfb = read('fixtures/prefill/dm2-with-hba1c.json');         // prefill: a draft form is usable only in demo mode, and is labelled
      r = await call(plain, 'POST', `/prefill?formId=hba1c&asOf=${ASOF}`, { body: pfb }); assert.strictEqual(r.status, 404, 'a draft form is not prefilled without demo');
      r = await call(demo, 'POST', `/prefill?formId=hba1c&asOf=${ASOF}`, { body: pfb }); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.demo, true); assert.strictEqual(r.json.form.status, 'draft (demo)'); assert.strictEqual(r.json.prefilled.length, 1);
      assert.deepStrictEqual((await sg(demo, 'empty')).json.suggestions, []);
    } finally { await new Promise(r => plain.close(r)); await new Promise(r => demo.close(r)); }
  }

  // 4. authoring routes: only with the flag, only drafts, nothing released or reviewed can change
  {
    const ra = releasedRoot(), s = await open({ root: ra, allowAuthoring: true });
    try {
      assert.strictEqual((await call(s, 'GET', '/health')).json.mode.authoring, true);
      const frozen = ['released', 'slices'];
      const guarded = () => { const o = snapshot(ra); for (const k of Object.keys(o)) if (!(k.startsWith('released/') || k.startsWith('slices/'))) delete o[k]; return o; };
            const lockedBefore = guarded(); assert.ok(Object.keys(lockedBefore).length > 4);
      const f1 = read('forms/drafts/hba1c.json');
      // forms
      let r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f1 }); assert.strictEqual(r.status, 409); assert.strictEqual(errorCode(r), 'version-released', 'a released version is never overwritten');
      const v2 = clone(f1); v2.version = 2; v2.questionnaire.version = '2'; v2.title = 'HbA1c (draft v2, synthetic)'; delete v2.checksum; const f2 = S.seal(v2);
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2 }); assert.strictEqual(r.status, 200, r.text); assert.deepStrictEqual([r.json.saved, r.json.version, r.json.status], ['forms/drafts/hba1c.json', 2, 'draft']);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(ra, 'forms', 'drafts', 'hba1c.json'), 'utf8')), f2, 'the draft is on disk as sent');
      assert.strictEqual((await call(s, 'GET', '/forms')).json.forms.find(f => f.id === 'hba1c').version, 1, 'a saved draft is not served as a form (no demo)');
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2 }); assert.strictEqual(r.status, 200, 'a draft can be saved again (it is a draft)');
      const rel1 = { ...f2, status: 'released', reviewedBy: 'someone' }; delete rel1.checksum;
      for (const [label, p, body, st, code] of [
        ['path id differs', '/authoring/forms/hba1c', { ...f2, id: 'other-form' }, 400, 'id-mismatch'], ['bad id in path', '/authoring/forms/Bad_Id', f2, 400, 'bad-id'], ['not a draft', '/authoring/forms/hba1c', S.seal(rel1), 422, 'not-a-draft'],
        ['not a form', '/authoring/forms/hba1c', { id: 'hba1c' }, 422, 'invalid-form'], ['bad checksum', '/authoring/forms/hba1c', { ...f2, checksum: 'sha256:' + '0'.repeat(64) }, 422, 'invalid-form'], ['traversal id', '/authoring/forms/..%2f..%2fetc', f2, 400, 'bad-id']]) {
        r = await call(s, 'PUT', p, { body }); assert.strictEqual(r.status, st, label); assert.strictEqual(errorCode(r), code, label);
      }
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2, type: 'text/plain' }); assert.strictEqual(r.status, 415);
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { raw: '{' }); assert.strictEqual(errorCode(r), 'bad-json');
      r = await call(s, 'POST', '/authoring/forms/hba1c', { body: f2 }); assert.strictEqual(r.status, 405); assert.strictEqual(r.headers.allow, 'PUT');
      // D-11: VCF no longer writes relationships; the route is gone even with the flag (the same 404 as any unknown route)
      const unknownA = await call(s, 'GET', '/authoring/nothing-here');
      for (const [m, p] of [['POST', '/authoring/relationships'], ['GET', '/authoring/relationships'], ['PUT', '/authoring/relationships'], ['POST', '/authoring/relationships/x/promote']]) {
        r = await call(s, m, p, { body: { id: 'gone-route' } });
        assert.strictEqual(r.status, 404, `${m} ${p} is a plain 404 with the flag on`); assert.deepStrictEqual(r.json, unknownA.json, `${m} ${p}: the same answer as any unknown route`);
      }
      assert.ok(!fs.existsSync(path.join(ra, 'relationships')), 'the gone route writes nothing, and no relationships/ folder exists');
      assert.deepStrictEqual(guarded(), lockedBefore, 'released forms and slices are byte-identical after all authoring calls');
      assert.deepStrictEqual(Object.keys(snapshot(ra)).filter(k => !frozen.some(f => k.startsWith(f + '/'))).sort().filter(k => !/^forms\/(drafts|audit)/.test(k)), [], 'writes landed only in forms/drafts + audit');
      // the reviewed set is unchanged
      r = await sg(s, 'fever-no-temperature'); assert.deepStrictEqual(r.json.suggestions.map(x => x.relationshipId), ['fever-signals-body-temperature']);
      assert.strictEqual((await call(s, 'GET', '/relationships')).json.relationships.length, 3);
      // browser guards on the authoring routes
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2, headers: { Origin: 'http://evil.example' } }); assert.strictEqual(r.status, 403); assert.strictEqual(errorCode(r), 'bad-origin');
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2, headers: { Origin: 'null' } }); assert.strictEqual(r.status, 403);
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2, headers: { Origin: `http://127.0.0.1:${s.port + 1}` } }); assert.strictEqual(r.status, 403, 'another port is another origin');
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2, headers: { Origin: `http://127.0.0.1:${s.port}` } }); assert.strictEqual(r.status, 200, 'same origin is fine');
      r = await call(s, 'PUT', '/authoring/forms/hba1c', { body: f2, headers: { Host: 'evil.example' } }); assert.strictEqual(r.status, 403); assert.strictEqual(errorCode(r), 'bad-host');
      assert.deepStrictEqual(guarded(), lockedBefore);
    } finally { await new Promise(r => s.close(r)); }
  }

  // 4b. an unexpected failure gives a plain 500 with no detail, is logged, and the server keeps serving
  {
    const logged = [], s = await open({ root, now: () => { throw new Error('boom secret detail'); }, log: e => logged.push(e) });
    try {
      const r = await call(s, 'POST', '/suggest', { body: bundleOf('empty') });
      assert.strictEqual(r.status, 500); assert.strictEqual(errorCode(r), 'internal'); assert.deepStrictEqual(Object.keys(r.json.error).sort(), ['code', 'message']);
      assert.ok(!/boom|secret|\.js|at /.test(r.text), 'no message, path or stack in the response'); assert.strictEqual(logged.length, 1); assert.ok(/boom/.test(logged[0].message), 'the detail goes to the log');
      assert.strictEqual((await call(s, 'GET', '/health')).status, 200, 'the server keeps serving');
      assert.strictEqual((await call(s, 'POST', `/suggest?asOf=${ASOF}`, { body: bundleOf('empty') })).status, 200, 'a request that does not need the clock still works');
    } finally { await new Promise(r => s.close(r)); }
  }

  // 3b. S12.03: demo mode is a switch on the admin page: no restart; only draft relations are affected; reviewed ones work both ways
  {   // S12.14b: bearer token and host names on a public (non-loopback) deployment
    const TOKEN = 'abcd1234abcd1234abcd', rd = releasedRoot();
    const pub = await open({ root: rd, host: '0.0.0.0', apiToken: TOKEN, allowedHosts: ['vcf.example.com'] }), plain = await open({ root: rd, host: '0.0.0.0' });
    const hdr = (extra = {}) => ({ Host: 'vcf.example.com', ...extra });
    const bundle = { resourceType: 'Bundle', type: 'collection', entry: [] };
    try {
      for (const bad of ['short', 'has a space in it 1234', 'x'.repeat(201), 5]) assert.throws(() => createServer({ apiToken: bad }), TypeError, 'a bad token shape is refused');
      assert.throws(() => createServer({ allowedHosts: 'vcf.example.com' }), TypeError);
      for (const [m, p, b] of [['POST', '/suggest?asOf=2026-12-08&patientId=p1', bundle], ['POST', '/prefill?formId=hba1c&version=1', bundle], ['POST', '/extract?formId=hba1c&version=1', {}], ['GET', '/forms/hba1c/questionnaire?version=1'], ['GET', '/cds-services'], ['POST', '/cds-services/vcf-form-suggestions', {}]]) {
        let r = await call(pub, m, p, { body: b, headers: hdr() });
        assert.strictEqual(r.status, 401, `${m} ${p} without a token`); assert.strictEqual(errorCode(r), 'unauthorized'); assert.strictEqual(r.headers['www-authenticate'], 'Bearer');
        r = await call(pub, m, p, { body: b, headers: hdr({ Authorization: 'Bearer ' + TOKEN.slice(0, -1) + 'X' }) }); assert.strictEqual(r.status, 401, 'a wrong token');
        r = await call(pub, m, p, { body: b, headers: hdr({ Authorization: TOKEN }) }); assert.strictEqual(r.status, 401, 'no Bearer word');
        r = await call(pub, m, p, { body: b, headers: hdr({ Authorization: 'bearer ' + TOKEN }) }); assert.notStrictEqual(r.status, 401, `${m} ${p} with the token passes the sign-in`);
        assert.ok(!JSON.stringify(r.json || r.text || '').includes(TOKEN), 'the token is never echoed');
      }
      assert.strictEqual((await call(pub, 'GET', '/health', { headers: hdr() })).status, 200, '/health is open');
      assert.strictEqual((await call(pub, 'GET', '/forms', { headers: hdr() })).status, 200, '/forms is open');
      assert.strictEqual((await call(pub, 'GET', '/ui/fill.html', { headers: hdr() })).status, 200, '/ui is open');
      let r = await call(pub, 'POST', '/suggest?asOf=2026-12-08&patientId=p1', { body: bundle, headers: { Host: 'evil.example', Authorization: 'Bearer ' + TOKEN } });
      assert.deepStrictEqual([r.status, errorCode(r)], [421, 'bad-host'], 'an unlisted Host is refused even with the token');
      r = await call(pub, 'GET', '/forms', { headers: { Host: 'vcf.example.com:443' } }); assert.strictEqual(r.status, 200, 'a port on a listed name is fine');
      assert.strictEqual((await call(pub, 'GET', '/forms', { headers: { Host: 'evil.example' } })).status, 421);
      assert.strictEqual((await call(pub, 'GET', '/health', { headers: { Host: 'evil.example' } })).status, 200, '/health is exempt from the host list');
      // nothing set: nothing changes
      r = await call(plain, 'POST', '/suggest?asOf=2026-12-08&patientId=p1', { body: bundle, headers: { Host: 'anything.example' } }); assert.notStrictEqual(r.status, 401); assert.notStrictEqual(r.status, 421);
    } finally { pub.closeAllConnections(); plain.closeAllConnections(); pub.close(); plain.close(); }
  }
  {
    const rd = releasedRoot();           // released forms; fever -> temperature is reviewed, fever -> hba1c is a draft
    const s = await open({ root: rd, allowAdmin: true }), noAdmin = await open({ root: rd }), started = await open({ root: rd, allowAdmin: true, demo: true });
    const ids = r => r.json.suggestions.map(x => [x.relationshipId, x.demo]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
    const REV = ['fever-signals-body-temperature', false], DRAFT = ['proposed-fever-hba1c', true];
    try {
      assert.strictEqual((await call(noAdmin, 'GET', '/admin/demo')).status, 404, 'no admin flag, no route');
      assert.deepStrictEqual((await call(s, 'GET', '/admin/demo')).json, { demo: false, initial: false }, 'default OFF');
      assert.deepStrictEqual(ids(await sg(s, 'fever-no-temperature')), [REV], 'OFF: the reviewed relation speaks, the draft does not');
      let r = await call(s, 'PUT', '/admin/demo', { body: { demo: true } });
      assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json, { demo: true, initial: false });
      assert.strictEqual((await call(s, 'GET', '/health')).json.mode.demo, true);
      assert.deepStrictEqual(ids(await sg(s, 'fever-no-temperature')), [DRAFT, REV].sort((x, y) => (x[0] < y[0] ? -1 : 1)), 'ON: the draft speaks too, labelled demo; the reviewed one is not marked demo');
      const dr = (await sg(s, 'fever-no-temperature')).json.suggestions.find(x => x.demo); assert.ok(dr.text.startsWith('DEMO (relationship not reviewed): '));
      assert.strictEqual((await call(s, 'GET', '/admin/relations')).json.relations.find(x => x.id === DRAFT[0]).notUsed, null, 'the admin list follows the switch');
      r = await call(s, 'PUT', '/admin/demo', { body: { demo: false } }); assert.deepStrictEqual(r.json, { demo: false, initial: false });
      assert.deepStrictEqual(ids(await sg(s, 'fever-no-temperature')), [REV], 'OFF again: back to reviewed only');
      assert.strictEqual((await call(s, 'GET', '/admin/relations')).json.relations.find(x => x.id === DRAFT[0]).notUsed, 'draft-hidden');
      for (const bad of [{}, { demo: 'true' }, { demo: 1 }, { demo: null }]) assert.strictEqual(errorCode(await call(s, 'PUT', '/admin/demo', { body: bad })), 'bad-demo', JSON.stringify(bad));
      assert.strictEqual((await call(s, 'PUT', '/admin/demo', { body: [] })).status, 400, 'not an object: refused by the JSON reader');
      assert.strictEqual((await call(s, 'PUT', '/admin/demo', { body: { demo: true }, headers: { Origin: 'http://evil.example' } })).status, 403, 'another site cannot flip it');
      assert.strictEqual((await call(s, 'PUT', '/admin/demo', { body: { demo: true }, type: 'text/plain' })).status, 415);
      assert.strictEqual((await call(s, 'GET', '/admin/demo')).json.demo, false, 'refused requests changed nothing');
      assert.deepStrictEqual((await call(started, 'GET', '/admin/demo')).json, { demo: true, initial: true }, '--demo is the start value');
      assert.deepStrictEqual((await call(started, 'PUT', '/admin/demo', { body: { demo: false } })).json, { demo: false, initial: true });
      assert.deepStrictEqual(ids(await sg(started, 'fever-no-temperature')), [REV], 'a server started with --demo can be switched off');
    } finally { for (const x of [s, noAdmin, started]) await new Promise(r => x.close(r)); }
  }

  // 4b. admin routes (S5.10b): 404 without the flag; a saved choice changes /suggest
  {
    const ad = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-adm-')); tmpDirs.push(ad);
    fs.cpSync(path.join(root, 'released'), path.join(ad, 'released'), { recursive: true });
    writeSlices(ad, testSlice('reviewed'));
    const body = { activated: ['no-such'] };
    let s = await start({ root: ad, port: 0, now });
    s.port = s.address().port;
    assert.strictEqual((await call(s, 'GET', '/admin/relations')).status, 404);
    assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body })).status, 404);
    await new Promise(r => s.close(r));
    s = await start({ root: ad, port: 0, now, allowAdmin: true });
    s.port = s.address().port;
    const list = (await call(s, 'GET', '/admin/relations')).json;
    const count = async () => (await call(s, 'GET', '/relationships')).json.relationships.length;
    const had = await count();
    assert.ok(had > 0);
    assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body })).status, 422);
    assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body: { activated: [] }, headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body: { activated: [] }, type: 'text/plain' })).status, 415);
    const suggested = async () => (await call(s, 'POST', `/suggest?asOf=${ASOF}`, { body: bundleOf('dm2-no-hba1c') })).json.suggestions.length;
    assert.ok(await suggested() > 0);
    assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body: { activated: [] } })).status, 200);   // S5.11: nothing activated, nothing suggested
    assert.deepStrictEqual([await count(), await suggested()], [0, 0]);
    await new Promise(r => s.close(r));
    assert.throws(() => createServer({ allowAdmin: true, host: '0.0.0.0' }), TypeError);
    assert.throws(() => parseArgs(['--allow-admin', '--host', '0.0.0.0']), Error);
  }

  // 4d. S5.16c3: install, then activate through the admin route; nothing is suggested before, fever suggests temperature after
  {
    const e2e = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-act-')); tmpDirs.push(e2e);
    fs.cpSync(path.join(REPO_ROOT, 'forms'), path.join(e2e, 'forms'), { recursive: true });
    const marketDir = path.join(e2e, 'market'), sum = b => 'sha256:' + require('crypto').createHash('sha256').update(b).digest('hex');
    const put = (f, doc) => { const text = JSON.stringify(doc); fs.mkdirSync(path.dirname(path.join(marketDir, f)), { recursive: true }); fs.writeFileSync(path.join(marketDir, f), text); return { path: f, checksum: sum(text) }; };
    const elements = [['core.fever', 'http://snomed.info/sct', '386661006'], ['core.body-temperature', 'http://loinc.org', '8310-5']].map(([id, system, code]) => ({ id, type: 'encyclopedia-element', version: '0.1.0',
      ...put(`encyclopedia/${id}.json`, { format: 'vibe-encyclopedia-element/1', id, version: '0.1.0', name: id, anchor: { codes: [{ system, code, version: 'demo-1' }] } }) }));
    put('encyclopedia/index.json', { entries: elements });
    const rel = 'fever-signals-body-temperature';
    const file = put('set.json', { format: 'vibe-encyclopedia-relation-set/1', id: 'core.fever-relations', version: '0.1.0', status: 'draft', relations: [{ id: rel, relationType: 'signals',
      from: { kind: 'element', id: 'core.fever' }, to: { kind: 'element', id: 'core.body-temperature' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' }] });
    put('install-list.json', { format: 'vibe-market-install-list/1', entries: [{ id: 'core.fever-relations', kind: 'relation', version: '0.1.0', status: 'draft', fits: ['vcf'], ...file }] });
    const s = await open({ root: e2e, demo: true, allowAdmin: true, marketDir });
    try {
      const forms = async () => (await sg(s, 'fever-no-temperature')).json.suggestions.map(x => x.formId);
      assert.deepStrictEqual(await forms(), [], 'before install');
      assert.strictEqual((await call(s, 'POST', '/admin/market/install', { body: { kind: 'relation', id: 'core.fever-relations', version: '0.1.0' } })).status, 200);
      assert.deepStrictEqual((await call(s, 'GET', '/admin/relations')).json.relations.map(x => [x.id, x.on]), [[rel, false]]);
      assert.deepStrictEqual(await forms(), [], 'installed, not activated');
      assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body: { activated: [rel] } })).status, 200);
      assert.deepStrictEqual(await forms(), ['body-temperature'], 'activated');
      assert.strictEqual((await call(s, 'PUT', '/admin/relations', { body: { activated: [] } })).status, 200);
      assert.deepStrictEqual(await forms(), [], 'switched off again');
    } finally { await new Promise(r => s.close(r)); }
  }

  // 4c. admin market routes (S5.16b): browse and install; an altered file is refused and the record is unchanged
  {
    const mk = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-mk-')); tmpDirs.push(mk);
    const marketDir = path.join(mk, 'market'), installedDir = path.join(mk, 'installed');
    const els = [['a.el', '8310-5'], ['b.el', '4548-4']];
    const element = (id, code) => JSON.stringify({ format: 'vibe-encyclopedia-element/1', id, version: '0.1.0', name: id, anchor: { codes: [{ system: 'http://loinc.org', code, version: 'demo-1' }] } });
    const body = JSON.stringify({ format: 'vibe-encyclopedia-relation-set/1', id: 'a.set', version: '0.1.0', status: 'draft', relations: [{ id: 'a-signals-b', relationType: 'signals',
      from: { kind: 'element', id: 'a.el' }, to: { kind: 'element', id: 'b.el' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' }] }) + '\n', sum = b => 'sha256:' + require('crypto').createHash('sha256').update(b).digest('hex');
    fs.mkdirSync(marketDir);
    fs.writeFileSync(path.join(marketDir, 'a.json'), body);
    fs.writeFileSync(path.join(marketDir, 'install-list.json'), JSON.stringify({ format: 'vibe-market-install-list/1', entries: [
      { id: 'a.set', kind: 'relation', version: '0.1.0', status: 'draft', title: 'A set', checksum: sum(body), path: 'a.json', fits: ['vcf'], dataNeeds: [] }] }));
    fs.mkdirSync(path.join(marketDir, 'encyclopedia'));
    for (const [id, code] of els) fs.writeFileSync(path.join(marketDir, 'encyclopedia', `${id}.json`), element(id, code));
    fs.writeFileSync(path.join(marketDir, 'encyclopedia', 'index.json'), JSON.stringify({ entries: els.map(([id, code]) =>
      ({ id, type: 'encyclopedia-element', version: '0.1.0', path: `encyclopedia/${id}.json`, checksum: sum(element(id, code)) })) }));
    const pick = { kind: 'relation', id: 'a.set', version: '0.1.0' }, post = (s, b, extra) => call(s, 'POST', '/admin/market/install', { body: b, ...extra });
    let s = await start({ root: mk, port: 0, now, marketDir, installedDir });
    s.port = s.address().port;
    assert.strictEqual((await call(s, 'GET', '/admin/market')).status, 404, 'no admin flag, no route');
    assert.strictEqual((await post(s, pick)).status, 404);
    await new Promise(r => s.close(r));
    s = await start({ root: mk, port: 0, now, allowAdmin: true });
    s.port = s.address().port;
    assert.strictEqual(errorCode(await call(s, 'GET', '/admin/market')), 'no-market', 'no folder given');
    await new Promise(r => s.close(r));
    s = await start({ root: mk, port: 0, now, allowAdmin: true, marketDir, installedDir });
    s.port = s.address().port;
    const got = (await call(s, 'GET', '/admin/market')).json;
    assert.deepStrictEqual([got.offered.map(x => [x.id, x.draft]), got.installed], [[['a.set', true]], []]);
    assert.strictEqual((await post(s, pick, { headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.strictEqual((await post(s, pick, { type: 'text/plain' })).status, 415);
    assert.strictEqual((await post(s, { ...pick, id: 'nope' })).status, 404);
    assert.strictEqual((await post(s, { ...pick, kind: 'Bad Kind' })).status, 404);
    fs.writeFileSync(path.join(marketDir, 'a.json'), '{"n":2}\n');   // altered after listing
    const refused = await post(s, pick);
    assert.deepStrictEqual([refused.status, errorCode(refused)], [422, 'checksum-mismatch']);
    assert.ok(!fs.existsSync(installedDir), 'a refusal leaves nothing behind');
    fs.writeFileSync(path.join(marketDir, 'a.json'), body);
    const ok = await post(s, pick);
    assert.strictEqual(ok.status, 200);
    const listed = JSON.parse(fs.readFileSync(path.join(mk, 'slices', 'installed.json'), 'utf8'));
    assert.deepStrictEqual([listed.slices, listed.activated], [['a.set.slice'], []], 'S5.16c2: listed, not activated');
    assert.ok(fs.existsSync(path.join(mk, 'slices', 'a.set.slice.json')));
    const recordText = fs.readFileSync(path.join(installedDir, 'installed.json'), 'utf8');
    assert.strictEqual((await call(s, 'GET', '/admin/market')).json.installed.length, 1);
    fs.writeFileSync(path.join(marketDir, 'a.json'), '{"n":3}\n');
    assert.strictEqual((await post(s, pick)).status, 422);
    assert.strictEqual(fs.readFileSync(path.join(installedDir, 'installed.json'), 'utf8'), recordText, 'the record is unchanged after a refusal');
    fs.writeFileSync(path.join(installedDir, 'installed.json'), 'x');
    assert.strictEqual(errorCode(await call(s, 'GET', '/admin/market')), 'bad-record');
    await new Promise(r => s.close(r));
    assert.deepStrictEqual(parseArgs(['--market', '/tmp/m', '--installed', '/tmp/i']).marketDir, path.resolve('/tmp/m'));
    assert.throws(() => createServer({ marketDir: 5 }), TypeError);
    assert.throws(() => createServer({ installedDir: '' }), TypeError);
  }

  // 4d. install a pack over the admin route (S12.08b): its relation set is installed, not activated; every other part is named as skipped
  {
    const mk = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-pk-')); tmpDirs.push(mk);
    const marketDir = path.join(mk, 'market'), installedDir = path.join(mk, 'installed');
    const sum = b => 'sha256:' + require('crypto').createHash('sha256').update(b).digest('hex');
    const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(marketDir, f)), { recursive: true }); fs.writeFileSync(path.join(marketDir, f), t); };
    const element = (id, code) => JSON.stringify({ format: 'vibe-encyclopedia-element/1', id, version: '0.1.0', name: id, anchor: { codes: [{ system: 'http://loinc.org', code, version: 'demo-1' }] } });
    const set = JSON.stringify({ format: 'vibe-encyclopedia-relation-set/1', id: 'a.set', version: '0.1.0', status: 'draft', relations: [{ id: 'a-signals-b', relationType: 'signals',
      from: { kind: 'element', id: 'a.el' }, to: { kind: 'element', id: 'b.el' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' }] }) + '\n';
    const pack = JSON.stringify({ format: 'vibe-disease-pack/1', id: 'demo', version: '0.1.0', name: 'Demo', status: 'draft', parts: { relations: [{ id: 'a.set', version: '0.1.0', checksum: sum(set) }], cohortModules: [{ id: 'm', version: '0.1.0', checksum: sum('y') }] } }) + '\n';
    put('a.json', set); put('packs/demo/pack.json', pack);
    for (const [id, code] of [['a.el', '8310-5'], ['b.el', '4548-4']]) put(`encyclopedia/${id}.json`, element(id, code));
    put('encyclopedia/index.json', JSON.stringify({ entries: [['a.el', '8310-5'], ['b.el', '4548-4']].map(([id, code]) => ({ id, type: 'encyclopedia-element', version: '0.1.0', path: `encyclopedia/${id}.json`, checksum: sum(element(id, code)) })) }));
    put('install-list.json', JSON.stringify({ format: 'vibe-market-install-list/1', entries: [
      { id: 'a.set', kind: 'relation', version: '0.1.0', status: 'draft', checksum: sum(set), path: 'a.json', fits: ['vcf'], dataNeeds: [] },
      { id: 'demo', kind: 'pack', version: '0.1.0', status: 'draft', title: 'Demo', checksum: sum(pack), path: 'packs/demo/pack.json', fits: ['vcf'], dataNeeds: [] }] }));
    const s = await start({ root: mk, port: 0, now, allowAdmin: true, marketDir, installedDir });
    s.port = s.address().port;
    try {
      const pick = { kind: 'pack', id: 'demo', version: '0.1.0' };
      assert.deepStrictEqual((await call(s, 'GET', '/admin/market')).json.offered.map(x => [x.kind, x.id]), [['relation', 'a.set'], ['pack', 'demo']]);
      const offeredNow = (await call(s, 'GET', '/admin/market')).json.offered;   // S12.15a: a pack lists its contents; other kinds carry none
      assert.deepStrictEqual(offeredNow.find(x => x.kind === 'pack').contents.parts.map(x => [x.list, x.here]).slice(0, 1), [['relations', true]]);
      assert.strictEqual(offeredNow.find(x => x.kind === 'relation').contents, undefined);
      put('packs/demo/pack.json', pack + ' ');   // altered after listing
      const refused = await call(s, 'POST', '/admin/market/install', { body: pick });
      assert.deepStrictEqual([refused.status, errorCode(refused)], [422, 'checksum-mismatch']);
      assert.ok(!fs.existsSync(installedDir), 'a refusal leaves nothing behind');
      put('packs/demo/pack.json', pack);
      const ok = await call(s, 'POST', '/admin/market/install', { body: pick });
      assert.strictEqual(ok.status, 200);
      const it = ok.json.installed.find(x => x.kind === 'pack');
      assert.deepStrictEqual([ok.json.installed.map(x => x.kind).sort(), it.relations, it.skipped.map(x => x.list)], [['pack', 'relation'], ['a.set'], ['cohortModules']]);
      const listed = JSON.parse(fs.readFileSync(path.join(mk, 'slices', 'installed.json'), 'utf8'));
      assert.deepStrictEqual([listed.slices, listed.activated], [['a.set.slice'], []], 'installed, not activated');
      // S12.08c: activate and deactivate the pack in one step
      const pk = (b, extra) => call(s, 'PUT', '/admin/packs', { body: b, ...extra });
      let g = (await call(s, 'GET', '/admin/packs')).json.packs;
      assert.deepStrictEqual([g.length, g[0].id, g[0].status, g[0].on, g[0].relations], [1, 'demo', 'draft', false, 1]);
      assert.strictEqual((await pk({ pack: 'demo', on: true }, { headers: { Origin: 'http://evil.example' } })).status, 403);
      assert.strictEqual((await pk({ pack: 'demo', on: true }, { type: 'text/plain' })).status, 415);
      assert.strictEqual(errorCode(await pk({ pack: 'nope', on: true })), 'unknown-pack');
      assert.strictEqual(errorCode(await pk({ pack: 'demo', on: 'yes' })), 'bad-on');
      assert.strictEqual(errorCode(await pk({ on: true })), 'bad-body');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(mk, 'slices', 'installed.json'), 'utf8')).activated, [], 'refusals changed nothing');
      g = (await pk({ pack: 'demo', on: true })).json.packs;
      assert.deepStrictEqual([g[0].on, g[0].speaking, g[0].hidden], [true, 0, 1], 'draft pack, demo OFF: on but hidden');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(mk, 'slices', 'installed.json'), 'utf8')).activated, ['a-signals-b']);
      g = (await pk({ pack: 'demo', on: false })).json.packs;
      assert.deepStrictEqual([g[0].on, JSON.parse(fs.readFileSync(path.join(mk, 'slices', 'installed.json'), 'utf8')).activated], [false, []]);
    } finally { await new Promise(r => s.close(r)); }
  }

  // 5. options and command line
  for (const [label, o] of [['demo not boolean', { demo: 'true' }], ['demo 1', { demo: 1 }], ['authoring not boolean', { allowAuthoring: 'yes' }], ['authoring on a public host', { allowAuthoring: true, host: '0.0.0.0' }], ['authoring on a LAN host', { allowAuthoring: true, host: '192.168.1.5' }],
    ['root empty', { root: '' }], ['root number', { root: 5 }], ['now not a function', { now: '2026-12-07' }], ['options not an object', []], ['host empty', { host: '' }]]) assert.throws(() => createServer(o), TypeError, label);
  assert.doesNotThrow(() => createServer({ allowAuthoring: true, host: 'localhost' }).close()); assert.doesNotThrow(() => createServer({ host: '0.0.0.0' }).close());
  assert.deepStrictEqual(parseArgs([]), { port: 8080, host: '127.0.0.1', root: REPO_ROOT, demo: false, allowAuthoring: false, allowAdmin: false });
  assert.deepStrictEqual(parseArgs(['--port', '0', '--demo', '--allow-authoring', '--root', '/tmp/x']), { port: 0, host: '127.0.0.1', root: path.resolve('/tmp/x'), demo: true, allowAuthoring: true, allowAdmin: false });
  for (const a of [['--port'], ['--port', 'abc'], ['--port', '70000'], ['--port', '-1'], ['--bogus'], ['--host'], ['--allow-authoring', '--host', '0.0.0.0'], ['extra']]) assert.throws(() => parseArgs(a), Error, JSON.stringify(a));
  assert.strictEqual(parseArgs(['--host', '0.0.0.0']).host, '0.0.0.0', 'read-only serving on another interface is allowed');
  const started = await start({ root, port: 0 }); assert.ok(started.address().port > 0); await new Promise(r => started.close(r));

  // 6. the real repo was not changed by any of this
  assert.deepStrictEqual(snapshot(REPO_ROOT, ['.git', 'node_modules']), realBefore, 'the self-test leaves the real repo untouched');
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  console.log('server selftest OK');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) {
    selftest().catch(e => { console.error(e); process.exit(1); });
  } else {
    let opts;
    try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`error: ${e.message}\nusage: node src/server/app.js [--port N] [--host H] [--root DIR] [--demo] [--allow-authoring] [--allow-admin] [--market DIR] [--installed DIR]`); process.exit(2); }
    const names = [...String(process.env.VCF_ALLOWED_HOSTS || '').split(','), process.env.RENDER_EXTERNAL_HOSTNAME || ''].map(h => h.trim()).filter(Boolean);
    start({ ...opts, apiToken: process.env.VCF_API_TOKEN, allowedHosts: names, fhirServers: String(process.env.VCF_FHIR_SERVERS || '').split(','), log: e => console.error(e) }).then(s => {
      console.log(`VCF API on http://${opts.host}:${s.address().port}  (read-only toward the EMR; demo ${opts.demo ? 'ON' : 'off'}; authoring ${opts.allowAuthoring ? 'ON (drafts only)' : 'off'}; admin ${opts.allowAdmin ? 'ON' : 'off'})\n${NOTICE}`);
    }).catch(e => { console.error(`error: cannot start: ${e.message}`); process.exit(1); });
  }
}

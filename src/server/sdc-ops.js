#!/usr/bin/env node
'use strict';
// S20.04a (W19): SDC operations `Questionnaire/{id}/$populate` and `$extract` as FHIR Parameters in and out. PROTOTYPE. Synthetic data only. Not for clinical use.
// A thin adapter over the existing runtime (prefill.js, extract.js, context.js): same rules, same refusals, no new clinical logic. Pure: no clock, no network, nothing stored.
//   populate(questionnaire, parameters, { authored, asOf }) -> { response, issues }       (Parameters out, see below)
//     in : subject (valueReference "Patient/<id>", optional), bundle (resource: a FHIR Bundle with the patient's data), asOf (valueDate, optional); over HTTP also fhirServer + fhirAuthorization instead of bundle (S20.04b)
//     out: response (a QuestionnaireResponse, always in-progress; with no known value it is empty), issues (OperationOutcome: one information issue per item left empty, with the reason)
//   extract(questionnaire, parameters) -> { status: 'ok' | 'nothing-to-extract' | 'refused', parameters?, outcome? }
//     in : questionnaire-response (resource), subject (valueReference "Patient/<id>", optional); S20.04c: transaction (valueBoolean), fhirServer (valueUri), fhirAuthorization (valueString)
//     out: return (a Bundle of Observations, type collection; type transaction with PUT Observation/<id> entries when `transaction` is true or `fhirServer` is given), issues (OperationOutcome: one information issue per item skipped)
//          with `fhirServer` the result also has `write: { server, token }`: the HTTP layer writes the transaction there (fhir-fetch.js `writeTransaction`) and adds the server's answer as `written`. Nothing is written unless the caller gives `fhirServer`.
// The data comes in the request (`bundle`). Reading it from a FHIR server is S20.04b (fhir-fetch.js `bundleForPopulate`, run by the HTTP layer before this); writing the result to one is S20.04c (`writeTransaction`, run by the HTTP layer after this).
// Self-test:  node src/server/sdc-ops.js --selftest
const CX = require('../runtime/context');
const PF = require('../runtime/prefill');
const EX = require('../runtime/extract');

const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const SUBJECT_RE = /^Patient\/[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class OpError extends Error { constructor(code, message) { super(message); this.name = 'OpError'; this.code = code; } }

// Reads a Parameters resource into { name: parameter[] }. Unknown names are refused (a typo must not be silently ignored).
function readParameters(body, allowed) {
  if (!isObj(body) || body.resourceType !== 'Parameters') throw new OpError('bad-parameters', 'the body must be a FHIR Parameters resource');
  const list = body.parameter === undefined ? [] : body.parameter;
  if (!Array.isArray(list)) throw new OpError('bad-parameters', 'Parameters.parameter must be an array');
  const out = {};
  for (const p of list) {
    if (!isObj(p) || typeof p.name !== 'string') throw new OpError('bad-parameters', 'every parameter needs a name');
    if (!allowed.includes(p.name)) throw new OpError('bad-parameters', `unknown parameter "${p.name}" (allowed: ${allowed.join(', ')})`);
    if (out[p.name]) throw new OpError('bad-parameters', `parameter "${p.name}" is given twice`);
    out[p.name] = p;
  }
  return out;
}
function subjectOf(p) {
  if (!p) return undefined;
  const ref = isObj(p.valueReference) ? p.valueReference.reference : undefined;
  if (typeof ref !== 'string' || !SUBJECT_RE.test(ref)) throw new OpError('bad-parameters', 'subject must be a valueReference "Patient/<id>"');
  return ref;
}
const outcome = (issues) => ({ resourceType: 'OperationOutcome', issue: issues });
const info = (code, text, expr) => ({ severity: 'information', code, details: { text }, ...(expr ? { expression: [expr] } : {}) });

function populate(questionnaire, body, options) {
  const opts = options || {};
  if (typeof opts.authored !== 'string') throw new TypeError('authored is required');
  const p = readParameters(body, ['subject', 'bundle', 'asOf', 'fhirServer', 'fhirAuthorization']);
  const subject = subjectOf(p.subject);
  let asOf = opts.asOf;
  if (p.asOf) { if (typeof p.asOf.valueDate !== 'string' || !DATE_RE.test(p.asOf.valueDate)) throw new OpError('bad-parameters', 'asOf must be a valueDate (YYYY-MM-DD)'); asOf = p.asOf.valueDate; }
  if (typeof asOf !== 'string' || !DATE_RE.test(asOf)) throw new TypeError('asOf must be YYYY-MM-DD');
  if (!p.bundle && (p.fhirServer || p.fhirAuthorization)) throw new OpError('bad-parameters', '"fhirServer" is read by the HTTP layer (fhir-fetch.js bundleForPopulate); here a "bundle" is required');
  if (!p.bundle || !isObj(p.bundle.resource)) throw new OpError('bad-parameters', 'parameter "bundle" (a FHIR Bundle as resource) is required, or "fhirServer" with "subject" over HTTP');

  const copts = { asOf }; if (subject !== undefined) copts.patientId = subject.slice('Patient/'.length);
  const context = CX.resolveContext(p.bundle.resource, copts);
  const r = PF.prefill(questionnaire, context, { authored: opts.authored });
  const canonical = r.questionnaire;

  const issues = [];
  if (r.status !== 'ok') issues.push(info('not-found', `nothing was filled: ${r.reason || r.status}`));
  (r.leftEmpty || []).forEach(l => issues.push(info(l.reason === 'no-observation' ? 'not-found' : 'informational', `${l.linkId}: ${l.message}`, `QuestionnaireResponse.item.where(linkId='${l.linkId}')`)));
  let response = r.response;
  if (!response) {
    const pid = context && context.status === 'ok' && context.patient && typeof context.patient.id === 'string' ? `Patient/${context.patient.id}` : subject;
    response = { resourceType: 'QuestionnaireResponse', ...(canonical ? { questionnaire: canonical } : {}), status: 'in-progress', ...(pid ? { subject: { reference: pid } } : {}), authored: opts.authored };
  }
  const parameter = [{ name: 'response', resource: response }];
  if (issues.length) parameter.push({ name: 'issues', resource: outcome(issues) });
  return { response, filled: r.prefilled.length, parameters: { resourceType: 'Parameters', parameter } };
}

// S20.04c: the collection Bundle as a transaction. PUT with the deterministic id (vcf-<hash>-<n>), so writing the same response twice changes nothing.
function toTransaction(bundle) {
  return { resourceType: 'Bundle', type: 'transaction', entry: bundle.entry.map(e => ({ resource: e.resource, request: { method: 'PUT', url: `Observation/${e.resource.id}` } })) };
}

function extract(questionnaire, body) {
  const p = readParameters(body, ['questionnaire-response', 'subject', 'transaction', 'fhirServer', 'fhirAuthorization']);
  const subject = subjectOf(p.subject);
  if (p.transaction && typeof p.transaction.valueBoolean !== 'boolean') throw new OpError('bad-parameters', 'transaction must be a valueBoolean');
  if (p.fhirAuthorization && !p.fhirServer) throw new OpError('bad-parameters', 'parameter "fhirAuthorization" needs "fhirServer"');
  if (p.fhirServer && (typeof p.fhirServer.valueUri !== 'string' || !p.fhirServer.valueUri)) throw new OpError('bad-parameters', 'fhirServer must be a valueUri');
  if (p.fhirAuthorization && (typeof p.fhirAuthorization.valueString !== 'string' || !p.fhirAuthorization.valueString)) throw new OpError('bad-parameters', 'fhirAuthorization must be a valueString (the access token)');
  if (p.fhirServer && p.transaction && p.transaction.valueBoolean === false) throw new OpError('bad-parameters', 'writing to "fhirServer" needs a transaction Bundle: "transaction" cannot be false');
  const asTransaction = Boolean(p.fhirServer) || Boolean(p.transaction && p.transaction.valueBoolean);
  if (!p['questionnaire-response'] || !isObj(p['questionnaire-response'].resource)) throw new OpError('bad-parameters', 'parameter "questionnaire-response" (a QuestionnaireResponse as resource) is required');
  const r = EX.extract(questionnaire, p['questionnaire-response'].resource, subject !== undefined ? { subject } : {});
  if (r.status === 'refused') {
    const issues = [{ severity: 'error', code: 'invalid', details: { text: r.message || r.code || 'the response cannot be extracted' }, diagnostics: r.code }];
    (Array.isArray(r.errors) ? r.errors : []).forEach(e => issues.push({ severity: 'error', code: 'invalid', details: { text: e.message || e.code }, ...(e.path ? { expression: [String(e.path)] } : {}) }));
    return { status: 'refused', code: r.code, outcome: outcome(issues) };
  }
  const issues = (r.skipped || []).map(s => info('informational', `${s.linkId}: ${s.message}`, `QuestionnaireResponse.item.where(linkId='${s.linkId}')`));
  const parameter = [];
  const bundle = r.bundle && asTransaction ? toTransaction(r.bundle) : r.bundle;
  if (bundle) parameter.push({ name: 'return', resource: bundle });
  if (issues.length) parameter.push({ name: 'issues', resource: outcome(issues) });
  const write = bundle && p.fhirServer ? { server: p.fhirServer.valueUri, ...(p.fhirAuthorization ? { token: p.fhirAuthorization.valueString } : {}) } : undefined;   // nothing to extract: nothing to write
  return { status: r.status, observations: r.observations, parameters: { resourceType: 'Parameters', parameter }, ...(write ? { write } : {}) };
}

module.exports = { populate, extract, OpError };

function selftest() {
  const assert = require('assert'), fs = require('fs'), path = require('path');
  const read = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8'));
  const FS = require('../forms/store');
  const q = FS.readReleased('body-temperature', 1, { root: path.join(__dirname, '..', '..') }).questionnaire;
  const AUTH = '2026-12-14T10:00:00Z', P = (...parameter) => ({ resourceType: 'Parameters', parameter });
  const bundle = read('fixtures/prefill/dm2-with-hba1c.json');
  const names = o => o.parameters.parameter.map(x => x.name);

  // populate: nothing to fill for a temperature form from an HbA1c patient -> an empty in-progress response and an issue per item
  let r = populate(q, P({ name: 'bundle', resource: bundle }), { authored: AUTH, asOf: '2026-12-14' });
  assert.strictEqual(r.response.resourceType, 'QuestionnaireResponse'); assert.strictEqual(r.response.status, 'in-progress'); assert.strictEqual(r.filled, 0);
  assert.ok(names(r).includes('response') && names(r).includes('issues'));
  // populate: a fever patient with a recent temperature gets the value filled
  const fever = read('fixtures/bundles/fever-recent-temperature.json');
  r = populate(q, P({ name: 'bundle', resource: fever }), { authored: AUTH, asOf: '2026-12-14' });
  assert.ok(r.filled >= 1, 'the temperature is filled'); assert.ok(r.response.item.length >= 1); assert.strictEqual(r.response.status, 'in-progress');
  assert.deepStrictEqual(populate(q, P({ name: 'bundle', resource: fever }), { authored: AUTH, asOf: '2026-12-14' }), r, 'same input, same output');
  // populate: same as the runtime called directly
  const direct = PF.prefill(q, CX.resolveContext(fever, { asOf: '2026-12-14' }), { authored: AUTH });
  assert.deepStrictEqual(r.response, direct.response);
  // populate: another patient's data is never used
  r = populate(q, P({ name: 'subject', valueReference: { reference: 'Patient/nobody' } }, { name: 'bundle', resource: fever }), { authored: AUTH, asOf: '2026-12-14' });
  assert.strictEqual(r.filled, 0);
  // populate: refusals
  for (const [label, body] of [['not Parameters', { resourceType: 'Bundle' }], ['no bundle', P()], ['unknown name', P({ name: 'bundel', resource: fever })], ['duplicate', P({ name: 'bundle', resource: fever }, { name: 'bundle', resource: fever })],
    ['bad subject', P({ name: 'subject', valueReference: { reference: 'Group/1' } }, { name: 'bundle', resource: fever })], ['bad asOf', P({ name: 'asOf', valueDate: 'today' }, { name: 'bundle', resource: fever })], ['array', []]]) {
    assert.throws(() => populate(q, body, { authored: AUTH, asOf: '2026-12-14' }), e => e instanceof OpError && e.code === 'bad-parameters', label);
  }
  assert.throws(() => populate(q, P({ name: 'bundle', resource: fever }), {}), TypeError);

  // extract: a completed response gives a Bundle as `return`, the same as the runtime
  const done = populate(q, P({ name: 'bundle', resource: fever }), { authored: AUTH, asOf: '2026-12-14' }).response;
  const filled = JSON.parse(JSON.stringify(done)); filled.status = 'completed';
  const e = extract(q, P({ name: 'questionnaire-response', resource: filled }));
  assert.strictEqual(e.status, 'ok'); assert.strictEqual(e.parameters.parameter.find(x => x.name === 'return').resource.resourceType, 'Bundle');
  assert.deepStrictEqual(e.parameters.parameter.find(x => x.name === 'return').resource, EX.extract(q, filled).bundle);
  // extract: refusals keep the runtime's code; an in-progress response is never extracted
  let x = extract(q, P({ name: 'questionnaire-response', resource: done }));
  assert.strictEqual(x.status, 'refused'); assert.strictEqual(x.code, 'not-final'); assert.strictEqual(x.outcome.resourceType, 'OperationOutcome'); assert.strictEqual(x.outcome.issue[0].severity, 'error');
  assert.throws(() => extract(q, P()), e2 => e2 instanceof OpError);
  assert.throws(() => extract(q, P({ name: 'questionnaire-response', resource: filled }, { name: 'subject', valueReference: { reference: 'x' } })), e2 => e2 instanceof OpError);
  // S20.04c: transaction form: PUT with the same deterministic ids; the resources are the same; writing is only asked for with fhirServer
  const qrP = { name: 'questionnaire-response', resource: filled };
  const tx = extract(q, P(qrP, { name: 'transaction', valueBoolean: true }));
  const txb = tx.parameters.parameter.find(y => y.name === 'return').resource, plain = e.parameters.parameter.find(y => y.name === 'return').resource;
  assert.strictEqual(txb.type, 'transaction'); assert.strictEqual(tx.write, undefined, 'transaction alone writes nothing');
  assert.deepStrictEqual(txb.entry.map(y => y.resource), plain.entry.map(y => y.resource));
  assert.ok(txb.entry.every(y => y.request.method === 'PUT' && y.request.url === `Observation/${y.resource.id}`));
  assert.deepStrictEqual(extract(q, P(qrP, { name: 'transaction', valueBoolean: true })), tx, 'same input, same ids');
  assert.strictEqual(extract(q, P(qrP, { name: 'transaction', valueBoolean: false })).parameters.parameter.find(y => y.name === 'return').resource.type, 'collection');
  const wr = extract(q, P(qrP, { name: 'fhirServer', valueUri: 'http://h/fhir' }, { name: 'fhirAuthorization', valueString: 'tok' }));
  assert.deepStrictEqual(wr.write, { server: 'http://h/fhir', token: 'tok' }); assert.strictEqual(wr.parameters.parameter.find(y => y.name === 'return').resource.type, 'transaction');
  for (const [label, ps] of [['token alone', [{ name: 'fhirAuthorization', valueString: 'x' }]], ['transaction not boolean', [{ name: 'transaction', valueString: 'yes' }]], ['server not uri', [{ name: 'fhirServer', valueUri: 5 }]],
    ['server and transaction false', [{ name: 'fhirServer', valueUri: 'http://h/fhir' }, { name: 'transaction', valueBoolean: false }]], ['server twice', [{ name: 'fhirServer', valueUri: 'http://h/fhir' }, { name: 'fhirServer', valueUri: 'http://h/fhir' }]]]) {
    assert.throws(() => extract(q, P(qrP, ...ps)), e2 => e2 instanceof OpError && e2.code === 'bad-parameters', label);
  }
  console.log('sdc-ops selftest: all passed');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

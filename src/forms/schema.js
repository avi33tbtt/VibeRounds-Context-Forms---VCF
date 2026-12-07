'use strict';
// VCF contracts (T-010): vcf/concept/1, vcf/form/1, vcf/package/1. Pure, no dependencies, no clock, no randomness.
//   validateConcept(x) / validateForm(x) / validatePackage(x)  ->  { ok, errors: [{ code, path, message }] }
//   conceptId(c)            -> "system|code"          parseConceptId(id) -> { system, code } | null
//   canonicalJson(x)        -> stable JSON text (keys sorted, no whitespace)
//   computeChecksum(x)      -> "sha256:<hex>" of canonicalJson(x without its own `checksum` field)
//   seal(x)                 -> copy of x with `checksum` set
//   jsonSchemas()           -> the three JSON Schemas (written to docs/schemas/ by scripts/gen-schemas.js)
// vcf/relationship/1 and vcf/suggestion/1 are NOT here: they live in src/relationships/schema.js (T-012). A package only references relationships.
// Deep Questionnaire (SDC) checks come in T-011: here a form's questionnaire only has to be a Questionnaire resource.
// Self-test:  node src/forms/schema.js --selftest
const crypto = require('crypto');

const SYSTEMS = {
  snomed: 'http://snomed.info/sct',
  loinc: 'http://loinc.org',
  rxnorm: 'http://www.nlm.nih.gov/research/umls/rxnorm'
};
const FORMATS = { concept: 'vcf/concept/1', form: 'vcf/form/1', package: 'vcf/package/1' };
const CONCEPT_STATUSES = ['unverified', 'verified', 'retired'];
const FORM_STATUSES = ['draft', 'reviewed', 'released', 'retired'];
const PACKAGE_STATUSES = ['draft', 'released', 'retired'];
const ORIGINS = ['human', 'llm', 'import'];
const RE = {
  slug: /^[a-z0-9][a-z0-9-]{0,63}$/,
  code: /^[^\s|]{1,64}$/,
  checksum: /^sha256:[0-9a-f]{64}$/
};
const SYSTEM_URIS = Object.values(SYSTEMS);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string';

// ---- concept ids ----------------------------------------------------------------------------------------------------
const conceptId = c => `${c.system}|${c.code}`;
function parseConceptId(id) {
  if (!isStr(id)) return null;
  const i = id.indexOf('|');
  if (i < 1) return null;
  const system = id.slice(0, i), code = id.slice(i + 1);
  return SYSTEM_URIS.includes(system) && RE.code.test(code) ? { system, code } : null;
}

// ---- checksum -------------------------------------------------------------------------------------------------------
function canonicalJson(x) {
  if (x === null || typeof x === 'string' || typeof x === 'boolean') return JSON.stringify(x);
  if (typeof x === 'number') { if (!Number.isFinite(x)) throw new Error('canonicalJson: number is not finite'); return JSON.stringify(x); }
  if (Array.isArray(x)) return '[' + x.map(canonicalJson).join(',') + ']';
  if (isObj(x)) return '{' + Object.keys(x).sort().filter(k => x[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson(x[k])).join(',') + '}';
  throw new Error('canonicalJson: unsupported value of type ' + typeof x);
}
function computeChecksum(x) {
  const body = { ...x }; delete body.checksum;
  return 'sha256:' + crypto.createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}
const seal = x => ({ ...x, checksum: computeChecksum(x) });

// ---- tiny validation kit --------------------------------------------------------------------------------------------
function collector() {
  const errors = [];
  return { errors, add(code, path, message) { errors.push({ code, path, message }); return false; } };
}
const done = c => ({ ok: c.errors.length === 0, errors: c.errors });

// Object with exactly these fields: all of `req`, any of `opt`; anything else is refused.
function shape(c, x, path, req, opt = []) {
  if (!isObj(x)) return c.add('not-object', path, 'must be an object');
  let ok = true;
  for (const k of req) if (!(k in x)) ok = c.add('missing-field', `${path}.${k}`, `"${k}" is required`);
  for (const k of Object.keys(x)) if (!req.includes(k) && !opt.includes(k)) ok = c.add('unknown-field', `${path}.${k}`, `"${k}" is not part of this contract`);
  return ok;
}
function str(c, v, path, { min = 1, max = 300, re, reCode = 'bad-value', what } = {}) {
  const label = what || 'value';
  if (!isStr(v)) return c.add('not-string', path, `${label} must be a string`);
  if (v.length < min || v.length > max) return c.add('bad-length', path, `${label} must be ${min} to ${max} characters`);
  if (re && !re.test(v)) return c.add(reCode, path, `${label} has the wrong form`);
  return true;
}
function oneOf(c, v, list, path, code) {
  if (!list.includes(v)) return c.add(code || 'unknown-value', path, `must be one of: ${list.join(', ')}`);
  return true;
}
function version(c, v, path) {
  if (!Number.isInteger(v) || v < 1 || v > 1000000) return c.add('bad-version', path, 'version must be a whole number from 1');
  return true;
}
function format(c, x, want) {
  if ('format' in x && x.format !== want) c.add('wrong-format', '$.format', `format must be "${want}"`);
}
function checksumField(c, x) {
  if (!('checksum' in x)) return;
  if (!isStr(x.checksum) || !RE.checksum.test(x.checksum)) return c.add('bad-checksum-format', '$.checksum', 'checksum must be "sha256:" followed by 64 lowercase hex characters');
  let expect;
  try { expect = computeChecksum(x); } catch (e) { return c.add('not-checksummable', '$.checksum', e.message); }
  if (expect !== x.checksum) c.add('checksum-mismatch', '$.checksum', 'checksum does not match the content (was the file edited?)');
}

// ---- vcf/concept/1 --------------------------------------------------------------------------------------------------
function validateConcept(x) {
  const c = collector();
  if (!shape(c, x, '$', ['format', 'system', 'code', 'display', 'version', 'status'], ['id'])) return done(c);
  format(c, x, FORMATS.concept);
  oneOf(c, x.system, SYSTEM_URIS, '$.system', 'unknown-system');
  str(c, x.code, '$.code', { max: 64, re: RE.code, reCode: 'bad-code', what: 'code' });
  str(c, x.display, '$.display', { what: 'display' });
  str(c, x.version, '$.version', { max: 64, what: 'terminology version' });
  oneOf(c, x.status, CONCEPT_STATUSES, '$.status', 'unknown-status');
  if ('id' in x && x.id !== conceptId(x)) c.add('id-mismatch', '$.id', 'id must be "system|code"');
  return done(c);
}

// ---- vcf/form/1 -----------------------------------------------------------------------------------------------------
function validateForm(x) {
  const c = collector();
  if (!shape(c, x, '$', ['format', 'id', 'version', 'status', 'title', 'contextConcepts', 'questionnaire', 'origin', 'provenance', 'createdBy', 'checksum'], ['reviewedBy'])) return done(c);
  format(c, x, FORMATS.form);
  str(c, x.id, '$.id', { max: 64, re: RE.slug, reCode: 'bad-id', what: 'id' });
  version(c, x.version, '$.version');
  oneOf(c, x.status, FORM_STATUSES, '$.status', 'unknown-status');
  str(c, x.title, '$.title', { max: 200, what: 'title' });

  if (!Array.isArray(x.contextConcepts)) c.add('not-array', '$.contextConcepts', 'contextConcepts must be a list');
  else {
    if (x.contextConcepts.length === 0) c.add('context-required', '$.contextConcepts', 'a form is bound to at least one concept');
    const seen = new Set();
    x.contextConcepts.forEach((id, i) => {
      if (!parseConceptId(id)) return c.add('bad-concept-id', `$.contextConcepts[${i}]`, 'must be "<system URI>|<code>" with a known system');
      if (seen.has(id)) c.add('duplicate-concept', `$.contextConcepts[${i}]`, `"${id}" is listed twice`);
      seen.add(id);
    });
  }

  if (!isObj(x.questionnaire)) c.add('questionnaire-required', '$.questionnaire', 'questionnaire must be a FHIR Questionnaire resource (object)');
  else if (x.questionnaire.resourceType !== 'Questionnaire') c.add('not-a-questionnaire', '$.questionnaire.resourceType', 'resourceType must be "Questionnaire"');

  oneOf(c, x.origin, ORIGINS, '$.origin', 'unknown-origin');
  if (shape(c, x.provenance, '$.provenance', ['source'], ['sourceVersion'])) {
    str(c, x.provenance.source, '$.provenance.source', { what: 'source' });
    if ('sourceVersion' in x.provenance) str(c, x.provenance.sourceVersion, '$.provenance.sourceVersion', { max: 64, what: 'sourceVersion' });
  }
  str(c, x.createdBy, '$.createdBy', { max: 120, what: 'createdBy' });
  if ('reviewedBy' in x) str(c, x.reviewedBy, '$.reviewedBy', { max: 120, what: 'reviewedBy' });

  // Review rules: a human name is needed to be reviewed or released, whatever the origin (an llm-origin form is no exception).
  if (['reviewed', 'released'].includes(x.status) && !('reviewedBy' in x)) c.add('reviewer-required', '$.reviewedBy', `a ${x.status} form needs reviewedBy`);
  if (x.status === 'draft' && 'reviewedBy' in x) c.add('reviewer-not-allowed', '$.reviewedBy', 'a draft form cannot carry reviewedBy');

  checksumField(c, x);
  return done(c);
}

// ---- vcf/package/1 --------------------------------------------------------------------------------------------------
function refList(c, list, path, { required }) {
  if (!Array.isArray(list)) return c.add('not-array', path, 'must be a list');
  if (required && list.length === 0) c.add('empty-list', path, 'must not be empty');
  const seen = new Set();
  list.forEach((r, i) => {
    const p = `${path}[${i}]`;
    if (!shape(c, r, p, ['id', 'version', 'checksum'])) return;
    str(c, r.id, `${p}.id`, { max: 64, re: RE.slug, reCode: 'bad-id', what: 'id' });
    version(c, r.version, `${p}.version`);
    if (!isStr(r.checksum) || !RE.checksum.test(r.checksum)) c.add('bad-checksum-format', `${p}.checksum`, 'must be "sha256:" followed by 64 lowercase hex characters');
    if (seen.has(r.id)) c.add('duplicate-ref', `${p}.id`, `"${r.id}" is listed twice (one version of each id per package)`);
    seen.add(r.id);
  });
}
function validatePackage(x) {
  const c = collector();
  if (!shape(c, x, '$', ['format', 'id', 'version', 'status', 'forms', 'relationships', 'checksum'])) return done(c);
  format(c, x, FORMATS.package);
  str(c, x.id, '$.id', { max: 64, re: RE.slug, reCode: 'bad-id', what: 'id' });
  version(c, x.version, '$.version');
  oneOf(c, x.status, PACKAGE_STATUSES, '$.status', 'unknown-status');
  refList(c, x.forms, '$.forms', { required: true });
  refList(c, x.relationships, '$.relationships', { required: false });
  checksumField(c, x);
  return done(c);
}

// ---- JSON Schemas (generated from the constants above; cross-field rules and checksums cannot be expressed in them) ----
const esc = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';
function jsonSchemas() {
  const conceptIdPattern = '^(' + SYSTEM_URIS.map(esc).join('|') + ')\\|[^\\s|]{1,64}$';
  const checksum = { type: 'string', pattern: RE.checksum.source };
  const slug = { type: 'string', pattern: RE.slug.source };
  const ver = { type: 'integer', minimum: 1, maximum: 1000000 };
  const ref = { type: 'object', additionalProperties: false, required: ['id', 'version', 'checksum'], properties: { id: slug, version: ver, checksum } };
  const note = 'Generated by scripts/gen-schemas.js from src/forms/schema.js. Rules a JSON Schema cannot express (id = system|code, checksum match, reviewer rules, duplicate checks) are enforced by the validators in src/forms/schema.js.';
  return {
    concept: {
      $schema: SCHEMA_URI, $id: FORMATS.concept, title: 'VCF concept', description: note, type: 'object', additionalProperties: false,
      required: ['format', 'system', 'code', 'display', 'version', 'status'],
      properties: {
        format: { const: FORMATS.concept }, id: { type: 'string', pattern: conceptIdPattern },
        system: { enum: SYSTEM_URIS }, code: { type: 'string', pattern: RE.code.source },
        display: { type: 'string', minLength: 1, maxLength: 300 }, version: { type: 'string', minLength: 1, maxLength: 64 },
        status: { enum: CONCEPT_STATUSES }
      }
    },
    form: {
      $schema: SCHEMA_URI, $id: FORMATS.form, title: 'VCF form', description: note, type: 'object', additionalProperties: false,
      required: ['format', 'id', 'version', 'status', 'title', 'contextConcepts', 'questionnaire', 'origin', 'provenance', 'createdBy', 'checksum'],
      properties: {
        format: { const: FORMATS.form }, id: slug, version: ver, status: { enum: FORM_STATUSES },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        contextConcepts: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', pattern: conceptIdPattern } },
        questionnaire: { type: 'object', required: ['resourceType'], properties: { resourceType: { const: 'Questionnaire' } } },
        origin: { enum: ORIGINS },
        provenance: { type: 'object', additionalProperties: false, required: ['source'], properties: { source: { type: 'string', minLength: 1, maxLength: 300 }, sourceVersion: { type: 'string', minLength: 1, maxLength: 64 } } },
        createdBy: { type: 'string', minLength: 1, maxLength: 120 }, reviewedBy: { type: 'string', minLength: 1, maxLength: 120 },
        checksum
      }
    },
    package: {
      $schema: SCHEMA_URI, $id: FORMATS.package, title: 'VCF package', description: note, type: 'object', additionalProperties: false,
      required: ['format', 'id', 'version', 'status', 'forms', 'relationships', 'checksum'],
      properties: {
        format: { const: FORMATS.package }, id: slug, version: ver, status: { enum: PACKAGE_STATUSES },
        forms: { type: 'array', minItems: 1, items: ref }, relationships: { type: 'array', items: ref }, checksum
      }
    }
  };
}

module.exports = {
  SYSTEMS, FORMATS, CONCEPT_STATUSES, FORM_STATUSES, PACKAGE_STATUSES, ORIGINS, RE,
  conceptId, parseConceptId, canonicalJson, computeChecksum, seal,
  validateConcept, validateForm, validatePackage, jsonSchemas,
  kit: { collector, done, shape, str, oneOf, version, format, checksumField, isObj, isStr }   // shared with src/relationships/schema.js (T-012)
};

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  const read = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const clone = x => JSON.parse(JSON.stringify(x));

  // 1. good examples are accepted
  const concept = read('docs/examples/concept.json'), form = read('docs/examples/form.json'), pack = read('docs/examples/package.json');
  for (const [name, fn, ex] of [['concept', validateConcept, concept], ['form', validateForm, form], ['package', validatePackage, pack]]) {
    const r = fn(ex);
    assert.deepStrictEqual(r.errors, [], `example ${name} must be valid`);
  }
  assert.strictEqual(conceptId(concept), 'http://loinc.org|8310-5');

  // 2. bad cases: each must be refused with the named code
  const bad = [
    ['concept: missing code', validateConcept, concept, x => { delete x.code; }, 'missing-field'],
    ['concept: unknown system', validateConcept, concept, x => { x.system = 'http://example.org/made-up'; }, 'unknown-system'],
    ['concept: ICD-10 is not a supported system (F-023)', validateConcept, concept, x => { x.system = 'http://hl7.org/fhir/sid/icd-10'; x.code = 'E11'; }, 'unknown-system'],
    ['concept: unknown status', validateConcept, concept, x => { x.status = 'approved'; }, 'unknown-status'],
    ['concept: code with a pipe', validateConcept, concept, x => { x.code = '83|10'; }, 'bad-code'],
    ['concept: id does not match system|code', validateConcept, concept, x => { x.id = 'http://loinc.org|0000-0'; }, 'id-mismatch'],
    ['concept: wrong format string', validateConcept, concept, x => { x.format = 'vcf/concept/2'; }, 'wrong-format'],
    ['concept: unknown extra field', validateConcept, concept, x => { x.note = 'hello'; }, 'unknown-field'],
    ['concept: empty display', validateConcept, concept, x => { x.display = ''; }, 'bad-length'],
    ['form: missing questionnaire', validateForm, form, x => { delete x.questionnaire; }, 'missing-field'],
    ['form: questionnaire is not a Questionnaire', validateForm, form, x => { x.questionnaire.resourceType = 'Bundle'; }, 'not-a-questionnaire'],
    ['form: bad id', validateForm, form, x => { x.id = 'Body Temp!'; }, 'bad-id'],
    ['form: version zero', validateForm, form, x => { x.version = 0; }, 'bad-version'],
    ['form: version is a string', validateForm, form, x => { x.version = '1'; }, 'bad-version'],
    ['form: unknown status', validateForm, form, x => { x.status = 'approved'; }, 'unknown-status'],
    ['form: empty context concepts', validateForm, form, x => { x.contextConcepts = []; }, 'context-required'],
    ['form: duplicate context concept', validateForm, form, x => { x.contextConcepts.push(x.contextConcepts[0]); }, 'duplicate-concept'],
    ['form: context concept with unknown system', validateForm, form, x => { x.contextConcepts[0] = 'http://example.org|1'; }, 'bad-concept-id'],
    ['form: unknown origin', validateForm, form, x => { x.origin = 'ai'; }, 'unknown-origin'],
    ['form: bad checksum format', validateForm, form, x => { x.checksum = 'abc'; }, 'bad-checksum-format'],
    ['form: edited after sealing', validateForm, form, x => { x.title = 'Edited title'; }, 'checksum-mismatch'],
    ['form: reviewed without reviewer', validateForm, form, x => { x.status = 'reviewed'; x.checksum = computeChecksum(x); }, 'reviewer-required'],
    ['form: released without reviewer', validateForm, form, x => { x.status = 'released'; x.checksum = computeChecksum(x); }, 'reviewer-required'],
    ['form: llm origin reviewed without reviewer', validateForm, form, x => { x.origin = 'llm'; x.status = 'reviewed'; x.checksum = computeChecksum(x); }, 'reviewer-required'],
    ['form: draft carrying a reviewer', validateForm, form, x => { x.reviewedBy = 'Dr Example'; x.checksum = computeChecksum(x); }, 'reviewer-not-allowed'],
    ['form: provenance without source', validateForm, form, x => { x.provenance = {}; }, 'missing-field'],
    ['package: no forms', validatePackage, pack, x => { x.forms = []; }, 'empty-list'],
    ['package: duplicate form id', validatePackage, pack, x => { x.forms.push({ ...x.forms[0], version: 2 }); }, 'duplicate-ref'],
    ['package: bad ref checksum', validatePackage, pack, x => { x.forms[0].checksum = 'sha256:xyz'; }, 'bad-checksum-format'],
    ['package: unknown status', validatePackage, pack, x => { x.status = 'published'; }, 'unknown-status'],
    ['package: edited after sealing', validatePackage, pack, x => { x.version = 2; }, 'checksum-mismatch'],
    ['package: missing relationships list', validatePackage, pack, x => { delete x.relationships; }, 'missing-field'],
    ['any: not an object', validateForm, form, () => null, 'not-object']
  ];
  const seenNames = new Set();
  for (const [name, fn, good, mutate, code] of bad) {
    assert.ok(!seenNames.has(name), 'duplicate case name: ' + name); seenNames.add(name);
    let x = clone(good); const out = mutate(x); if (out !== undefined) x = out;   // a mutation that returns a value replaces the whole input
    const r = fn(x);
    assert.strictEqual(r.ok, false, `${name}: must be refused`);
    assert.ok(r.errors.some(e => e.code === code), `${name}: expected code "${code}", got ${r.errors.map(e => e.code).join(', ')}`);
  }
  assert.ok(bad.length >= 10);

  // 3. a reviewed form with a reviewer is accepted once sealed again
  const rev = clone(form); rev.status = 'reviewed'; rev.reviewedBy = 'Dr Example (synthetic)';
  assert.deepStrictEqual(validateForm(seal(rev)).errors, []);
  const llm = seal({ ...rev, origin: 'llm' });
  assert.deepStrictEqual(validateForm(llm).errors, [], 'llm origin with a named reviewer is allowed');

  // 4. checksums are stable and key-order independent
  const a = { b: 1, a: [1, { y: 2, x: 3 }] }, b = { a: [1, { x: 3, y: 2 }], b: 1 };
  assert.strictEqual(canonicalJson(a), canonicalJson(b));
  assert.strictEqual(computeChecksum(a), computeChecksum(b));
  assert.strictEqual(computeChecksum({ ...a, checksum: 'sha256:' + '0'.repeat(64) }), computeChecksum(a), 'own checksum field is ignored');
  assert.strictEqual(seal(seal(form)).checksum, seal(form).checksum, 'sealing twice gives the same result');
  assert.throws(() => canonicalJson({ n: NaN }), /not finite/);
  assert.strictEqual(parseConceptId('http://loinc.org|8310-5').code, '8310-5');
  assert.strictEqual(parseConceptId('loinc|8310-5'), null);

  // 5. the committed JSON Schemas are exactly what jsonSchemas() generates (no drift)
  const gen = jsonSchemas();
  for (const k of Object.keys(gen)) {
    const file = fs.readFileSync(path.join(root, 'docs', 'schemas', `${k}.schema.json`), 'utf8');
    assert.strictEqual(file, JSON.stringify(gen[k], null, 2) + '\n', `docs/schemas/${k}.schema.json is out of date: run node scripts/gen-schemas.js`);
  }
  // every example also satisfies the simple parts of its schema
  assert.deepStrictEqual(new Set(gen.form.required), new Set(Object.keys(form).filter(k => k !== 'reviewedBy')));

  console.log(`src/forms/schema.js selftest: ok (${bad.length} bad cases refused)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

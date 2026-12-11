'use strict';
// VCF contracts (T-012): vcf/relationship/1 and vcf/suggestion/1. Pure, no dependencies except ../forms/schema.js. No clock, no randomness.
//   validateRelationship(x, { validateWhen? })  ->  { ok, errors: [{ code, path, message }] }
//   validateSuggestion(x)                       ->  { ok, errors }
//   jsonSchemas()                               ->  { relationship, suggestion }  (written to docs/schemas/ by scripts/gen-schemas.js)
// Review rules (PLAN section 3 and T-012): see docs/CONTRACTS.md. Adapted from VCC-FHIR's edge class rules (src/connectome/schema.js).
// `trigger.when` is checked by the closed grammar in ./when.js (T-013). `validateWhen` can be injected for tests.
// Self-test:  node src/relationships/schema.js --selftest
const S = require('../forms/schema');
const W = require('./when');
const { collector, done, shape, str, oneOf, version, format, checksumField, isObj, isStr } = S.kit;

const FORMATS = { relationship: 'vcf/relationship/1', suggestion: 'vcf/suggestion/1' };
const RELATIONSHIP_STATUSES = ['draft', 'proposed', 'reviewed', 'retired'];
const TYPES = ['suggests-form', 'next-form'];
const EVIDENCE_TYPES = ['guideline', 'publication', 'terminology', 'expert-opinion', 'other'];
const CONTEXT_KEYS = ['condition', 'population', 'setting', 'note'];
const REVIEW_STATES = ['reviewed', 'proposed', 'draft'];        // retired relationships never produce a suggestion (F-004)
const DEMO_LABEL = 'DEMO (relationship not reviewed): ';        // every non-reviewed suggestion text starts with this
const SLUG = S.RE.slug;

// ---- shared pieces --------------------------------------------------------------------------------------------------
function evidenceList(c, list, path) {
  if (!Array.isArray(list)) return c.add('not-array', path, 'evidence must be a list');
  list.forEach((ev, i) => {
    const p = `${path}[${i}]`;
    if (!shape(c, ev, p, ['type', 'ref'], ['note'])) return;
    oneOf(c, ev.type, EVIDENCE_TYPES, `${p}.type`, 'unknown-evidence-type');
    str(c, ev.ref, `${p}.ref`, { max: 500, what: 'ref' });
    if ('note' in ev) str(c, ev.note, `${p}.note`, { max: 500, what: 'note' });
  });
}
function conceptIdList(c, list, path, { required, what }) {
  if (!Array.isArray(list)) return c.add('not-array', path, `${what} must be a list`);
  if (required && list.length === 0) c.add('empty-list', path, `${what} must not be empty`);
  const seen = new Set();
  list.forEach((id, i) => {
    if (!S.parseConceptId(id)) return c.add('bad-concept-id', `${path}[${i}]`, 'must be "<system URI>|<code>" with a known system');
    if (seen.has(id)) c.add('duplicate-concept', `${path}[${i}]`, `"${id}" is listed twice`);
    seen.add(id);
  });
}
const provenance = (c, p, path) => {
  if (!shape(c, p, path, ['source'], ['sourceVersion'])) return;
  str(c, p.source, `${path}.source`, { what: 'source' });
  if ('sourceVersion' in p) str(c, p.sourceVersion, `${path}.sourceVersion`, { max: 64, what: 'sourceVersion' });
};

// ---- vcf/relationship/1 ---------------------------------------------------------------------------------------------
function validateRelationship(x, { validateWhen = w => W.validateWhen(w).errors } = {}) {
  const c = collector();
  if (!shape(c, x, '$', ['format', 'id', 'version', 'status', 'origin', 'type', 'trigger', 'form', 'context', 'rationale', 'evidence', 'provenance', 'createdBy', 'checksum'], ['reviewedBy'])) return done(c);
  format(c, x, FORMATS.relationship);
  str(c, x.id, '$.id', { max: 64, re: SLUG, reCode: 'bad-id', what: 'id' });
  version(c, x.version, '$.version');
  oneOf(c, x.status, RELATIONSHIP_STATUSES, '$.status', 'unknown-status');
  oneOf(c, x.origin, S.ORIGINS, '$.origin', 'unknown-origin');
  oneOf(c, x.type, TYPES, '$.type', 'unknown-type');

  // trigger: a non-empty set of codes in any system (F-005), plus an optional `when`
  if (shape(c, x.trigger, '$.trigger', ['anyOf'], ['when'])) {
    conceptIdList(c, x.trigger.anyOf, '$.trigger.anyOf', { required: true, what: 'trigger.anyOf' });
    if ('when' in x.trigger) for (const e of validateWhen(x.trigger.when)) c.add(e.code, `$.trigger.when${(e.path || '').replace(/^\$/, '')}`, e.message);
  }

  // form: the target form, optionally pinned to a version
  if (shape(c, x.form, '$.form', ['id'], ['version'])) {
    str(c, x.form.id, '$.form.id', { max: 64, re: SLUG, reCode: 'bad-id', what: 'form id' });
    if ('version' in x.form) version(c, x.form.version, '$.form.version');
  }

  // context: clinical context in which the relationship holds (same keys as VCC-FHIR)
  if (shape(c, x.context, '$.context', [], CONTEXT_KEYS))
    for (const k of Object.keys(x.context)) if (CONTEXT_KEYS.includes(k)) str(c, x.context[k], `$.context.${k}`, { max: 500, what: k });

  str(c, x.rationale, '$.rationale', { max: 1000, what: 'rationale' });
  evidenceList(c, x.evidence, '$.evidence');
  provenance(c, x.provenance, '$.provenance');
  str(c, x.createdBy, '$.createdBy', { max: 120, what: 'createdBy' });
  if ('reviewedBy' in x) str(c, x.reviewedBy, '$.reviewedBy', { max: 120, what: 'reviewedBy' });

  // Review rules. Only `reviewed` relationships may produce suggestions (F-004), so what `reviewed` means is strict.
  const hasReviewer = 'reviewedBy' in x && isStr(x.reviewedBy) && x.reviewedBy.trim().length > 0;
  if (['draft', 'proposed'].includes(x.status) && 'reviewedBy' in x) c.add('reviewer-not-allowed', '$.reviewedBy', `a ${x.status} relationship cannot carry reviewedBy`);
  if (x.status === 'reviewed') {
    if (!('reviewedBy' in x)) c.add('reviewer-required', '$.reviewedBy', 'a reviewed relationship needs reviewedBy');
    else if (!hasReviewer) c.add('reviewer-required', '$.reviewedBy', 'reviewedBy must name a person');
    if (Array.isArray(x.evidence) && x.evidence.length === 0) c.add('evidence-required', '$.evidence', 'a reviewed relationship needs at least one evidence entry');
    if (isObj(x.context) && !CONTEXT_KEYS.some(k => isStr(x.context[k]) && x.context[k].trim().length > 0)) c.add('context-required', '$.context', 'a reviewed relationship needs a non-empty context');
    // An llm-origin relationship needs a human reviewer, not the author itself (the llm).
    if (x.origin === 'llm' && hasReviewer && isStr(x.createdBy) && x.reviewedBy.trim() === x.createdBy.trim()) c.add('llm-self-review', '$.reviewedBy', 'an llm-origin relationship must be reviewed by a human other than its creator');
  }

  checksumField(c, x);
  return done(c);
}

// ---- vcf/suggestion/1 -----------------------------------------------------------------------------------------------
// The result object of the runtime (T-062). "Insufficient context" is NOT a suggestion: it is a separate runtime result with no form.
function validateSuggestion(x) {
  const c = collector();
  if (!shape(c, x, '$', ['format', 'formId', 'formVersion', 'relationshipId', 'relationshipVersion', 'matched', 'missing', 'evidence', 'reviewState', 'demo', 'text'])) return done(c);
  format(c, x, FORMATS.suggestion);
  str(c, x.formId, '$.formId', { max: 64, re: SLUG, reCode: 'bad-id', what: 'formId' });
  version(c, x.formVersion, '$.formVersion');
  str(c, x.relationshipId, '$.relationshipId', { max: 64, re: SLUG, reCode: 'bad-id', what: 'relationshipId' });
  version(c, x.relationshipVersion, '$.relationshipVersion');
  conceptIdList(c, x.matched, '$.matched', { required: true, what: 'matched' });
  conceptIdList(c, x.missing, '$.missing', { required: false, what: 'missing' });
  if (Array.isArray(x.matched) && Array.isArray(x.missing)) x.missing.forEach((id, i) => { if (x.matched.includes(id)) c.add('matched-and-missing', `$.missing[${i}]`, `"${id}" cannot be both matched and missing`); });
  evidenceList(c, x.evidence, '$.evidence');
  oneOf(c, x.reviewState, REVIEW_STATES, '$.reviewState', 'unknown-review-state');
  if (typeof x.demo !== 'boolean') c.add('not-boolean', '$.demo', 'demo must be true or false');
  str(c, x.text, '$.text', { max: 1000, what: 'text' });

  // Draft and proposed relationships fire only in a labelled demo mode (F-004).
  if (REVIEW_STATES.includes(x.reviewState) && typeof x.demo === 'boolean') {
    if (x.reviewState === 'reviewed' && x.demo) c.add('demo-not-allowed', '$.demo', 'a suggestion from a reviewed relationship is not a demo');
    if (x.reviewState !== 'reviewed' && !x.demo) c.add('demo-required', '$.demo', `a suggestion from a ${x.reviewState} relationship must have demo: true`);
    if (x.demo && isStr(x.text) && !x.text.startsWith(DEMO_LABEL)) c.add('demo-label-required', '$.text', `a demo suggestion text must start with "${DEMO_LABEL}"`);
  }
  return done(c);
}

// ---- pathway recommendation (S5.13c3) ---------------------------------------------------------------------------------
// One entry of the `pathways` list of a /suggest answer. Not a form and not a vcf/suggestion/1: it names a Marketplace pathway only (the pathway itself is not served by VCF).
const PATHWAY_VERSION = /^\d+\.\d+\.\d+$/;
function validatePathwayRecommendation(x) {
  const c = collector();
  if (!shape(c, x, '$', ['pathwayId', 'pathwayVersion', 'pathwayName', 'relationshipId', 'matched', 'missing', 'reviewState', 'demo', 'text'], ['reason', 'steps'])) return done(c);
  str(c, x.pathwayId, '$.pathwayId', { max: 64, what: 'pathwayId' });
  str(c, x.pathwayVersion, '$.pathwayVersion', { max: 32, re: PATHWAY_VERSION, reCode: 'bad-version', what: 'pathwayVersion' });
  str(c, x.pathwayName, '$.pathwayName', { max: 200, what: 'pathwayName' });
  str(c, x.relationshipId, '$.relationshipId', { max: 64, re: SLUG, reCode: 'bad-id', what: 'relationshipId' });
  conceptIdList(c, x.matched, '$.matched', { required: true, what: 'matched' });
  conceptIdList(c, x.missing, '$.missing', { required: false, what: 'missing' });
  if (Array.isArray(x.matched) && Array.isArray(x.missing)) x.missing.forEach((id, i) => { if (x.matched.includes(id)) c.add('matched-and-missing', `$.missing[${i}]`, `"${id}" cannot be both matched and missing`); });
  oneOf(c, x.reviewState, REVIEW_STATES, '$.reviewState', 'unknown-review-state');
  if (typeof x.demo !== 'boolean') c.add('not-boolean', '$.demo', 'demo must be true or false');
  str(c, x.text, '$.text', { max: 1000, what: 'text' });
  // S12.09b: why it was suggested (the relation's rationale) and the pathway's steps (null: not known)
  if (x.reason !== undefined) str(c, x.reason, '$.reason', { max: 1000, what: 'reason' });
  if (x.steps !== undefined && x.steps !== null) {
    if (!Array.isArray(x.steps) || x.steps.length > 30) c.add('bad-steps', '$.steps', 'steps must be a list of at most 30 steps, or null');
    else x.steps.forEach((st, i) => {
      if (!shape(c, st, `$.steps[${i}]`, ['id', 'label'], ['dueWithinHours'])) return;
      str(c, st.id, `$.steps[${i}].id`, { max: 64, what: 'step id' });
      str(c, st.label, `$.steps[${i}].label`, { max: 200, what: 'step label' });
      if (st.dueWithinHours !== undefined && !(Number.isInteger(st.dueWithinHours) && st.dueWithinHours > 0)) c.add('bad-hours', `$.steps[${i}].dueWithinHours`, 'dueWithinHours must be a whole number above 0');
    });
  }
  if (REVIEW_STATES.includes(x.reviewState) && typeof x.demo === 'boolean') {
    if (x.reviewState === 'reviewed' && x.demo) c.add('demo-not-allowed', '$.demo', 'a recommendation from a reviewed relationship is not a demo');
    if (x.reviewState !== 'reviewed' && !x.demo) c.add('demo-required', '$.demo', `a recommendation from a ${x.reviewState} relationship must have demo: true`);
    if (x.demo && isStr(x.text) && !x.text.startsWith(DEMO_LABEL)) c.add('demo-label-required', '$.text', `a demo recommendation text must start with "${DEMO_LABEL}"`);
  }
  return done(c);
}

// ---- JSON Schemas (generated; cross-field rules cannot be expressed in them) ------------------------------------------
const SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';
function jsonSchemas() {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const idPattern = '^(' + Object.values(S.SYSTEMS).map(esc).join('|') + ')\\|[^\\s|]{1,64}$';
  const conceptIds = extra => ({ type: 'array', uniqueItems: true, items: { type: 'string', pattern: idPattern }, ...extra });
  const slug = { type: 'string', pattern: SLUG.source };
  const ver = { type: 'integer', minimum: 1, maximum: 1000000 };
  const text = max => ({ type: 'string', minLength: 1, maxLength: max });
  const evidence = { type: 'array', items: { type: 'object', additionalProperties: false, required: ['type', 'ref'], properties: { type: { enum: EVIDENCE_TYPES }, ref: text(500), note: text(500) } } };
  const note = 'Generated by scripts/gen-schemas.js from src/relationships/schema.js. Rules a JSON Schema cannot express (review rules, reviewer/evidence/context for reviewed, checksum match, matched/missing overlap, demo labelling) are enforced by the validators.';
  return {
    relationship: {
      $schema: SCHEMA_URI, $id: FORMATS.relationship, title: 'VCF relationship', description: note, type: 'object', additionalProperties: false,
      required: ['format', 'id', 'version', 'status', 'origin', 'type', 'trigger', 'form', 'context', 'rationale', 'evidence', 'provenance', 'createdBy', 'checksum'],
      properties: {
        format: { const: FORMATS.relationship }, id: slug, version: ver, status: { enum: RELATIONSHIP_STATUSES }, origin: { enum: S.ORIGINS }, type: { enum: TYPES },
        trigger: { type: 'object', additionalProperties: false, required: ['anyOf'], properties: { anyOf: conceptIds({ minItems: 1 }), when: { type: 'object', description: 'Closed condition grammar, checked by src/relationships/when.js (T-013).' } } },
        form: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: slug, version: ver } },
        context: { type: 'object', additionalProperties: false, properties: Object.fromEntries(CONTEXT_KEYS.map(k => [k, text(500)])) },
        rationale: text(1000), evidence,
        provenance: { type: 'object', additionalProperties: false, required: ['source'], properties: { source: text(300), sourceVersion: text(64) } },
        createdBy: text(120), reviewedBy: text(120),
        checksum: { type: 'string', pattern: S.RE.checksum.source }
      }
    },
    suggestion: {
      $schema: SCHEMA_URI, $id: FORMATS.suggestion, title: 'VCF suggestion', description: note, type: 'object', additionalProperties: false,
      required: ['format', 'formId', 'formVersion', 'relationshipId', 'relationshipVersion', 'matched', 'missing', 'evidence', 'reviewState', 'demo', 'text'],
      properties: {
        format: { const: FORMATS.suggestion }, formId: slug, formVersion: ver, relationshipId: slug, relationshipVersion: ver,
        matched: conceptIds({ minItems: 1 }), missing: conceptIds(), evidence,
        reviewState: { enum: REVIEW_STATES }, demo: { type: 'boolean' }, text: text(1000)
      }
    },
    'pathway-recommendation': {
      $schema: SCHEMA_URI, $id: 'vcf/pathway-recommendation/1', title: 'VCF pathway recommendation (one entry of the `pathways` list of a /suggest answer)', description: note, type: 'object', additionalProperties: false,
      required: ['pathwayId', 'pathwayVersion', 'pathwayName', 'relationshipId', 'matched', 'missing', 'reviewState', 'demo', 'text'],
      properties: {
        pathwayId: text(64), pathwayVersion: { type: 'string', pattern: PATHWAY_VERSION.source }, pathwayName: text(200), relationshipId: slug,
        matched: conceptIds({ minItems: 1 }), missing: conceptIds(), reviewState: { enum: REVIEW_STATES }, demo: { type: 'boolean' }, text: text(1000),
        reason: text(1000),
        steps: { anyOf: [{ type: 'null' }, { type: 'array', maxItems: 30, items: { type: 'object', additionalProperties: false, required: ['id', 'label'], properties: { id: text(64), label: text(200), dueWithinHours: { type: 'integer', minimum: 1 } } } }] }
      }
    }
  };
}

module.exports = { FORMATS, RELATIONSHIP_STATUSES, TYPES, EVIDENCE_TYPES, CONTEXT_KEYS, REVIEW_STATES, DEMO_LABEL, validateRelationship, validateSuggestion, validatePathwayRecommendation, jsonSchemas };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  const read = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const clone = x => JSON.parse(JSON.stringify(x));
  const reseal = x => S.seal(x);

  const rel = read('docs/examples/relationship.json'), sug = read('docs/examples/suggestion.json');
  assert.deepStrictEqual(validateRelationship(rel).errors, [], 'example relationship must be valid');
  assert.deepStrictEqual(validateSuggestion(sug).errors, [], 'example suggestion must be valid');
  assert.strictEqual(rel.status, 'proposed', 'the committed example is proposed, never a fake review');

  // a reviewed relationship (built from the example) used as the base for the review-rule cases
  const reviewed = reseal({ ...clone(rel), status: 'reviewed', reviewedBy: 'Dr Example (synthetic)', evidence: [{ type: 'other', ref: 'example only, not clinical evidence' }], context: { setting: 'outpatient (synthetic)' } });
  assert.deepStrictEqual(validateRelationship(reviewed).errors, [], 'a complete reviewed relationship is accepted');
  assert.deepStrictEqual(validateRelationship(reseal({ ...clone(reviewed), origin: 'llm', createdBy: 'llm-drafter' })).errors, [], 'llm origin with a different named human reviewer is accepted');
  assert.deepStrictEqual(validateRelationship(reseal({ ...clone(reviewed), status: 'retired' })).errors, [], 'retired with a reviewer is accepted');
  assert.deepStrictEqual(validateRelationship(reseal({ ...clone(rel), status: 'retired' })).errors, [], 'retired without a reviewer is accepted');
  assert.deepStrictEqual(validateRelationship(reseal({ ...clone(rel), status: 'draft', evidence: [], context: {} })).errors, [], 'a draft may have no evidence or context');

  const R = (name, base, mutate, code, opts) => ({ name, base, mutate, code, opts });
  const re = m => x => { m(x); return reseal(x); };            // mutate, then reseal so only the intended rule fails
  const bad = [
    R('missing trigger', rel, re(x => { delete x.trigger; }), 'missing-field'),
    R('empty trigger', rel, re(x => { x.trigger.anyOf = []; }), 'empty-list'),
    R('trigger code with unknown system', rel, re(x => { x.trigger.anyOf = ['http://example.org|1']; }), 'bad-concept-id'),
    R('trigger lists a code twice', rel, re(x => { x.trigger.anyOf.push(x.trigger.anyOf[0]); }), 'duplicate-concept'),
    R('trigger.anyOf is a string', rel, re(x => { x.trigger.anyOf = 'http://loinc.org|8310-5'; }), 'not-array'),
    R('trigger with unknown field', rel, re(x => { x.trigger.allOf = []; }), 'unknown-field'),
    R('when is a string (free-form)', rel, re(x => { x.trigger.when = 'age > 5'; }), 'free-form-expression'),
    R('when is a list', rel, re(x => { x.trigger.when = []; }), 'not-object'),
    R('when has a script key', rel, re(x => { x.trigger.when = { op: 'present', concept: 'http://loinc.org|8310-5', script: 'x' }; }), 'free-form-expression'),
    R('when refused by the injected grammar validator', rel, re(x => { x.trigger.when = { op: 'eval' }; }), 'unknown-op', { validateWhen: () => [{ code: 'unknown-op', path: '$.op', message: 'no' }] }),
    R('form missing', rel, re(x => { delete x.form; }), 'missing-field'),
    R('form id bad', rel, re(x => { x.form.id = 'Body Temp'; }), 'bad-id'),
    R('form version zero', rel, re(x => { x.form.version = 0; }), 'bad-version'),
    R('unknown type', rel, re(x => { x.type = 'orders-form'; }), 'unknown-type'),
    R('unknown status', rel, re(x => { x.status = 'approved'; }), 'unknown-status'),
    R('unknown origin', rel, re(x => { x.origin = 'ai'; }), 'unknown-origin'),
    R('empty rationale', rel, re(x => { x.rationale = ''; }), 'bad-length'),
    R('unknown evidence type', rel, re(x => { x.evidence = [{ type: 'blog', ref: 'x' }]; }), 'unknown-evidence-type'),
    R('evidence without ref', rel, re(x => { x.evidence = [{ type: 'other' }]; }), 'missing-field'),
    R('unknown context key', rel, re(x => { x.context.mood = 'x'; }), 'unknown-field'),
    R('version is a string', rel, re(x => { x.version = '1'; }), 'bad-version'),
    R('wrong format string', rel, re(x => { x.format = 'vcf/relationship/2'; }), 'wrong-format'),
    R('unknown extra field', rel, re(x => { x.note = 'hi'; }), 'unknown-field'),
    R('edited after sealing', rel, x => { x.rationale = 'changed'; return x; }, 'checksum-mismatch'),
    R('bad checksum format', rel, x => { x.checksum = 'abc'; return x; }, 'bad-checksum-format'),
    R('not an object', rel, () => null, 'not-object'),
    // review rules (the T-012 rules)
    R('proposed carrying reviewedBy', rel, re(x => { x.reviewedBy = 'Dr Example'; }), 'reviewer-not-allowed'),
    R('draft carrying reviewedBy', rel, re(x => { x.status = 'draft'; x.reviewedBy = 'Dr Example'; }), 'reviewer-not-allowed'),
    R('reviewed without reviewer', reviewed, re(x => { delete x.reviewedBy; }), 'reviewer-required'),
    R('reviewed with blank reviewer', reviewed, re(x => { x.reviewedBy = '   '; }), 'reviewer-required'),
    R('reviewed without evidence', reviewed, re(x => { x.evidence = []; }), 'evidence-required'),
    R('reviewed with empty context', reviewed, re(x => { x.context = {}; }), 'context-required'),
    R('reviewed with blank context text', reviewed, re(x => { x.context = { note: '   ' }; }), 'context-required'),
    R('llm reviewed without reviewer', reviewed, re(x => { x.origin = 'llm'; delete x.reviewedBy; }), 'reviewer-required'),
    R('llm reviewed by its own creator', reviewed, re(x => { x.origin = 'llm'; x.createdBy = 'llm-drafter'; x.reviewedBy = 'llm-drafter'; }), 'llm-self-review'),
    R('llm reviewed without evidence', reviewed, re(x => { x.origin = 'llm'; x.createdBy = 'llm-drafter'; x.evidence = []; }), 'evidence-required'),
    R('llm reviewed with empty context', reviewed, re(x => { x.origin = 'llm'; x.createdBy = 'llm-drafter'; x.context = {}; }), 'context-required')
  ];
  const names = new Set();
  for (const b of bad) {
    assert.ok(!names.has(b.name), 'duplicate case name: ' + b.name); names.add(b.name);
    const x = b.mutate(clone(b.base));
    const r = validateRelationship(x, b.opts);
    assert.strictEqual(r.ok, false, `${b.name}: must be refused`);
    assert.ok(r.errors.some(e => e.code === b.code), `${b.name}: expected "${b.code}", got ${r.errors.map(e => e.code).join(', ')}`);
  }
  assert.ok(bad.length >= 10);
  // a when validator that accepts leaves the relationship valid
  assert.deepStrictEqual(validateRelationship(reseal({ ...clone(rel), trigger: { ...clone(rel.trigger), when: { any: 'thing' } } }), { validateWhen: () => [] }).errors, [], 'an injected validator replaces the grammar');
  assert.deepStrictEqual(validateRelationship(reseal({ ...clone(rel), trigger: { ...clone(rel.trigger), when: { op: 'absent', concept: 'http://loinc.org|8310-5' } } })).errors, [], 'a grammar-valid when is accepted by default');

  // suggestions
  const sbad = [
    ['missing formId', x => { delete x.formId; }, 'missing-field'],
    ['formVersion zero', x => { x.formVersion = 0; }, 'bad-version'],
    ['relationshipVersion string', x => { x.relationshipVersion = '1'; }, 'bad-version'],
    ['bad relationship id', x => { x.relationshipId = 'Fever->Temp'; }, 'bad-id'],
    ['nothing matched', x => { x.matched = []; }, 'empty-list'],
    ['matched code with unknown system', x => { x.matched = ['http://example.org|1']; }, 'bad-concept-id'],
    ['missing lists a code twice', x => { x.missing = ['http://loinc.org|8310-5', 'http://loinc.org|8310-5']; }, 'duplicate-concept'],
    ['matched and missing overlap', x => { x.missing = [x.matched[0]]; }, 'matched-and-missing'],
    ['unknown review state', x => { x.reviewState = 'retired'; }, 'unknown-review-state'],
    ['demo is a string', x => { x.demo = 'false'; }, 'not-boolean'],
    ['reviewed marked demo', x => { x.demo = true; x.text = DEMO_LABEL + x.text; }, 'demo-not-allowed'],
    ['proposed without demo flag', x => { x.reviewState = 'proposed'; }, 'demo-required'],
    ['draft without demo flag', x => { x.reviewState = 'draft'; }, 'demo-required'],
    ['demo without the label', x => { x.reviewState = 'draft'; x.demo = true; }, 'demo-label-required'],
    ['empty text', x => { x.text = ''; }, 'bad-length'],
    ['unknown extra field', x => { x.order = true; }, 'unknown-field'],
    ['wrong format', x => { x.format = 'vcf/suggestion/2'; }, 'wrong-format'],
    ['evidence with unknown type', x => { x.evidence = [{ type: 'blog', ref: 'x' }]; }, 'unknown-evidence-type'],
    ['not an object', () => null, 'not-object']
  ];
  for (const [name, mutate, code] of sbad) {
    let x = clone(sug); const out = mutate(x); if (out !== undefined) x = out;
    const r = validateSuggestion(x);
    assert.strictEqual(r.ok, false, `suggestion ${name}: must be refused`);
    assert.ok(r.errors.some(e => e.code === code), `suggestion ${name}: expected "${code}", got ${r.errors.map(e => e.code).join(', ')}`);
  }
  const demo = { ...clone(sug), reviewState: 'draft', demo: true, text: DEMO_LABEL + 'consider the form' };
  assert.deepStrictEqual(validateSuggestion(demo).errors, [], 'a labelled demo suggestion is accepted');
  assert.deepStrictEqual(validateSuggestion({ ...clone(sug), missing: [] }).errors, [], 'missing may be empty');

  // S5.13c3: pathway recommendation
  const pr = { pathwayId: 'dm', pathwayVersion: '0.1.0', pathwayName: 'dm', relationshipId: 'dm2-signals-dm-pathway', matched: [sug.matched[0]], missing: [], reviewState: 'reviewed', demo: false, text: 'Recorded: x. Consider the pathway "dm" (available).' };
  assert.deepStrictEqual(validatePathwayRecommendation(pr).errors, []);
  assert.deepStrictEqual(validatePathwayRecommendation({ ...pr, reason: 'Why.', steps: [{ id: 'a', label: 'Measure' }, { id: 'b', label: 'Recheck', dueWithinHours: 6 }] }).errors, [], 'S12.09b: reason and steps');
  assert.deepStrictEqual(validatePathwayRecommendation({ ...pr, steps: null }).errors, [], 'steps null: not known');
  for (const steps of ['x', [{ id: 'a' }], [{ id: 'a', label: 'L', dueWithinHours: 0 }], [{ id: 'a', label: 'L', extra: 1 }], Array.from({ length: 31 }, (_, i) => ({ id: 's' + i, label: 'L' }))]) assert.ok(!validatePathwayRecommendation({ ...pr, steps }).ok, 'bad steps: ' + JSON.stringify(steps).slice(0, 40));
  assert.ok(!validatePathwayRecommendation({ ...pr, reason: '' }).ok, 'an empty reason');
  assert.deepStrictEqual(validatePathwayRecommendation({ ...pr, reviewState: 'draft', demo: true, text: DEMO_LABEL + 'x' }).errors, []);
  for (const [name, bad, code] of [['a form id', { ...pr, formId: 'f' }, 'unknown-field'], ['no name', (({ pathwayName, ...r }) => r)(pr), 'missing-field'], ['bad version', { ...pr, pathwayVersion: '1' }, 'bad-version'],
    ['draft not demo', { ...pr, reviewState: 'draft' }, 'demo-required'], ['demo no label', { ...pr, reviewState: 'draft', demo: true }, 'demo-label-required'], ['reviewed demo', { ...pr, demo: true }, 'demo-not-allowed'],
    ['no matched', { ...pr, matched: [] }, null], ['overlap', { ...pr, missing: pr.matched }, 'matched-and-missing']])
    assert.ok(code ? validatePathwayRecommendation(bad).errors.some(e => e.code === code) : !validatePathwayRecommendation(bad).ok, name);
  assert.ok(!validatePathwayRecommendation(null).ok);

  // the committed JSON Schemas equal what jsonSchemas() generates (no drift)
  const gen = jsonSchemas();
  for (const k of Object.keys(gen)) {
    const file = fs.readFileSync(path.join(root, 'docs', 'schemas', `${k}.schema.json`), 'utf8');
    assert.strictEqual(file, JSON.stringify(gen[k], null, 2) + '\n', `docs/schemas/${k}.schema.json is out of date: run node scripts/gen-schemas.js`);
  }
  assert.deepStrictEqual(new Set(gen.relationship.required), new Set(Object.keys(rel)), 'schema required list matches the example fields');
  assert.deepStrictEqual(new Set(gen.suggestion.required), new Set(Object.keys(sug)));
  assert.deepStrictEqual(new Set(gen['pathway-recommendation'].required), new Set(Object.keys(pr)));

  console.log(`src/relationships/schema.js selftest: ok (${bad.length} bad relationships, ${sbad.length} bad suggestions refused)`);
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

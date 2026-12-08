#!/usr/bin/env node
'use strict';
// Test-only module (T-102, F-057): LLM output never reaches a release without human review. Exports nothing, changes no behaviour.
// Real stores in a temp folder; the "model" is a form and a relationship built exactly as the AI page builds them (origin "llm").
//   node src/release/llm-gate.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');

function selftest() {
  const assert = require('assert');
  const FB = require('../forms/builder');
  const FS = require('../forms/store');
  const RS = require('../relationships/store');
  const PK = require('./package');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llmgate-'));
  const now = () => '2026-12-08T12:00:00.000Z';
  const SN = 'http://snomed.info/sct|386661006';
  const throwsCode = (label, fn, cls, re) => assert.throws(fn, e => e instanceof cls && re.test(`${e.code} ${e.message} ${JSON.stringify(e.errors || e.blockers || '')}`), label);
  try {
    // ---- forms
    const form = FB.buildForm({ id: 'llm-body-temperature', title: 'Body temperature (LLM draft)', version: 1, createdBy: 'Author One', origin: 'llm', source: 'LLM draft (vendor/model via OpenRouter), not reviewed', contextConcepts: ['http://loinc.org|8310-5'],
      items: [{ linkId: 'body-temperature', text: 'Body temperature', type: 'decimal', kind: 'measurement', concept: { code: '8310-5' }, unit: 'Cel', required: true }] });
    assert.deepStrictEqual([form.origin, form.status, 'reviewedBy' in form], ['llm', 'draft', false], 'the builder only ever makes an llm draft without a reviewer');
    FS.saveDraft(form, { root });
    for (const [label, who] of [['no reviewer', undefined], ['blank reviewer', '   '], ['non-text reviewer', 7]]) throwsCode(label, () => FS.publishForm(form.id, { reviewedBy: who, root }), FS.StoreError, /reviewer-required/);
    for (const who of ['Author One', ' author one ', 'AUTHOR ONE']) throwsCode('author as reviewer: ' + who, () => FS.publishForm(form.id, { reviewedBy: who, root }), FS.StoreError, /llm-self-review/);
    throwsCode('a released-looking form cannot be saved as a draft', () => FS.saveDraft(Object.assign({}, form, { status: 'released', reviewedBy: 'X' }), { root }), FS.StoreError, /./);
    assert.deepStrictEqual(FS.listVersions(form.id, { root }), [], 'every refusal left the form unreleased');
    assert.ok(!fs.existsSync(path.join(root, 'released')), 'nothing was written under released/');

    // ---- relationships
    const spec = { id: 'llm-temp-fever', status: 'proposed', origin: 'llm', type: 'suggests-form', trigger: { anyOf: [SN] }, form: { id: form.id, version: 1 }, context: {}, rationale: 'LLM proposal, not reviewed: may be worth considering.', evidence: [], provenance: { source: 'LLM proposal (vendor/model via OpenRouter), not reviewed' }, createdBy: 'Author One' };
    for (const [label, over, re] of [['born reviewed', { status: 'reviewed' }, /bad-initial-status/], ['reviewer smuggled in', { reviewedBy: 'Dr X' }, /unknown-field/], ['checksum smuggled in', { checksum: 'sha256:' + '0'.repeat(64) }, /unknown-field/]])
      throwsCode(label, () => RS.createRelationship(Object.assign({}, spec, over), { root, now }), RS.RelationshipError, re);
    assert.deepStrictEqual(RS.listDrafts({ root }), [], 'refused creations left nothing behind');
    const rel = RS.createRelationship(spec, { root, now });
    assert.deepStrictEqual([rel.status, rel.origin, rel.evidence, 'reviewedBy' in rel], ['proposed', 'llm', [], false]);
    const pkgSpec = { id: 'llm-pack', version: 1, forms: [{ id: form.id, version: 1 }], relationships: [{ id: rel.id, version: 1 }] };
    let c = PK.checkRelease(pkgSpec, { root }); assert.strictEqual(c.ok, false); assert.ok(c.blockers.length >= 1, 'a proposed llm relationship and an unreleased form block a release');
    throwsCode('release blocked', () => PK.releasePackage(pkgSpec, { root }), PK.ReleaseError, /./);
    assert.ok(!fs.existsSync(path.join(root, 'released')), 'a blocked release wrote nothing');
    assert.deepStrictEqual(RS.listReleasable({ root }), [], 'a proposed llm relationship is not releasable');

    // ---- review: all three human inputs, and a person other than the author
    const ev = [{ type: 'guideline', ref: 'synthetic test reference' }], ctx = { setting: 'outpatient (synthetic test)' };
    const review = o => RS.promoteToReviewed(rel.id, Object.assign({ reviewedBy: 'Dr Reviewer', evidence: ev, context: ctx, root, now }, o));
    for (const [label, o, re] of [['no reviewer', { reviewedBy: undefined }, /person|reviewedBy/i], ['blank reviewer', { reviewedBy: ' ' }, /person|reviewedBy/i], ['no evidence', { evidence: undefined }, /evidence-required/], ['empty evidence', { evidence: [] }, /evidence-required/],
      ['no context', { context: undefined }, /context-required/], ['empty context', { context: {} }, /context-required/], ['author as reviewer', { reviewedBy: 'Author One' }, /llm-self-review/], ['author with spaces around', { reviewedBy: '  Author One  ' }, /llm-self-review/]])
      throwsCode(label, () => review(o), RS.RelationshipError, re);
    assert.strictEqual(RS.readDraft(rel.id, { root }).status, 'proposed', 'every refused review left it proposed');
    assert.deepStrictEqual(RS.listReleasable({ root }), []);

    // ---- the positive path: with a different named human, evidence and context, form and relationship release together
    const released = FS.publishForm(form.id, { reviewedBy: 'Dr Reviewer', root });
    assert.deepStrictEqual([released.status, released.origin, released.reviewedBy, released.createdBy], ['released', 'llm', 'Dr Reviewer', 'Author One'], 'origin llm and the author stay visible after review');
    const done = review({});
    assert.deepStrictEqual([done.status, done.origin, done.reviewedBy, done.createdBy], ['reviewed', 'llm', 'Dr Reviewer', 'Author One']);
    const pkg = PK.releasePackage(pkgSpec, { root, by: 'Dr Reviewer' });
    assert.deepStrictEqual([pkg.status, pkg.forms.length, pkg.relationships.length], ['released', 1, 1]);
    const audit = RS.readAudit({ root }).map(l => [l.action, l.to, l.by]);
    assert.deepStrictEqual(audit, [['create', 'proposed', 'Author One'], ['promote', 'reviewed', 'Dr Reviewer']], 'the relationship audit shows who proposed and who reviewed');
    const fa = require('../audit').read(root).map(l => [l.kind, l.to, l.by]);
    assert.deepStrictEqual(fa, [['form', 'draft', 'Author One'], ['form', 'released', 'Dr Reviewer'], ['package', 'released', 'Dr Reviewer']], 'the form audit shows the same');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('src/release/llm-gate.js selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();
module.exports = {};

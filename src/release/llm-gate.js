#!/usr/bin/env node
'use strict';
// Test-only module (T-102, F-057): LLM output never reaches a release without human review. Exports nothing, changes no behaviour.
// Real stores in a temp folder; the "model" is a form built exactly as the AI page builds it (origin "llm"). Relationships are no longer authored or released here (D-11).
//   node src/release/llm-gate.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');

function selftest() {
  const assert = require('assert');
  const FB = require('../forms/builder');
  const FS = require('../forms/store');
  const PK = require('./package');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llmgate-'));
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

    // ---- release: an unreleased llm form blocks a package; with a different named human it releases (D-11: VCF releases forms only)
    const pkgSpec = { id: 'llm-pack', version: 1, forms: [{ id: form.id, version: 1 }] };
    let c = PK.checkRelease(pkgSpec, { root }); assert.strictEqual(c.ok, false); assert.ok(c.blockers.length >= 1, 'an unreleased llm form blocks a release');
    throwsCode('release blocked', () => PK.releasePackage(pkgSpec, { root }), PK.ReleaseError, /form-not-released/);
    assert.ok(!fs.existsSync(path.join(root, 'released')), 'a blocked release wrote nothing');
    const released = FS.publishForm(form.id, { reviewedBy: 'Dr Reviewer', root });
    assert.deepStrictEqual([released.status, released.origin, released.reviewedBy, released.createdBy], ['released', 'llm', 'Dr Reviewer', 'Author One'], 'origin llm and the author stay visible after review');
    const pkg = PK.releasePackage(pkgSpec, { root, by: 'Dr Reviewer' });
    assert.deepStrictEqual([pkg.status, pkg.forms.length, 'relationships' in pkg], ['released', 1, false]);
    const fa = require('../audit').read(root).map(l => [l.kind, l.to, l.by]);
    assert.deepStrictEqual(fa, [['form', 'draft', 'Author One'], ['form', 'released', 'Dr Reviewer'], ['package', 'released', 'Dr Reviewer']], 'the form audit shows who drafted and who reviewed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('src/release/llm-gate.js selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();
module.exports = {};

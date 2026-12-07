#!/usr/bin/env node
'use strict';
// VCF export (T-091): one released package -> a Marketplace-SHAPED folder. Local files only; nothing is published anywhere.
//   exportPackage(id, version, { root, out }) -> { dir, entries }
//   <out>/<id>-<version>/index.json                          format "ccis-market/1", sha256 of each artefact's bytes
//   <out>/<id>-<version>/artefacts/<artefact id>/<N>.0.0.json  the released form or reviewed relationship, canonical JSON
//   <out>/<id>-<version>/fhir/manifest.json                  empty list (the vendored reader needs the file)
// The real Marketplace does NOT accept this folder: it refuses FHIR resources as artefacts and does not know these types
// (docs/ARTEFACT-PROPOSAL.md). Entries are "draft" and carry no CCIS validation record. An existing folder is never overwritten.
// Command line:  node src/release/export.js PACKAGE_ID VERSION [--root DIR] [--out DIR]     (default out: <root>/export)
// Self-test:     node src/release/export.js --selftest   (uses a temp folder)
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../forms/schema');
const FS = require('../forms/store');
const RS = require('../relationships/store');
const P = require('./package');

const REPO_ROOT = path.join(__dirname, '..', '..');
const USAGE = 'usage: node src/release/export.js PACKAGE_ID VERSION [--root DIR] [--out DIR]';

class ExportError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = 'ExportError'; this.code = code; }
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const byIdVersion = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.version < b.version ? -1 : 1);

function exportPackage(id, version, { root = REPO_ROOT, out = path.join(root, 'export') } = {}) {
  const pkg = P.readPackage(id, version, { root });                // re-verifies the package and every file it names
  const files = [], entries = [];
  const add = (type, artefactId, object, references) => {
    const v = `${object.version}.0.0`, rel = `artefacts/${artefactId}/${v}.json`, bytes = Buffer.from(S.canonicalJson(object), 'utf8');
    files.push([rel, bytes]);
    entries.push({ id: artefactId, type, version: v, status: 'draft', path: rel, checksum: `sha256:${sha(bytes)}`, references });
  };
  const formVersions = new Map();
  for (const ref of pkg.forms) {
    formVersions.set(ref.id, `${ref.version}.0.0`);
    add('sdc-form', `vcf.form.${ref.id}`, FS.readReleased(ref.id, ref.version, { root }), []);
  }
  for (const ref of pkg.relationships) {
    if (RS.latestVersion(ref.id, { root }) !== ref.version) throw new ExportError('relationship-superseded', `relationship "${ref.id}" has changed since version ${ref.version}; release a new package`);
    const rel = RS.readReviewed(ref.id, ref.version, { root });
    add('form-relationship', `vcf.rel.${ref.id}`, rel, [{ id: `vcf.form.${rel.form.id}`, type: 'sdc-form', version: formVersions.get(rel.form.id) }]);
  }
  files.push(['index.json', Buffer.from(S.canonicalJson({ format: 'ccis-market/1', entries: entries.sort(byIdVersion) }), 'utf8')]);
  files.push(['fhir/manifest.json', Buffer.from(S.canonicalJson({ format: 'vibe-market-fhir/1', files: [] }), 'utf8')]);

  const dir = path.join(out, `${id}-${version}`);
  if (fs.existsSync(dir)) throw new ExportError('export-exists', `${dir} already exists; remove it first`);
  for (const [rel, bytes] of files) {
    const target = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx' });
  }
  return { dir, entries };
}

function run(argv) {
  const args = argv.slice(), opts = {};
  for (const flag of ['--root', '--out']) {
    const at = args.indexOf(flag);
    if (at < 0) continue;
    if (at + 1 >= args.length) throw new Error(`${flag} needs a value`);
    opts[flag.slice(2)] = path.resolve(args[at + 1]); args.splice(at, 2);
  }
  if (args.length !== 2 || !/^[1-9][0-9]*$/.test(args[1])) throw new Error('a package id and a version are required');
  const r = exportPackage(args[0], parseInt(args[1], 10), opts);
  return `Exported ${r.entries.length} artefact(s) to ${r.dir}\nNot published. The Marketplace does not accept these types (docs/ARTEFACT-PROPOSAL.md).`;
}

async function selftest() {
  const assert = require('assert');
  const { loadMarketplace } = require('../../vendor/vcc/reader');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-export-'));
  const read = f => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8'));
  try {
    FS.saveDraft(read('forms/drafts/body-temperature.json'), { root });
    FS.publishForm('body-temperature', { reviewedBy: 'Test Reviewer', root });
    RS.createRelationship({ id: 'fever-temperature', trigger: { anyOf: ['http://snomed.info/sct|386661006'] }, form: { id: 'body-temperature' },
      rationale: 'Selftest only (synthetic).', provenance: { source: 'selftest' }, createdBy: 'author' }, { root });
    RS.promoteToReviewed('fever-temperature', { root, reviewedBy: 'Test Reviewer', evidence: [{ type: 'other', ref: 'selftest only' }], context: { setting: 'synthetic' } });
    P.releasePackage({ id: 'demo', version: 1, forms: [{ id: 'body-temperature', version: 1 }], relationships: [{ id: 'fever-temperature', version: 1 }] }, { root });

    assert.throws(() => exportPackage('demo', 2, { root }), Error, 'an unreleased version cannot be exported');
    const a = exportPackage('demo', 1, { root });
    const mp = await loadMarketplace(a.dir);
    assert.deepStrictEqual(mp.verification.counts, { fhirFiles: 0, artefacts: 2 });
    assert.deepStrictEqual(a.entries.map(e => [e.id, e.type, e.version, e.status]),
      [['vcf.form.body-temperature', 'sdc-form', '1.0.0', 'draft'], ['vcf.rel.fever-temperature', 'form-relationship', '1.0.0', 'draft']]);
    assert.deepStrictEqual(a.entries[1].references, [{ id: 'vcf.form.body-temperature', type: 'sdc-form', version: '1.0.0' }]);
    assert.strictEqual(mp.readJson(a.entries[0].path).questionnaire.resourceType, 'Questionnaire');
    assert.throws(() => exportPackage('demo', 1, { root }), { code: 'export-exists' });
    const b = exportPackage('demo', 1, { root, out: path.join(root, 'again') });
    assert.ok(fs.readFileSync(path.join(a.dir, 'index.json')).equals(fs.readFileSync(path.join(b.dir, 'index.json'))), 'same package, same bytes');

    fs.appendFileSync(path.join(a.dir, ...a.entries[0].path.split('/')), ' ');
    await assert.rejects(loadMarketplace(a.dir), /sha-mismatch/);

    RS.retireRelationship('fever-temperature', { by: 'Test Reviewer', root });
    assert.throws(() => exportPackage('demo', 1, { root, out: path.join(root, 'retired') }), Error, 'a retired relationship is not exported');
    for (const bad of [[], ['demo'], ['demo', 'x'], ['demo', '1', '--out']]) assert.throws(() => run(bad), Error, JSON.stringify(bad));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('export selftest OK');
}

module.exports = { exportPackage, run, ExportError };
if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else {
    try { console.log(run(process.argv.slice(2))); }
    catch (e) { console.error(`error: ${e.message}` + (e.code ? '' : `\n${USAGE}`)); process.exit(1); }
  }
}

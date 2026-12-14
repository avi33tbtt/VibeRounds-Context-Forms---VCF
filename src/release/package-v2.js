#!/usr/bin/env node
'use strict';
// S28.03 (W101): validate and export one package in format v2 (clinical-rule, agentic-workflow, hybrid). Data only: nothing is ever run.
//   checkPackage(doc)                  -> [words]   empty = good
//   exportPackage(file, { out })       -> { path }  <out>/encyclopedia/<type>/<id>/<version>.json, the input bytes unchanged, never overwritten
// The shape rules are the Marketplace's own schema (vendor/market). VCF adds: an export is always an unreviewed draft, with provenance
// and license. Nothing is published: the owner copies the file into the Marketplace and runs its checks, which also check dependencies.
//   node src/release/package-v2.js FILE [--out DIR]     (default out: <root>/export/v2)
// Self-test:  node src/release/package-v2.js --selftest   (also runs the Marketplace's checkers when a Marketplace folder is found)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validatePackageV2 } = require('../../vendor/market/package-v2-schema');

const REPO_ROOT = path.join(__dirname, '..', '..');
const MAX_BYTES = 1000000;
const text = v => typeof v === 'string' && v.trim() !== '';

class PackageError extends Error {
  constructor(problems) { super('package refused: ' + problems.join('; ')); this.name = 'PackageError'; this.problems = problems; }
}

function checkPackage(doc) {
  const out = [...validatePackageV2(doc).errors];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return out;
  if (doc.status !== 'draft') out.push('status: VCF exports drafts only; review happens in the Marketplace');
  const g = doc.governance || {};
  if (!text(g.provenance)) out.push('governance.provenance: is required (who or what wrote it)');
  if (!text(g.license) && !(g.license && text(g.license.note))) out.push('governance.license: is required');
  for (const k of ['reviewer', 'coReviewers', 'reviewedOn', 'scope', 'endorsedBy']) if (g[k] !== undefined) out.push(`governance.${k}: a draft carries no review record`);
  return out;
}

function exportPackage(file, { out = path.join(REPO_ROOT, 'export', 'v2') } = {}) {
  const bytes = fs.readFileSync(file);
  if (bytes.length > MAX_BYTES) throw new PackageError(['the file is too large']);
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { throw new PackageError(['the file is not JSON']); }
  const problems = checkPackage(doc);
  if (problems.length) throw new PackageError(problems);
  const target = path.join(out, 'encyclopedia', doc.type, doc.id, `${doc.version}.json`);   // the schema allows no / in id or version
  if (fs.existsSync(target)) throw new PackageError([`${target} already exists; a released version never changes`]);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes, { flag: 'wx' });
  return { path: target };
}

// The "good one passes the Marketplace checker" proof, on a throwaway copy of a Marketplace checkout.
function marketCheck(market, file, tmp) {
  const { spawnSync } = require('child_process');
  const copy = path.join(tmp, 'market');
  fs.cpSync(market, copy, { recursive: true, filter: s => !s.split(path.sep).includes('.git') });
  exportPackage(file, { out: copy });
  for (const args of [['build-encyclopedia-index.js'], ['check-governance.js']]) {
    const r = spawnSync(process.execPath, [path.join(copy, 'scripts', ...args)], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Marketplace ${args[0]} refused the export:\n${r.stdout}${r.stderr}`);
  }
}

function selftest() {
  const assert = require('assert');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-v2-'));
  const good = () => ({ id: 'demo.hba1c-high', type: 'clinical-rule', version: '0.1.0', status: 'draft', origin: 'ai-draft', publisher: 'vibe-rounds',
    governance: { provenance: 'synthetic self-test', license: 'CC0' }, runtime: { requires: ['rule-eval'] }, safety: { permissionClass: 'alert' }, testCases: [{ name: 'synthetic case' }] });
  const write = (name, v) => { const f = path.join(tmp, name); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); return f; };
  try {
    assert.deepStrictEqual(checkPackage(good()), []);
    for (const [change, words] of [[d => { d.runtime.requires = ['teleport']; }, /not defined/], [d => { d.safety.permissionClass = 'root'; }, /permissionClass/],
      [d => { d.status = 'reviewed'; }, /drafts only/], [d => { delete d.governance.license; }, /license/], [d => { d.governance.reviewer = 'x'; }, /review record/], [d => { d.id = '../x'; }, /id/]]) {
      const d = good(); change(d);
      assert.throws(() => exportPackage(write('bad.json', d), { out: path.join(tmp, 'bad') }), words);
    }
    assert.throws(() => exportPackage(write('junk.json', '{'), { out: tmp }), /not JSON/);
    assert.ok(!fs.existsSync(path.join(tmp, 'bad')), 'a refused package writes nothing');
    const file = write('good.json', good()), out = path.join(tmp, 'out');
    assert.ok(fs.readFileSync(exportPackage(file, { out }).path).equals(fs.readFileSync(file)), 'same bytes');
    assert.throws(() => exportPackage(file, { out }), /already exists/);
    const market = [process.env.VCF_MARKET_DIR, path.join(REPO_ROOT, '..', 'Vibe-Rounds---Marketplace')].find(d => d && fs.existsSync(path.join(d, 'scripts', 'check-governance.js')));
    if (market) marketCheck(market, file, tmp);
    else console.log('no Marketplace folder found: the Marketplace check is skipped (set VCF_MARKET_DIR)');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log('package-v2 selftest OK');
}

module.exports = { checkPackage, exportPackage, PackageError };
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--selftest') selftest();
  else {
    const at = args.indexOf('--out');
    const out = at >= 0 && args[at + 1] ? path.resolve(args.splice(at, 2)[1]) : undefined;
    if (args.length !== 1) { console.error('usage: node src/release/package-v2.js FILE [--out DIR]'); process.exit(2); }
    try { console.log('exported ' + exportPackage(args[0], out ? { out } : {}).path + '\nNot published.'); }
    catch (e) { console.error(e.message); process.exit(1); }
  }
}

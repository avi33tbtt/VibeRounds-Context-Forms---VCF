'use strict';
// Checks vendor/PROVENANCE.json against the files on disk.   node scripts/verify-vendor.js --selftest
// 1. every vendored file exists, and its sha256 and size match the record;
// 2. removing the header gives back exactly the source bytes (sourceSha256);
// 3. no file in vendor/ is missing from the record;
// 4. the vendored modules load and work.
// Adapted from VibeRounds-Clinical-Connectome-VCC-FHIR vendor/verify.js (commit f8448fcbd193cc2959c390944b6f0dc813c1cebf).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const FORMAT = 'vcf/vendor-provenance/1';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p) : [p];
  });
}

// Returns a list of problems (empty = fine).
function check(rootDir = ROOT) {
  const problems = [];
  const provPath = path.join(rootDir, 'vendor', 'PROVENANCE.json');
  if (!fs.existsSync(provPath)) return ['vendor/PROVENANCE.json is missing'];
  let prov;
  try { prov = JSON.parse(fs.readFileSync(provPath, 'utf8')); } catch (e) { return ['PROVENANCE.json is not valid JSON: ' + e.message]; }
  if (prov.format !== FORMAT) problems.push('unknown PROVENANCE format: ' + prov.format);
  const endMark = prov.headerEnd + '\n';
  const known = new Set();
  for (const f of prov.files || []) {
    const p = path.join(rootDir, f.path);
    known.add(p);
    if (!fs.existsSync(p)) { problems.push('missing file: ' + f.path); continue; }
    const body = fs.readFileSync(p);
    if (sha(body) !== f.vendoredSha256) problems.push('vendored sha256 differs (file was edited?): ' + f.path);
    if (body.length !== f.bytes) problems.push('size differs: ' + f.path);
    const text = body.toString('utf8'), at = text.indexOf(endMark);
    if (at < 0) { problems.push('header end marker not found: ' + f.path); continue; }
    const src = body.subarray(Buffer.byteLength(text.slice(0, at + endMark.length)));
    if (sha(src) !== f.sourceSha256) problems.push('source bytes after header do not match sourceSha256: ' + f.path);
    if (!/^[0-9a-f]{40}$/.test(f.commit || '')) problems.push('commit is not a 40-char hash: ' + f.path);
  }
  for (const p of listFiles(path.join(rootDir, 'vendor'))) {
    const rel = path.relative(rootDir, p).split(path.sep).join('/');
    if (rel === 'vendor/PROVENANCE.json' || rel.endsWith('/.gitkeep')) continue;
    if (!known.has(p)) problems.push('file in vendor/ is not in PROVENANCE.json: ' + rel);
  }
  return problems;
}

function selftest() {
  const assert = require('assert');
  const os = require('os');

  // 1. the real repo is clean
  assert.deepStrictEqual(check(), [], 'real vendor/ must verify');

  // 2. the vendored module loads and does what it claims
  const prov = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'PROVENANCE.json'), 'utf8'));
  assert.ok(prov.files.length >= 1);
  const importCore = require('../vendor/case-app/import-core.js');
  const bundle = JSON.stringify({ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Patient', id: 'p1' } }] });
  assert.strictEqual(importCore.parseJsonText(bundle, 'x.json').count, 1);
  assert.strictEqual(importCore.toEntries(JSON.parse(bundle)).length, 1);
  assert.strictEqual(importCore.toEntries({ resourceType: 'Patient', id: 'p2' }).length, 1, 'single resource accepted');
  assert.throws(() => importCore.parseJsonText('', 'x.json'), /empty/);

  // 2b. the vendored connectome modules (S5.09d1) load together and read a slice-shaped input
  const slice = require('../vendor/vcc/slice.js'), { match } = require('../vendor/vcc/matcher.js');
  assert.strictEqual(slice.validateSlice({}).ok, false);
  const el = id => ({ kind: 'element', id }), codes = (element, system, code) => ({ element, codes: [{ system, code }] });
  const merged = { relations: [{ id: 'r', relationType: 'signals', from: el('a'), to: el('b'), reviewStatus: 'draft', when: { not: { op: 'recency', concept: 'http://loinc.org|4548-4', state: 'within', days: 90 } } }],
    concepts: [codes('a', 'http://snomed.info/sct', '44054006'), codes('b', 'http://loinc.org', '4548-4')] };
  const items = [{ type: 'Condition', concepts: ['http://snomed.info/sct|44054006'] }, { type: 'Observation', concepts: ['http://loinc.org|4548-4'], date: '2026-01-01' }];
  assert.deepStrictEqual(match(merged, items, { demo: true, asOf: '2026-12-10' }).results.map(x => x.target), ['element:b']);
  assert.strictEqual(match(merged, items, { demo: true, asOf: '2026-02-01' }).suppressed.length, 1);

  // 3. tampering is caught (work on a temp copy)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-vendor-'));
  const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };
  const fresh = () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of prov.files) copy(path.join(ROOT, f.path), path.join(tmp, f.path));
    copy(path.join(ROOT, 'vendor/PROVENANCE.json'), path.join(tmp, 'vendor/PROVENANCE.json'));
  };
  const target = path.join(tmp, prov.files[0].path);

  fresh();
  assert.deepStrictEqual(check(tmp), [], 'temp copy starts clean');

  fresh(); fs.appendFileSync(target, '\n// edited\n');
  assert.ok(check(tmp).some(p => p.includes('was edited')), 'edit must be caught');

  fresh(); fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace('Source commit:', 'Source commit (changed):'));
  assert.ok(check(tmp).length > 0, 'header change must be caught');

  fresh(); fs.unlinkSync(target);
  assert.ok(check(tmp).some(p => p.startsWith('missing file')), 'missing file must be caught');

  fresh(); fs.writeFileSync(path.join(tmp, 'vendor', 'stray.js'), '// stray\n');
  assert.ok(check(tmp).some(p => p.includes('not in PROVENANCE')), 'stray file must be caught');

  fresh(); fs.rmSync(path.join(tmp, 'vendor', 'PROVENANCE.json'));
  assert.ok(check(tmp).some(p => p.includes('PROVENANCE.json is missing')), 'missing record must be caught');

  fresh(); {
    const pj = path.join(tmp, 'vendor', 'PROVENANCE.json'), j = JSON.parse(fs.readFileSync(pj, 'utf8'));
    j.files[0].commit = 'abc'; fs.writeFileSync(pj, JSON.stringify(j));
    assert.ok(check(tmp).some(p => p.includes('40-char')), 'bad commit hash must be caught');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('scripts/verify-vendor.js selftest: ok');
}

if (require.main === module && process.argv.includes('--selftest')) selftest();
module.exports = { check, selftest };

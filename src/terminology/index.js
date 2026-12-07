'use strict';
// VCF terminology (T-020): lookup and text search over DEMO subsets, plus a loader for your own licensed SNOMED CT RF2.
//   lookup(system, code)            -> { system, code, display, version, status } | null   (also lookup("system|code"))
//   search(text, { system?, limit? }) -> [concept]   ranked: exact display/synonym, prefix, word match, substring
//   loadSnomedRf2(dir)              -> a catalog with the same lookup/search; throws TerminologyError with a clear reason
//   demo()                          -> the built-in catalog (frozen)
// Systems: SNOMED CT, LOINC, RxNorm. ICD-10 is not supported (F-023): a diagnosis is a SNOMED CT concept.
// Every returned concept has { system, version }. Demo concepts are status "unverified" (see demo-subset.json "note").
// No SNOMED CT release is ever committed; the licensed path is read from disk only (see NOTICE.md).
// Self-test:  node src/terminology/index.js --selftest
const fs = require('fs');
const path = require('path');
const S = require('../forms/schema.js');

class TerminologyError extends Error {
  constructor(code, message) { super(message); this.name = 'TerminologyError'; this.code = code; }
}

const SYSTEM_URIS = Object.values(S.SYSTEMS);
const norm = s => String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function checkSystem(system) {
  if (!SYSTEM_URIS.includes(system)) {
    const icd = typeof system === 'string' && /icd/i.test(system);
    throw new TerminologyError('unknown-system', `unknown code system ${JSON.stringify(system)}; supported: ${SYSTEM_URIS.join(', ')}` + (icd ? ' (ICD-10 is not supported: diagnoses use SNOMED CT, decision F-023)' : ''));
  }
}

// A catalog is built from plain concept records { system, code, display, synonyms?, version, status }.
function makeCatalog(records, label) {
  const byId = new Map();
  const items = [];
  for (const r of records) {
    const id = `${r.system}|${r.code}`;
    if (byId.has(id)) continue;
    const concept = { system: r.system, code: r.code, display: r.display, version: r.version, status: r.status };
    const entry = { concept, terms: [r.display, ...(r.synonyms || [])].map(norm).filter(Boolean), displayNorm: norm(r.display) };
    byId.set(id, entry); items.push(entry);
  }
  const out = c => ({ ...c });
  function lookup(a, b) {
    let system = a, code = b;
    if (b === undefined) { const p = S.parseConceptId(a); if (!p) { if (typeof a === 'string' && a.includes('|')) checkSystem(a.slice(0, a.indexOf('|'))); return null; } system = p.system; code = p.code; }
    checkSystem(system);
    const e = byId.get(`${system}|${code}`);
    return e ? out(e.concept) : null;
  }
  function search(text, opts = {}) {
    const q = norm(text || '');
    if (!q) return [];
    if (opts.system !== undefined) checkSystem(opts.system);
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20;
    const qWords = q.split(' ');
    const scored = [];
    for (const e of items) {
      if (opts.system && e.concept.system !== opts.system) continue;
      let best = 0;
      for (const t of e.terms) {
        let s = 0;
        if (t === q) s = 100;
        else if (t.startsWith(q)) s = 80;
        else if (qWords.every(w => t.split(' ').some(tw => tw.startsWith(w)))) s = 60;
        else if (t.includes(q)) s = 40;
        if (s > best) best = s;
      }
      if (e.concept.code === String(text).trim()) best = Math.max(best, 100);
      if (best) scored.push({ e, score: best });
    }
    scored.sort((x, y) => y.score - x.score || x.e.displayNorm.localeCompare(y.e.displayNorm) || x.e.concept.code.localeCompare(y.e.concept.code));
    return scored.slice(0, limit).map(s => out(s.e.concept));
  }
  return { label, size: items.length, lookup, search, all: () => items.map(e => out(e.concept)) };
}

// ---- demo catalog ---------------------------------------------------------------------------------------------------
let demoCatalog = null;
function demo() {
  if (demoCatalog) return demoCatalog;
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, 'demo-subset.json'), 'utf8'));
  if (file.format !== 'vcf/terminology-demo/1') throw new TerminologyError('bad-demo-file', 'demo-subset.json has an unknown format');
  demoCatalog = makeCatalog(file.concepts.map(c => ({ ...c, version: file.version, status: 'unverified' })), 'demo-subset');
  return demoCatalog;
}

// ---- licensed SNOMED CT RF2 loader ------------------------------------------------------------------------------------
const FSN = '900000000000003001', SYNONYM = '900000000000013009';
function findFile(dir, prefix) {
  const hits = [];
  (function walk(d, depth) {
    for (const n of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, n.name);
      if (n.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (n.isFile() && n.name.startsWith(prefix) && n.name.endsWith('.txt')) hits.push(p);
    }
  })(dir, 0);
  return hits.sort().pop() || null;
}
function loadSnomedRf2(dir) {
  if (typeof dir !== 'string' || !dir) throw new TerminologyError('rf2-path-missing', 'no RF2 path given: pass the folder of your own licensed SNOMED CT release (it is never committed; terminology/licensed/ is git-ignored)');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new TerminologyError('rf2-path-missing', `RF2 folder not found: ${dir}. Supply your own licensed SNOMED CT release; VCF does not ship one.`);
  const conceptFile = findFile(dir, 'sct2_Concept_'), descFile = findFile(dir, 'sct2_Description_');
  if (!conceptFile || !descFile) throw new TerminologyError('rf2-files-missing', `no sct2_Concept_*.txt / sct2_Description_*.txt (Snapshot) files under ${dir}`);
  const date = (conceptFile.match(/(\d{8})\.txt$/) || [])[1];
  const version = date ? `rf2-${date}` : 'rf2-unknown';
  const rows = f => fs.readFileSync(f, 'utf8').split(/\r?\n/).slice(1).filter(Boolean).map(l => l.split('\t'));
  const active = new Set();
  for (const r of rows(conceptFile)) if (r[2] === '1') active.add(r[0]);
  const byConcept = new Map();
  for (const r of rows(descFile)) {
    if (r[2] !== '1' || !active.has(r[4])) continue;
    const e = byConcept.get(r[4]) || { fsn: null, syn: [] };
    if (r[6] === FSN) e.fsn = r[7]; else if (r[6] === SYNONYM) e.syn.push(r[7]);
    byConcept.set(r[4], e);
  }
  const records = [];
  for (const [code, e] of byConcept) {
    const display = e.syn[0] || (e.fsn ? e.fsn.replace(/\s*\([^)]*\)$/, '') : null);
    if (!display) continue;
    records.push({ system: S.SYSTEMS.snomed, code, display, synonyms: [...e.syn.slice(1), ...(e.fsn ? [e.fsn] : [])], version, status: 'verified' });
  }
  if (!records.length) throw new TerminologyError('rf2-empty', `no active concepts with descriptions found under ${dir}`);
  return makeCatalog(records, `snomed-rf2:${version}`);
}

module.exports = { lookup: (...a) => demo().lookup(...a), search: (...a) => demo().search(...a), demo, loadSnomedRf2, makeCatalog, TerminologyError };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const os = require('os');
  const T = module.exports;
  const d = T.demo();

  // 1. every demo concept returns {system, version}, is a valid vcf/concept/1, and is unverified
  assert.strictEqual(d.size, 10);
  for (const c of d.all()) {
    assert.ok(c.system && c.version, 'system+version ' + c.code);
    assert.deepStrictEqual(S.validateConcept({ format: S.FORMATS.concept, ...c }).errors, [], 'valid concept ' + c.code);
    assert.strictEqual(c.status, 'unverified');
  }

  // 2. the required first demonstrators resolve with exact system and code
  const must = [
    [S.SYSTEMS.snomed, '386661006', 'Fever'], [S.SYSTEMS.snomed, '44054006', 'Diabetes mellitus type 2'], [S.SYSTEMS.snomed, '38341003', 'Hypertensive disorder'],
    [S.SYSTEMS.loinc, '8310-5', 'Body temperature'], [S.SYSTEMS.loinc, '4548-4', 'Hemoglobin A1c/Hemoglobin.total in Blood'],
    [S.SYSTEMS.loinc, '85354-9', 'Blood pressure panel with all children optional'], [S.SYSTEMS.loinc, '8480-6', 'Systolic blood pressure'], [S.SYSTEMS.loinc, '8462-4', 'Diastolic blood pressure']
  ];
  for (const [sys, code, display] of must) {
    const c = T.lookup(sys, code);
    assert.ok(c, 'found ' + code); assert.strictEqual(c.display, display); assert.strictEqual(c.version, 'demo-subset');
    assert.deepStrictEqual(T.lookup(`${sys}|${code}`), c, 'id form equals pair form');
  }

  // 3. misses and bad systems
  assert.strictEqual(T.lookup(S.SYSTEMS.snomed, '000'), null);
  assert.strictEqual(T.lookup('nonsense'), null);
  assert.throws(() => T.lookup('http://hl7.org/fhir/sid/icd-10', 'E11'), e => e.code === 'unknown-system' && /F-023/.test(e.message));
  assert.throws(() => T.lookup('http://hl7.org/fhir/sid/icd-10|E11'), e => e.code === 'unknown-system');
  assert.throws(() => T.search('fever', { system: 'http://example.org' }), e => e.code === 'unknown-system');

  // 4. search: synonyms, prefix, code, system filter, limit, ranking, empty
  assert.strictEqual(T.search('fever')[0].code, '386661006');
  assert.strictEqual(T.search('pyrexia')[0].code, '386661006');
  assert.strictEqual(T.search('type 2 diabetes')[0].code, '44054006');
  assert.strictEqual(T.search('HbA1c')[0].code, '4548-4');
  assert.strictEqual(T.search('high blood pressure')[0].code, '38341003');
  assert.strictEqual(T.search('systol')[0].code, '8480-6');
  assert.strictEqual(T.search('8462-4')[0].display, 'Diastolic blood pressure');
  assert.ok(T.search('blood pressure', { system: S.SYSTEMS.loinc }).every(c => c.system === S.SYSTEMS.loinc));
  assert.strictEqual(T.search('blood pressure', { system: S.SYSTEMS.loinc })[0].code, '85354-9', 'exact synonym ranks first');
  assert.strictEqual(T.search('blood pressure', { limit: 1 }).length, 1);
  assert.deepStrictEqual(T.search(''), []); assert.deepStrictEqual(T.search('zzzz-none'), []);
  assert.deepStrictEqual(T.search('FEVER'), T.search('fever'), 'case-insensitive');
  assert.strictEqual(T.search('diabetes', { system: S.SYSTEMS.rxnorm }).length, 0);
  assert.ok(T.search('metformin', { system: S.SYSTEMS.rxnorm }).length === 1);

  // 5. returned objects are copies: mutating them never changes the catalog
  const a = T.lookup(S.SYSTEMS.snomed, '386661006'); a.display = 'changed';
  assert.strictEqual(T.lookup(S.SYSTEMS.snomed, '386661006').display, 'Fever');

  // 6. licensed RF2 loader: clear errors, and a tiny synthetic RF2 folder loads
  assert.throws(() => T.loadSnomedRf2(), e => e.code === 'rf2-path-missing');
  assert.throws(() => T.loadSnomedRf2('/no/such/folder'), e => e.code === 'rf2-path-missing' && /licensed/.test(e.message));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-rf2-'));
  try {
    assert.throws(() => T.loadSnomedRf2(tmp), e => e.code === 'rf2-files-missing');
    const snap = path.join(tmp, 'Snapshot', 'Terminology'); fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'sct2_Concept_Snapshot_INT_20990101.txt'),
      'id\teffectiveTime\tactive\tmoduleId\tdefinitionStatusId\n1000001\t20990101\t1\t0\t0\n1000002\t20990101\t0\t0\t0\n');
    fs.writeFileSync(path.join(snap, 'sct2_Description_Snapshot-en_INT_20990101.txt'),
      'id\teffectiveTime\tactive\tmoduleId\tconceptId\tlanguageCode\ttypeId\tterm\tcaseSignificanceId\n' +
      `1\t20990101\t1\t0\t1000001\ten\t${FSN}\tSynthetic widget (finding)\t0\n` +
      `2\t20990101\t1\t0\t1000001\ten\t${SYNONYM}\tSynthetic widget\t0\n` +
      `3\t20990101\t1\t0\t1000002\ten\t${SYNONYM}\tInactive thing\t0\n`);
    const rf2 = T.loadSnomedRf2(tmp);
    assert.strictEqual(rf2.size, 1);
    const w = rf2.lookup(S.SYSTEMS.snomed, '1000001');
    assert.deepStrictEqual(w, { system: S.SYSTEMS.snomed, code: '1000001', display: 'Synthetic widget', version: 'rf2-20990101', status: 'verified' });
    assert.strictEqual(rf2.lookup(S.SYSTEMS.snomed, '1000002'), null, 'inactive concept is skipped');
    assert.strictEqual(rf2.search('widget finding')[0].code, '1000001');
    fs.writeFileSync(path.join(snap, 'sct2_Concept_Snapshot_INT_20990101.txt'), 'id\teffectiveTime\tactive\tmoduleId\tdefinitionStatusId\n');
    assert.throws(() => T.loadSnomedRf2(tmp), e => e.code === 'rf2-empty');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  console.log('terminology selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

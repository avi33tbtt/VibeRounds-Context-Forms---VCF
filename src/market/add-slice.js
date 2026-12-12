'use strict';
// S5.16c2: installs a Marketplace relation set so VCF can read it: verifies the set and the encyclopedia elements it names,
// converts it (to-slice.js), writes the slice into the slices folder and lists it there. PROTOTYPE. Synthetic data only.
//   installRelation({ marketDir, dir, slicesDir }, { kind, id, version }, { at }) -> record (as install.js)
// S5.13b: a `signals` relation from an element to a pathway needs the pathway in the Marketplace's own <marketDir>/index.json (type pathway, checksum
// verified); its version is the entry's, its name is its id (the entry has no name and none is invented). A missing or altered pathway refuses the whole install.
// S5.12b2: the pathway may also be an encyclopedia trajectory-definition (<marketDir>/encyclopedia/index.json; exact version when the relation names one); its name is the definition's name.
// Element checksums come from <marketDir>/encyclopedia/index.json (elements are not on the install list).
// Everything is checked before anything is written. NOT activated: the set's relation ids are taken off "activated"
// (also after an update), except those another listed slice already provides.
// S5.12c2d: each `analytics-spec` a set's signals end at is pinned too (record key `specs`), see pinnedSpecs.
// S5.12d4: each `module` (Cohort disease module) end is pinned too (record key `modules`), see pinnedModules.
// S12.09b: the steps of each pinned pathway (`stages` of a pathway file, `steps` of a trajectory) are written beside the slice, see src/slices/pathway-steps.js.
// Throws MarketError: as install.js and to-slice.js, plus no-pathway, ambiguous-pathway, no-spec, ambiguous-spec, bad-spec, no-module, ambiguous-module, bad-module, ambiguous-element, bad-slice-list, slice-exists, slice-conflict.
// Self-test:  node src/market/add-slice.js --selftest
const fs = require('fs');
const path = require('path');
const M = require('./install');
const { relationSetToSlice } = require('./to-slice');
const { INSTALLED } = require('../slices/source');
const PS = require('../slices/pathway-steps');
const { validateSlice, mergeSlices } = require('../../vendor/vcc/slice');

const fail = (code, message) => { throw new M.MarketError(code, message); };
const parse = (bytes, code, message) => { try { return JSON.parse(bytes); } catch (e) { return fail(code, message); } };
const readOr = (file, missing) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return missing; throw e; } };

function pinnedElements(marketDir, set) {
  const ends = Array.isArray(set && set.relations) ? set.relations.filter(r => r && r.from && r.to && (r.to.kind === 'element' || ((r.to.kind === 'pathway' || r.to.kind === 'analytics-spec' || r.to.kind === 'module') && r.relationType === 'signals')) && r.from.kind === 'element') : [];
  const ids = [...new Set(ends.flatMap(r => [r.from, r.to]).filter(e => e.kind === 'element').map(e => e.id))].sort();
  const index = parse(readOr(path.join(marketDir, 'encyclopedia', 'index.json'), ''), 'bad-list', 'the Marketplace encyclopedia index is missing or not JSON');
  if (!index || !Array.isArray(index.entries)) fail('bad-list', 'the Marketplace encyclopedia index has an unknown format');
  return ids.map(id => {
    const found = index.entries.filter(e => e && e.type === 'encyclopedia-element' && e.id === id);
    if (!found.length) fail('no-element', `element ${id} is not in the Marketplace encyclopedia; nothing installed`);
    if (found.length > 1) fail('ambiguous-element', `element ${id} is listed more than once and the set names no version; nothing installed`);
    const bytes = M.verifiedBytes(marketDir, found[0]);
    const doc = parse(bytes, 'bad-element', `element ${id} is not JSON`);
    const hash = String(found[0].checksum).slice(7);
    return { id, doc, bytes, pin: { id, version: doc.version, checksum: found[0].checksum, copy: `encyclopedia-element/${path.basename(id)}.${hash}.json` } };
  });
}

function pinnedPathways(marketDir, set) {
  const ends = (Array.isArray(set && set.relations) ? set.relations : []).filter(r => r && r.from && r.to && r.from.kind === 'element' && r.to.kind === 'pathway' && r.relationType === 'signals').map(r => r.to);
  const ids = [...new Set(ends.map(e => e.id))].sort();
  if (!ids.length) return [];
  const versionOf = id => { const v = [...new Set(ends.filter(e => e.id === id && e.version).map(e => e.version))]; return v.length === 1 ? v[0] : null; };
  const load = (file, what) => {
    const index = parse(readOr(file, ''), 'bad-list', `the Marketplace ${what} is missing or not JSON`);
    if (!index || !Array.isArray(index.entries)) fail('bad-list', `the Marketplace ${what} has an unknown format`);
    return index.entries;
  };
  const own = () => load(path.join(marketDir, 'index.json'), 'index');
  const encyclopedia = () => load(path.join(marketDir, 'encyclopedia', 'index.json'), 'encyclopedia index');
  return ids.map(id => {
    // S5.12b2: a pathway is a `pathway` entry of the Marketplace index.json, or else an encyclopedia `trajectory-definition` (exact version when the relation names one).
    let found = null, kind = 'pathway', ownEntries = null, ownError = null;
    try { ownEntries = own(); } catch (e) { if (e.code !== 'bad-list') throw e; ownError = e; }
    const list = ownEntries ? ownEntries.filter(e => e && e.type === 'pathway' && e.id === id) : [];
    if (list.length > 1) fail('ambiguous-pathway', `pathway ${id} is listed more than once and the set names no version; nothing installed`);
    if (list.length) found = list[0];
    else {
      let tr = null;
      try { tr = encyclopedia().filter(e => e && e.type === 'trajectory-definition' && e.id === id && (!versionOf(id) || e.version === versionOf(id))); } catch (e) { if (e.code !== 'bad-list') throw e; }
      if (tr && tr.length > 1) fail('ambiguous-pathway', `pathway ${id} is listed more than once and the set names no version; nothing installed`);
      if (tr && tr.length) { found = tr[0]; kind = 'trajectory-definition'; }
    }
    if (!found && ownError) throw ownError;
    if (!found) fail('no-pathway', `pathway ${id} is not in the Marketplace index; nothing installed`);
    const bytes = M.verifiedBytes(marketDir, found);
    let name = id, doc = null;
    if (kind === 'trajectory-definition') { doc = parse(bytes, 'bad-pathway', `trajectory ${id} is not JSON`); if (doc && typeof doc.name === 'string' && doc.name) name = doc.name; }
    else { try { doc = JSON.parse(bytes); } catch (e) { doc = null; } }   // S12.09b: a pathway file that is not JSON still installs; it has no steps
    let steps = null;
    try { steps = PS.stepsOf(doc); } catch (e) { fail('bad-pathway', `pathway ${id}: ${e.message}; nothing installed`); }   // S12.10d1: a bad step code
    return { id, version: found.version, name, steps, pin: { id, version: found.version, checksum: found.checksum, ...(kind === 'pathway' ? {} : { kind }) } };
  });
}

// S5.12c2d: an `analytics-spec` end of a `signals` relation is an encyclopedia entry (<marketDir>/encyclopedia/index.json, type analytics-spec), checksum verified;
// exact version when the relation names one; its name is the spec's own name (the file's `name`, else its id). Nothing is invented.
function pinnedSpecs(marketDir, set) {
  const ends = (Array.isArray(set && set.relations) ? set.relations : []).filter(r => r && r.from && r.to && r.from.kind === 'element' && r.to.kind === 'analytics-spec' && r.relationType === 'signals').map(r => r.to);
  const ids = [...new Set(ends.map(e => e.id))].sort();
  if (!ids.length) return [];
  const versionOf = id => { const v = [...new Set(ends.filter(e => e.id === id && e.version).map(e => e.version))]; return v.length === 1 ? v[0] : null; };
  const index = parse(readOr(path.join(marketDir, 'encyclopedia', 'index.json'), ''), 'bad-list', 'the Marketplace encyclopedia index is missing or not JSON');
  if (!index || !Array.isArray(index.entries)) fail('bad-list', 'the Marketplace encyclopedia index has an unknown format');
  return ids.map(id => {
    const found = index.entries.filter(e => e && e.type === 'analytics-spec' && e.id === id && (!versionOf(id) || e.version === versionOf(id)));
    if (!found.length) fail('no-spec', `analytics-spec ${id} is not in the Marketplace encyclopedia; nothing installed`);
    if (found.length > 1) fail('ambiguous-spec', `analytics-spec ${id} is listed more than once and the set names no version; nothing installed`);
    const bytes = M.verifiedBytes(marketDir, found[0]);
    const doc = parse(bytes, 'bad-spec', `analytics-spec ${id} is not JSON`);
    const name = doc && typeof doc.name === 'string' && doc.name ? doc.name : id;
    return { id, version: found[0].version, name, pin: { id, version: found[0].version, checksum: found[0].checksum } };
  });
}

// S5.12d4: a `module` end of a `signals` relation is a `disease-module` entry of the Marketplace's own <marketDir>/install-list.json (not of index.json),
// checksum of its file verified; exact version when the relation names one; its name is the module file's `title` (else the entry's title, else its id).
// The entry need not list `vcf` in `fits`: VCF only names the module, it never installs or runs it.
function pinnedModules(marketDir, set) {
  const ends = (Array.isArray(set && set.relations) ? set.relations : []).filter(r => r && r.from && r.to && r.from.kind === 'element' && r.to.kind === 'module' && r.relationType === 'signals').map(r => r.to);
  const ids = [...new Set(ends.map(e => e.id))].sort();
  if (!ids.length) return [];
  const versionOf = id => { const v = [...new Set(ends.filter(e => e.id === id && e.version).map(e => e.version))]; return v.length === 1 ? v[0] : null; };
  const list = parse(readOr(path.join(marketDir, 'install-list.json'), ''), 'bad-list', 'the Marketplace install list is missing or not JSON');
  if (!list || !Array.isArray(list.entries)) fail('bad-list', 'the Marketplace install list has an unknown format');
  return ids.map(id => {
    const found = list.entries.filter(e => e && e.kind === 'disease-module' && e.id === id && (!versionOf(id) || e.version === versionOf(id)));
    if (!found.length) fail('no-module', `module ${id} is not in the Marketplace install list; nothing installed`);
    if (found.length > 1) fail('ambiguous-module', `module ${id} is listed more than once and the set names no version; nothing installed`);
    const bytes = M.verifiedBytes(marketDir, found[0]);
    const doc = parse(bytes, 'bad-module', `module ${id} is not JSON`);
    const name = doc && typeof doc.title === 'string' && doc.title ? doc.title : (typeof found[0].title === 'string' && found[0].title ? found[0].title : id);
    return { id, version: found[0].version, name, pin: { id, version: found[0].version, checksum: found[0].checksum } };
  });
}

// What the slices folder would become; reads only.
function planSlices(slicesDir, slice, ours) {
  const damaged = 'the slices installed.json is damaged; nothing installed';
  const listText = readOr(path.join(slicesDir, 'installed.json'), null);
  const list = listText === null ? { format: INSTALLED, slices: [] } : parse(listText, 'bad-slice-list', damaged);
  const strings = a => Array.isArray(a) && a.every(x => typeof x === 'string');
  if (!list || list.format !== INSTALLED || !strings(list.slices) || (list.activated !== undefined && !strings(list.activated))) fail('bad-slice-list', damaged);
  const name = `${slice.id}.json`, text = JSON.stringify(slice, null, 2) + '\n';
  let old = null;
  const others = [];
  for (const file of fs.existsSync(slicesDir) ? fs.readdirSync(slicesDir).filter(n => n.endsWith('.slice.json')).sort() : []) {
    let s = null;
    try { s = JSON.parse(fs.readFileSync(path.join(slicesDir, file), 'utf8')); } catch (e) { /* the reader reports it */ }
    if (file === name) {
      old = s;
      if (!ours && !(s && s.checksum === slice.checksum)) fail('slice-exists', `${name} is already there and was not installed from the Marketplace; nothing installed`);
    } else if (s && s.id === slice.id) fail('slice-exists', `another file already holds ${slice.id}; nothing installed`);
    else if (s && list.slices.includes(s.id) && validateSlice(s).ok) others.push(s);
  }
  if (mergeSlices([...others, slice]).conflicts.length > mergeSlices(others).conflicts.length) fail('slice-conflict', 'the set differs from a relation or code already installed; nothing installed');
  const unchanged = Boolean(list.slices.includes(slice.id) && old && old.checksum === slice.checksum && validateSlice(old).ok);
  const kept = new Set(others.flatMap(s => s.relations.map(r => r.id)));
  const drop = new Set([...slice.relations, ...(old && Array.isArray(old.relations) ? old.relations : [])].map(r => r.id).filter(id => !kept.has(id)));
  const next = { ...list, slices: [...new Set([...list.slices, slice.id])], activated: (list.activated || []).filter(id => !drop.has(id)) };
  return { name, text, list: JSON.stringify(next, null, 2) + '\n', unchanged };
}

function installRelation({ marketDir, dir, slicesDir }, pick = {}, { at } = {}) {
  const record = M.loadRecord(dir);
  const item = M.offered(marketDir).find(x => x.kind === pick.kind && x.id === pick.id && x.version === pick.version);
  if (!item || item.kind !== 'relation') return M.install({ marketDir, dir }, pick, { at });   // refuses: not-offered or not-installable
  const set = parse(M.verifiedBytes(marketDir, item), 'bad-set', 'the relation set is not JSON');
  const elements = pinnedElements(marketDir, set);
  const pathways = pinnedPathways(marketDir, set);
  const specs = pinnedSpecs(marketDir, set);
  const modules = pinnedModules(marketDir, set);
  const { slice, leftOut } = relationSetToSlice(set, Object.fromEntries(elements.map(e => [e.id, e.doc])), Object.fromEntries(pathways.map(p => [p.id, { version: p.version, name: p.name }])), Object.fromEntries(specs.map(x => [x.id, { version: x.version, name: x.name }])), Object.fromEntries(modules.map(x => [x.id, { version: x.version, name: x.name }])));
  if (set.id !== item.id) fail('bad-set', 'the relation set has another id than the install list says; nothing installed');
  const plan = planSlices(slicesDir, slice, record.items.some(x => x.slice === slice.id));
  // all checks passed; the list goes first, so a changed slice is never read with an old activation
  for (const e of elements) M.write(path.join(dir, e.pin.copy), e.bytes);
  if (!plan.unchanged) {
    M.write(path.join(slicesDir, 'installed.json'), plan.list);
    M.write(path.join(slicesDir, plan.name), plan.text);
  }
  // S12.09b: the steps of each pinned pathway go beside the slice (none: a stale file of an earlier install is removed)
  if (pathways.length) M.write(path.join(slicesDir, PS.sidecarName(slice.id)), PS.buildSidecar(slice.id, pathways));
  else fs.rmSync(path.join(slicesDir, PS.sidecarName(slice.id)), { force: true });
  return M.install({ marketDir, dir }, pick, { at, extra: { slice: slice.id, elements: elements.map(e => e.pin), ...(pathways.length ? { pathways: pathways.map(p => p.pin) } : {}), ...(specs.length ? { specs: specs.map(x => x.pin) } : {}), ...(modules.length ? { modules: modules.map(x => x.pin) } : {}), leftOut } });
}

module.exports = { installRelation };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const os = require('os');
  const crypto = require('crypto');
  const { loadSlices } = require('../slices/source');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-addslice-'));
  const o = { marketDir: path.join(tmp, 'market'), dir: path.join(tmp, 'installed'), slicesDir: path.join(tmp, 'slices') };
  const sum = t => `sha256:${crypto.createHash('sha256').update(t).digest('hex')}`;
  const put = (f, t) => M.write(path.join(o.marketDir, f), t);
  const el = (id, system, code) => JSON.stringify({ format: 'vibe-encyclopedia-element/1', id, version: '0.1.0', name: id, anchor: { codes: [{ system, code, version: 'demo-1' }] } });
  const docs = { 'core.fever': el('core.fever', 'http://snomed.info/sct', '386661006'), 'core.body-temperature': el('core.body-temperature', 'http://loinc.org', '8310-5') };
  const rel = { id: 'fever-signals-body-temperature', relationType: 'signals', from: { kind: 'element', id: 'core.fever' }, to: { kind: 'element', id: 'core.body-temperature' },
    rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' };
  const entry = id => ({ id, type: 'encyclopedia-element', version: '0.1.0', path: `${id}.json`, checksum: sum(docs[id]) });
  const index = entries => put('encyclopedia/index.json', JSON.stringify({ entries }));
  const setOf = (id, relations) => ({ format: 'vibe-encyclopedia-relation-set/1', id, version: '0.1.0', status: 'draft', relations });
  const publish = relations => {
    const body = JSON.stringify(setOf('a.set', relations));
    put('set.json', body);
    put('install-list.json', JSON.stringify({ format: 'vibe-market-install-list/1', entries: [{ id: 'a.set', kind: 'relation', version: '0.1.0', status: 'draft', checksum: sum(body), path: 'set.json', fits: ['vcf'] }] }));
  };
  const go = () => installRelation(o, { kind: 'relation', id: 'a.set', version: '0.1.0' }, { at: '2026-12-11T00:00:00Z' });
  const listFile = path.join(o.slicesDir, 'installed.json'), list = () => JSON.parse(fs.readFileSync(listFile, 'utf8'));
  const sliceFile = path.join(o.slicesDir, 'a.set.slice.json');
  const nothing = () => assert.ok(!fs.existsSync(o.dir) && !fs.existsSync(o.slicesDir), 'nothing written');
  try {
    publish([rel]);
    for (const [id, t] of Object.entries(docs)) put(`${id}.json`, t);
    index(Object.keys(docs).map(entry));
    put('core.fever.json', docs['core.fever'].replace('386661006', '1'));
    assert.throws(go, { code: 'checksum-mismatch' }, 'an altered element is refused');
    nothing();
    put('core.fever.json', docs['core.fever']);
    index([entry('core.fever')]);
    assert.throws(go, { code: 'no-element' });
    index([...Object.keys(docs).map(entry), entry('core.fever')]);
    assert.throws(go, { code: 'ambiguous-element' });
    nothing();
    index(Object.keys(docs).map(entry));

    const record = go();
    assert.deepStrictEqual([record.items[0].slice, record.items[0].elements.length], ['a.set.slice', 2]);
    assert.deepStrictEqual([list().slices, list().activated], [['a.set.slice'], []]);
    const forms = [{ id: 'body-temperature', contextConcepts: ['http://loinc.org|8310-5'] }];
    const load = () => loadSlices({ dir: o.slicesDir, forms, demo: true });
    assert.strictEqual(load().relationships.length, 0, 'installed is not activated');
    M.write(listFile, JSON.stringify({ ...list(), activated: [rel.id] }));
    assert.strictEqual(load().relationships.length, 1);
    assert.deepStrictEqual(go(), record, 'the same pin again changes nothing');
    assert.deepStrictEqual(list().activated, [rel.id]);
    publish([{ ...rel, rationale: 'Changed.' }]);
    go();
    assert.deepStrictEqual(list().activated, [], 'a changed relation must be activated again');

    // a different relation under the same id in another listed slice: refused, nothing changed
    const mine = fs.readFileSync(sliceFile, 'utf8');
    const other = relationSetToSlice(setOf('b.set', [rel]), Object.fromEntries(Object.entries(docs).map(([id, t]) => [id, JSON.parse(t)]))).slice;
    M.write(path.join(o.slicesDir, 'b.slice.json'), JSON.stringify(other));
    M.write(listFile, JSON.stringify({ ...list(), slices: ['a.set.slice', other.id] }));
    publish([{ ...rel, rationale: 'Third.' }]);
    assert.throws(go, { code: 'slice-conflict' });
    assert.strictEqual(fs.readFileSync(sliceFile, 'utf8'), mine);
    // the same relation already provided and activated elsewhere stays activated
    fs.unlinkSync(sliceFile);
    M.write(listFile, JSON.stringify({ format: INSTALLED, slices: [other.id], activated: [rel.id] }));
    publish([rel]);
    go();
    assert.deepStrictEqual(list().activated, [rel.id]);

    // S5.13b: an element to pathway signal installs when the Marketplace index lists the pathway with a good checksum
    const pw = JSON.stringify({ stages: [{ id: 'documentation', label: 'Documentation', kind: 'report' }] }), pwEntry = { id: 'dm', type: 'pathway', version: '0.1.0', path: 'artefacts/dm/0.1.0.json', checksum: sum(pw), status: 'draft' };
    const prel = { id: 'fever-signals-dm', relationType: 'signals', from: { kind: 'element', id: 'core.fever' }, to: { kind: 'pathway', id: 'dm' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' };
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    publish([rel, prel]);
    assert.throws(go, { code: 'bad-list' }, 'no Marketplace index: refused');
    put('index.json', JSON.stringify({ entries: [] }));
    assert.throws(go, { code: 'no-pathway' }); nothing();
    put('index.json', JSON.stringify({ entries: [pwEntry] }));
    put('artefacts/dm/0.1.0.json', pw + ' ');
    assert.throws(go, { code: 'checksum-mismatch' }, 'an altered pathway is refused'); nothing();
    put('artefacts/dm/0.1.0.json', pw);
    put('index.json', JSON.stringify({ entries: [pwEntry, { ...pwEntry, version: '0.2.0' }] }));
    assert.throws(go, { code: 'ambiguous-pathway' }); nothing();
    put('index.json', JSON.stringify({ entries: [pwEntry] }));
    const withPath = go();
    assert.deepStrictEqual(withPath.items[0].pathways, [{ id: 'dm', version: '0.1.0', checksum: sum(pw) }]);
    assert.deepStrictEqual(withPath.items[0].leftOut, []);
    const sliceIdNow = () => JSON.parse(fs.readFileSync(sliceFile, 'utf8')).id, stepsNow = () => { const r = PS.readSidecar(o.slicesDir, sliceIdNow()); return [r.problem, [...r.steps.entries()]]; };
    assert.deepStrictEqual(stepsNow(), [null, [['dm@0.1.0', [{ id: 'documentation', label: 'Documentation' }]]]], 'S12.09b: the steps of the pinned pathway are written beside the slice');
    const got = JSON.parse(fs.readFileSync(sliceFile, 'utf8'));
    assert.deepStrictEqual(got.nodes.filter(n => n.kind === 'pathway').map(n => [n.id, n.version, n.name]), [['dm', '0.1.0', 'dm']]);
    assert.deepStrictEqual(got.relations.map(r => r.id).sort(), ['fever-signals-body-temperature', 'fever-signals-dm']);
    assert.deepStrictEqual(list().activated, [], 'not activated');
    assert.strictEqual(loadSlices({ dir: o.slicesDir, forms, demo: true }).relationships.length, 0);
    // S5.12b2: a pathway end may be an encyclopedia trajectory-definition
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    const tj = JSON.stringify({ id: 'core.fever-trajectory', version: '0.1.0', name: 'Fever trajectory', steps: [{ id: 'measure', label: 'Measure and record the temperature' }, { id: 'recheck', label: 'Recheck the temperature', dueWithinHours: 6 }] });
    const tjEntry = { id: 'core.fever-trajectory', type: 'trajectory-definition', version: '0.1.0', path: 'tj.json', checksum: sum(tj), status: 'draft' };
    const trel = { ...prel, id: 'fever-signals-trajectory', to: { kind: 'pathway', id: 'core.fever-trajectory', version: '0.1.0' } };
    put('index.json', JSON.stringify({ entries: [] })); put('tj.json', tj);
    index([...Object.keys(docs).map(entry), tjEntry]);
    publish([trel]);
    const viaTj = go();
    assert.deepStrictEqual(viaTj.items[0].pathways, [{ id: 'core.fever-trajectory', version: '0.1.0', checksum: sum(tj), kind: 'trajectory-definition' }]);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(sliceFile, 'utf8')).nodes.filter(n => n.kind === 'pathway').map(n => [n.id, n.version, n.name]), [['core.fever-trajectory', '0.1.0', 'Fever trajectory']]);
    assert.deepStrictEqual(stepsNow(), [null, [['core.fever-trajectory@0.1.0', [{ id: 'measure', label: 'Measure and record the temperature' }, { id: 'recheck', label: 'Recheck the temperature', dueWithinHours: 6 }]]]], 'a trajectory gives its steps, with the hours');
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    put('tj.json', tj + ' ');
    assert.throws(go, { code: 'checksum-mismatch' }, 'an altered trajectory is refused'); nothing();
    put('tj.json', tj);
    publish([{ ...trel, to: { ...trel.to, version: '9.9.9' } }]);
    assert.throws(go, { code: 'no-pathway' }, 'a version that is not listed'); nothing();
    index(Object.keys(docs).map(entry));
    publish([trel]);
    assert.throws(go, { code: 'no-pathway' }, 'a trajectory that is not listed'); nothing();
    put('index.json', JSON.stringify({ entries: [pwEntry] }));
    // S5.12c2d: an element to analytics-spec signal pins the spec (checksum verified) and is kept in the slice
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    const sp = JSON.stringify({ format: 'vibe-encyclopedia-analytics-spec/1', type: 'analytics-spec', id: 'dm.hba1c-recency', version: '0.1.0', name: 'Days since the last HbA1c (draft)' });
    const spEntry = { id: 'dm.hba1c-recency', type: 'analytics-spec', version: '0.1.0', path: 'sp.json', checksum: sum(sp), status: 'draft' };
    const srel = { ...prel, id: 'fever-signals-spec', to: { kind: 'analytics-spec', id: 'dm.hba1c-recency' } };
    put('sp.json', sp); put('index.json', JSON.stringify({ entries: [] }));
    index(Object.keys(docs).map(entry)); publish([srel]);
    assert.throws(go, { code: 'no-spec' }, 'a spec that is not listed'); nothing();
    index([...Object.keys(docs).map(entry), spEntry]);
    put('sp.json', sp + ' ');
    assert.throws(go, { code: 'checksum-mismatch' }, 'an altered spec is refused'); nothing();
    put('sp.json', sp);
    index([...Object.keys(docs).map(entry), spEntry, { ...spEntry, version: '0.2.0' }]);
    assert.throws(go, { code: 'ambiguous-spec' }); nothing();
    publish([{ ...srel, to: { ...srel.to, version: '9.9.9' } }]);
    assert.throws(go, { code: 'no-spec' }, 'a version that is not listed'); nothing();
    publish([{ ...srel, to: { ...srel.to, version: '0.1.0' } }]);
    assert.deepStrictEqual(go().items[0].specs, [{ id: 'dm.hba1c-recency', version: '0.1.0', checksum: sum(sp) }], 'named version picks one of two');
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    index([...Object.keys(docs).map(entry), spEntry]); publish([rel, srel]);
    const withSpec = go();
    assert.deepStrictEqual([withSpec.items[0].specs, withSpec.items[0].leftOut, withSpec.items[0].pathways], [[{ id: 'dm.hba1c-recency', version: '0.1.0', checksum: sum(sp) }], [], undefined]);
    assert.deepStrictEqual(withSpec.items[0].elements.map(e => e.id), ['core.body-temperature', 'core.fever'], 'the element it starts from is pinned');
    const gotSpec = JSON.parse(fs.readFileSync(sliceFile, 'utf8'));
    assert.deepStrictEqual(gotSpec.nodes.filter(n => n.kind === 'analytics-spec').map(n => [n.id, n.version, n.name]), [['dm.hba1c-recency', '0.1.0', 'Days since the last HbA1c (draft)']]);
    assert.deepStrictEqual(gotSpec.relations.map(r => r.id).sort(), ['fever-signals-body-temperature', 'fever-signals-spec']);
    assert.ok(!fs.existsSync(path.join(o.slicesDir, PS.sidecarName(sliceIdNow()))), 'a spec has no steps file');
    assert.deepStrictEqual(list().activated, [], 'not activated');
    put('index.json', JSON.stringify({ entries: [pwEntry] }));
    // S5.12d4: an element to module signal pins the module in install-list.json (checksum verified) and is kept in the slice
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    const mo = JSON.stringify({ schema: 'vibe-disease-module/1', key: 'dm2', title: 'Type 2 diabetes', version: '0.1.0' });
    const moEntry = { id: 'dm2', kind: 'disease-module', version: '0.1.0', status: 'draft', checksum: sum(mo), path: 'mo.json', fits: ['cohort'] };
    const mrel = { ...prel, id: 'fever-signals-module', to: { kind: 'module', id: 'dm2' } };
    const publishWith = (relations, extra) => {
      const body = JSON.stringify(setOf('a.set', relations));
      put('set.json', body);
      put('install-list.json', JSON.stringify({ format: 'vibe-market-install-list/1', entries: [{ id: 'a.set', kind: 'relation', version: '0.1.0', status: 'draft', checksum: sum(body), path: 'set.json', fits: ['vcf'] }, ...extra] }));
    };
    put('mo.json', mo); index(Object.keys(docs).map(entry));
    publishWith([mrel], []);
    assert.throws(go, { code: 'no-module' }, 'a module that is not listed'); nothing();
    publishWith([mrel], [moEntry]);
    put('mo.json', mo + ' ');
    assert.throws(go, { code: 'checksum-mismatch' }, 'an altered module is refused'); nothing();
    put('mo.json', mo);
    publishWith([mrel], [moEntry, { ...moEntry, version: '0.2.0' }]);
    assert.throws(go, { code: 'ambiguous-module' }); nothing();
    publishWith([{ ...mrel, to: { ...mrel.to, version: '9.9.9' } }], [moEntry]);
    assert.throws(go, { code: 'no-module' }, 'a version that is not listed'); nothing();
    publishWith([{ ...mrel, to: { ...mrel.to, version: '0.1.0' } }], [moEntry, { ...moEntry, version: '0.2.0' }]);
    assert.deepStrictEqual(go().items[0].modules, [{ id: 'dm2', version: '0.1.0', checksum: sum(mo) }], 'named version picks one of two');
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    publishWith([rel, mrel], [moEntry]);
    const withMod = go();
    assert.deepStrictEqual([withMod.items[0].modules, withMod.items[0].leftOut, withMod.items[0].pathways, withMod.items[0].specs], [[{ id: 'dm2', version: '0.1.0', checksum: sum(mo) }], [], undefined, undefined]);
    assert.deepStrictEqual(withMod.items[0].elements.map(e => e.id), ['core.body-temperature', 'core.fever'], 'the element it starts from is pinned');
    const gotMod = JSON.parse(fs.readFileSync(sliceFile, 'utf8'));
    assert.deepStrictEqual(gotMod.nodes.filter(n => n.kind === 'module').map(n => [n.id, n.version, n.name]), [['dm2', '0.1.0', 'Type 2 diabetes']]);
    assert.deepStrictEqual(gotMod.relations.map(r => r.id).sort(), ['fever-signals-body-temperature', 'fever-signals-module']);
    assert.ok(!fs.existsSync(path.join(o.slicesDir, PS.sidecarName(sliceIdNow()))), 'a module has no steps file');
    assert.deepStrictEqual(list().activated, [], 'not activated');
    publish([rel]);   // back to the plain list for the tests below
    // a set whose only relation ends at a pathway still pins the element it starts from
    fs.rmSync(o.dir, { recursive: true, force: true }); fs.rmSync(o.slicesDir, { recursive: true, force: true });
    publish([prel]);
    assert.deepStrictEqual(go().items[0].elements.map(e => e.id), ['core.fever']);
    assert.ok(fs.existsSync(path.join(o.slicesDir, PS.sidecarName(sliceIdNow()))), 'a set with a pathway has the steps file');
    publish([rel]); go();
    assert.ok(!fs.existsSync(path.join(o.slicesDir, PS.sidecarName(sliceIdNow()))), 'installed again without a pathway: the old steps file is removed');
    o.dir = path.join(tmp, 'installed-2');   // a fresh record: VCF did not install what is in the slices folder
    M.write(sliceFile, '{}');
    assert.throws(go, { code: 'slice-exists' }, 'a file VCF did not install is not overwritten');
    M.write(listFile, 'x');
    assert.throws(go, { code: 'bad-slice-list' });
    assert.ok(!fs.existsSync(o.dir));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log('src/market/add-slice.js selftest: ok');
}

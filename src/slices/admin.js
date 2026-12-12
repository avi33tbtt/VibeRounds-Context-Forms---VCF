'use strict';
// S5.10b: the admin's choice of what VCF takes from the installed slices. Served by src/server/app.js only with --allow-admin.
//   listChoice({ dir, forms, demo })      -> { slices, relations: [{ id, rationale, reviewStatus, on, notUsed, kind, target, targetName }], problems }
//        kind (S5.13d): "pathway" when the relation points at a pathway, (S5.12c2d) "analytics-spec" when it points at a Case analytic, (S5.12d4) "module" when it points at a Cohort disease module, else "form"; target: the id it points at; targetName: that node's name (pathways, analytics-specs and modules only, else null)
//        on: activated. notUsed: why an activated relation still cannot suggest (for example "draft-hidden", "no-form"), or null
//   saveActivated({ dir, forms, demo }, activated) -> listChoice after writing "activated" to installed.json (nothing else in it changes)
// S5.11: a relation is suggested only when the admin has activated it; installing one does not activate it.
// Self-test:  node src/slices/admin.js --selftest
const fs = require('fs');
const path = require('path');
const { INSTALLED, loadSlices } = require('./source');

class AdminError extends Error { constructor(code, message) { super(message); this.code = code; } }

function listChoice(o) {
  const loaded = loadSlices(o);
  const bad = loaded.leftOut.some(x => x.id === 'installed.json');
  const list = bad ? null : JSON.parse(fs.readFileSync(path.join(o.dir, 'installed.json'), 'utf8'));
  const activated = new Set((list && list.activated) || []);
  const why = new Map(loaded.leftOut.map(x => [x.id, x.reason]));
  const relations = loaded.merged.relations.filter(r => r.relationType === 'signals').map(r => ({
    id: r.id, rationale: r.rationale, reviewStatus: r.reviewStatus, on: activated.has(r.id),
    notUsed: activated.has(r.id) ? why.get(r.id) || null : null,
    kind: ['pathway', 'analytics-spec', 'module'].includes(r.to.kind) ? r.to.kind : 'form', target: r.to.id,
    targetName: ['pathway', 'analytics-spec', 'module'].includes(r.to.kind) ? ((loaded.merged.nodes.find(n => n.kind === r.to.kind && n.id === r.to.id) || {}).name || null) : null })).sort((a, b) => (a.id < b.id ? -1 : 1));
  return { slices: list ? list.slices : [], relations, problems: loaded.leftOut.filter(x => !['not-activated', 'draft-hidden', 'not-installed'].includes(x.reason)) };
}

function saveActivated(o, activated) {
  const now = listChoice(o);
  if (now.problems.some(p => p.id === 'installed.json')) throw new AdminError('no-install-list', 'installed.json is missing or bad; nothing was saved');
  const known = new Set(now.relations.map(r => r.id));
  if (!Array.isArray(activated) || !activated.every(id => known.has(id))) throw new AdminError('unknown-relation', '"activated" must be a list of installed relation ids; nothing was saved');
  const file = path.join(o.dir, 'installed.json');
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const next = { format: INSTALLED, ...list, activated: [...new Set(activated)].sort() };
  delete next.off;   // the old S5.10 key is gone: it meant the opposite
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
  return listChoice(o);
}

module.exports = { AdminError, listChoice, saveActivated };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const os = require('os');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const forms = ['body-temperature', 'hba1c', 'blood-pressure'].map(n => read(`forms/drafts/${n}.json`));
  const slice = read('fixtures/slices/fever-dm2.slice.json');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-admin-'));
  const o = { dir, forms, demo: true };
  const file = path.join(dir, 'installed.json');
  try {
    fs.writeFileSync(path.join(dir, 'a.slice.json'), JSON.stringify(slice));
    assert.throws(() => saveActivated(o, []), { code: 'no-install-list' });
    assert.ok(!fs.existsSync(file));
    fs.writeFileSync(file, JSON.stringify({ format: INSTALLED, slices: [slice.id] }));
    const id = 'fever-signals-body-temperature';
    assert.deepStrictEqual(listChoice(o).relations.map(r => r.on), [false, false], 'installed, not activated');
    assert.deepStrictEqual(loadSlices(o).relationships, []);
    assert.deepStrictEqual(saveActivated(o, [id]).relations.map(r => r.on), [true, false]);
    assert.deepStrictEqual(loadSlices(o).relationships.map(r => r.id), [id]);
    const before = fs.readFileSync(file, 'utf8');
    for (const bad of [['nope'], id, undefined]) assert.throws(() => saveActivated(o, bad), { code: 'unknown-relation' });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.deepStrictEqual(saveActivated(o, []).relations.map(r => r.on), [false, false]);
    fs.writeFileSync(file, JSON.stringify({ format: INSTALLED, slices: [slice.id], off: [id] }));
    assert.strictEqual('off' in JSON.parse((saveActivated(o, [id]), fs.readFileSync(file, 'utf8'))), false, 'the old off key is dropped');
    assert.deepStrictEqual(listChoice({ ...o, demo: false }).relations.map(r => r.notUsed), ['draft-hidden', null]);
    // S5.13d: a relation to a pathway is listed as kind "pathway" with the pathway's name; activating it works like any other
    const VS = require('../../vendor/vcc/slice');
    const ps = JSON.parse(JSON.stringify(slice)); ps.id = 'p.slice'; delete ps.checksum;
    ps.nodes.push({ kind: 'pathway', id: 'dm', version: '0.1.0', name: 'Diabetes pathway' });
    ps.relations.push({ id: 'dm2-signals-dm-pathway', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'pathway', id: 'dm' }, rationale: 'Demo.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' });
    ps.checksum = VS.sliceChecksum(ps);
    fs.rmSync(path.join(dir, 'a.slice.json')); fs.writeFileSync(path.join(dir, 'p.slice.json'), JSON.stringify(ps));
    fs.writeFileSync(file, JSON.stringify({ format: INSTALLED, slices: [ps.id] }));
    const pw = listChoice(o).relations.find(r => r.id === 'dm2-signals-dm-pathway');
    assert.deepStrictEqual([pw.kind, pw.target, pw.targetName, pw.on], ['pathway', 'dm', 'Diabetes pathway', false]);
    assert.ok(listChoice(o).relations.filter(r => r.kind === 'form').length === 2 && listChoice(o).relations.filter(r => r.kind === 'form').every(r => r.targetName === null), 'the two form relations have no pathway name');
    assert.strictEqual(saveActivated(o, ['dm2-signals-dm-pathway']).relations.find(r => r.id === 'dm2-signals-dm-pathway').on, true);
    assert.strictEqual(listChoice(o).relations.find(r => r.id === 'dm2-signals-dm-pathway').notUsed, null, 'activated and usable');
    // S5.12c2d: a relation to an analytics-spec is listed as kind "analytics-spec" with the spec's name, not as a form
    const as = JSON.parse(JSON.stringify(ps)); as.id = 's.slice'; delete as.checksum;
    as.nodes = as.nodes.filter(n => n.kind !== 'pathway'); as.relations = as.relations.filter(r => r.to.kind !== 'pathway');
    as.nodes.push({ kind: 'analytics-spec', id: 'dm.hba1c-recency', version: '0.1.0', name: 'Days since the last HbA1c (draft)' });
    as.relations.push({ id: 'dm2-signals-hba1c-recency', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'analytics-spec', id: 'dm.hba1c-recency' }, rationale: 'Demo.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' });
    as.checksum = VS.sliceChecksum(as);
    fs.rmSync(path.join(dir, 'p.slice.json')); fs.writeFileSync(path.join(dir, 's.slice.json'), JSON.stringify(as));
    fs.writeFileSync(file, JSON.stringify({ format: INSTALLED, slices: [as.id] }));
    const sr = listChoice(o).relations.find(r => r.id === 'dm2-signals-hba1c-recency');
    assert.deepStrictEqual([sr.kind, sr.target, sr.targetName, sr.on], ['analytics-spec', 'dm.hba1c-recency', 'Days since the last HbA1c (draft)', false]);
    assert.ok(listChoice(o).relations.filter(r => r.kind === 'form').every(r => r.targetName === null), 'form relations still have no name');
    assert.strictEqual(saveActivated(o, ['dm2-signals-hba1c-recency']).relations.find(r => r.id === 'dm2-signals-hba1c-recency').on, true, 'activating works');
    // S5.12d4: a relation to a Cohort disease module is listed as kind "module" with the module's name, not as a form
    const ms = JSON.parse(JSON.stringify(as)); ms.id = 'm.slice'; delete ms.checksum;
    ms.nodes = ms.nodes.filter(n => n.kind !== 'analytics-spec'); ms.relations = ms.relations.filter(r => r.to.kind !== 'analytics-spec');
    ms.nodes.push({ kind: 'module', id: 'dm2', version: '0.1.0', name: 'Type 2 diabetes' });
    ms.relations.push({ id: 'dm2-signals-dm2-module', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'module', id: 'dm2' }, rationale: 'Demo.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' });
    ms.checksum = VS.sliceChecksum(ms);
    fs.rmSync(path.join(dir, 's.slice.json')); fs.writeFileSync(path.join(dir, 'm.slice.json'), JSON.stringify(ms));
    fs.writeFileSync(file, JSON.stringify({ format: INSTALLED, slices: [ms.id] }));
    const mr = listChoice(o).relations.find(r => r.id === 'dm2-signals-dm2-module');
    assert.deepStrictEqual([mr.kind, mr.target, mr.targetName, mr.on], ['module', 'dm2', 'Type 2 diabetes', false]);
    assert.ok(listChoice(o).relations.filter(r => r.kind === 'form').every(r => r.targetName === null), 'form relations still have no name');
    assert.strictEqual(saveActivated(o, ['dm2-signals-dm2-module']).relations.find(r => r.id === 'dm2-signals-dm2-module').on, true, 'activating works');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/admin.js selftest: ok');
}

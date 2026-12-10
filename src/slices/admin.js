'use strict';
// S5.10b: the admin's choice of what VCF takes from the installed slices. Served by src/server/app.js only with --allow-admin.
//   listChoice({ dir, forms, demo })      -> { slices, relations: [{ id, rationale, reviewStatus, on, notUsed }], problems }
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
    notUsed: activated.has(r.id) ? why.get(r.id) || null : null })).sort((a, b) => (a.id < b.id ? -1 : 1));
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
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/admin.js selftest: ok');
}

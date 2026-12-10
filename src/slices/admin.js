'use strict';
// S5.10b: the admin's choice of what VCF takes from the installed slices. Served by src/server/app.js only with --allow-admin.
//   listChoice({ dir, forms, demo })      -> { slices, relations: [{ id, rationale, reviewStatus, on, notUsed }], problems }
//        notUsed: why a relation that is on still cannot suggest (for example "draft-hidden", "no-form"), or null
//   saveOff({ dir, forms, demo }, off)    -> listChoice after writing "off" to installed.json (nothing else in it changes)
// Self-test:  node src/slices/admin.js --selftest
const fs = require('fs');
const path = require('path');
const { INSTALLED, loadSlices } = require('./source');

class AdminError extends Error { constructor(code, message) { super(message); this.code = code; } }

function listChoice(o) {
  const loaded = loadSlices(o);
  const bad = loaded.leftOut.some(x => x.id === 'installed.json');
  const list = bad ? null : JSON.parse(fs.readFileSync(path.join(o.dir, 'installed.json'), 'utf8'));
  const off = new Set((list && list.off) || []);
  const why = new Map(loaded.leftOut.map(x => [x.id, x.reason]));
  const relations = loaded.merged.relations.filter(r => r.relationType === 'signals').map(r => ({
    id: r.id, rationale: r.rationale, reviewStatus: r.reviewStatus, on: !off.has(r.id),
    notUsed: off.has(r.id) ? null : why.get(r.id) || null })).sort((a, b) => (a.id < b.id ? -1 : 1));
  return { slices: list ? list.slices : [], relations, problems: loaded.leftOut.filter(x => !['switched-off', 'draft-hidden', 'not-installed'].includes(x.reason)) };
}

function saveOff(o, off) {
  const now = listChoice(o);
  if (now.problems.some(p => p.id === 'installed.json')) throw new AdminError('no-install-list', 'installed.json is missing or bad; nothing was saved');
  const known = new Set(now.relations.map(r => r.id));
  if (!Array.isArray(off) || !off.every(id => known.has(id))) throw new AdminError('unknown-relation', '"off" must be a list of installed relation ids; nothing was saved');
  const file = path.join(o.dir, 'installed.json');
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const next = { ...list, format: INSTALLED, off: [...new Set(off)].sort() };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
  return listChoice(o);
}

module.exports = { AdminError, listChoice, saveOff };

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
    assert.throws(() => saveOff(o, []), { code: 'no-install-list' });
    assert.ok(!fs.existsSync(file));
    fs.writeFileSync(file, JSON.stringify({ format: INSTALLED, slices: [slice.id] }));
    const id = 'fever-signals-body-temperature';
    assert.deepStrictEqual(saveOff(o, [id]).relations.map(r => r.on), [false, true]);
    assert.deepStrictEqual(loadSlices(o).relationships.map(r => r.id), ['type-2-diabetes-signals-hba1c']);
    const before = fs.readFileSync(file, 'utf8');
    for (const bad of [['nope'], id, undefined]) assert.throws(() => saveOff(o, bad), { code: 'unknown-relation' });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.deepStrictEqual(saveOff(o, []).relations.map(r => r.on), [true, true]);
    assert.deepStrictEqual(listChoice({ ...o, demo: false }).relations.map(r => r.notUsed), ['draft-hidden', 'draft-hidden']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/admin.js selftest: ok');
}

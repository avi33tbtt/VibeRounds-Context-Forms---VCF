'use strict';
// S12.08c: activate and deactivate an installed disease pack in one step. PROTOTYPE. Synthetic data only.
//   listPacks({ dir, installedDir, forms, demo })        -> [{ id, version, status, title, on, relations, speaking, hidden, skipped }]
//   savePack(o, packId, on)                              -> listPacks after the change
//   dir = slices folder (installed.json with "activated"), installedDir = the Marketplace install record (S12.08b), forms and demo as in admin.js
// A pack is a name for the relation ids of its installed relation sets. Switching it ON adds those ids to "activated" and records in installed.json
// under `packs.<id>` = { version, added } the ids it turned on that were not on already; switching it OFF removes only `added`, so a relation the admin
// activated by hand stays on. Review state is the pack's own (draft unless reviewed in the Marketplace): a draft pack's relations are on but stay hidden
// while demo is OFF, by the same rule as any draft relation (`draft-hidden`); `speaking` counts relations that can suggest now, `hidden` those that cannot.
// Nothing here marks anything reviewed. Self-test:  node src/slices/packs.js --selftest
const fs = require('fs');
const path = require('path');
const AD = require('./admin');
const MK = require('../market/install');

class PackError extends Error { constructor(code, message) { super(message); this.code = code; } }

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };

// signals relation ids of an installed slice (found by its id among *.slice.json; a missing or unreadable file gives none)
function sliceRelationIds(dir, sliceId) {
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.slice.json')).sort(); } catch (e) { return []; }
  for (const n of names) {
    const s = readJson(path.join(dir, n));
    if (s && s.id === sliceId && Array.isArray(s.relations)) return s.relations.filter(r => r && r.relationType === 'signals' && typeof r.id === 'string').map(r => r.id);
  }
  return [];
}

function packRelationIds(o, pack, items) {
  const ids = [];
  for (const setId of pack.relations || []) {
    const rel = items.find(x => x.kind === 'relation' && x.id === setId);
    if (rel && rel.slice) ids.push(...sliceRelationIds(o.dir, rel.slice));
  }
  return [...new Set(ids)].sort();
}

function listPacks(o) {
  const items = MK.loadRecord(o.installedDir).items;
  const choice = AD.listChoice(o);
  const row = new Map(choice.relations.map(r => [r.id, r]));
  const file = readJson(path.join(o.dir, 'installed.json')) || {};
  return items.filter(x => x.kind === 'pack').map(p => {
    const ids = packRelationIds(o, p, items).filter(id => row.has(id));
    const on = !!(file.packs && file.packs[p.id]);
    const speaking = on ? ids.filter(id => row.get(id).on && row.get(id).notUsed === null).length : 0;
    return { id: p.id, version: p.version, status: p.status, title: p.title, on, relations: ids.length, speaking, hidden: on ? ids.filter(id => row.get(id).on).length - speaking : 0, skipped: p.skipped || [] };
  }).sort((a, b) => (a.id < b.id ? -1 : 1));
}

function savePack(o, packId, on) {
  if (typeof on !== 'boolean') throw new PackError('bad-on', '"on" must be true or false; nothing was saved');
  const items = MK.loadRecord(o.installedDir).items;
  const pack = items.find(x => x.kind === 'pack' && x.id === packId);
  if (!pack) throw new PackError('unknown-pack', 'that pack is not installed; nothing was saved');
  const file = path.join(o.dir, 'installed.json');
  const now = AD.listChoice(o);
  if (now.problems.some(p => p.id === 'installed.json')) throw new AD.AdminError('no-install-list', 'installed.json is missing or bad; nothing was saved');
  const list = readJson(file);
  const have = new Set(now.relations.filter(r => r.on).map(r => r.id));
  const packs = { ...(list.packs || {}) };
  let next;
  if (on) {
    if (packs[packId]) return listPacks(o);   // already on: nothing changes
    const ids = packRelationIds(o, pack, items);
    const added = ids.filter(id => !have.has(id));
    next = [...have, ...added];
    packs[packId] = { version: pack.version, added };
  } else {
    if (!packs[packId]) return listPacks(o);
    const drop = new Set(packs[packId].added || []);
    next = [...have].filter(id => !drop.has(id));
    delete packs[packId];
  }
  AD.saveActivated(o, next);   // checks every id is a known installed relation; writes "activated"
  const after = readJson(file);
  const out = { ...after, packs };
  if (!Object.keys(packs).length) delete out.packs;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
  return listPacks(o);
}

module.exports = { PackError, listPacks, savePack };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const os = require('os');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const forms = ['body-temperature', 'hba1c', 'blood-pressure'].map(n => read(`forms/drafts/${n}.json`));
  const slice = read('fixtures/slices/fever-dm2.slice.json');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-packs-'));
  const dir = path.join(tmp, 'slices'), installedDir = path.join(tmp, 'installed');
  const o = { dir, installedDir, forms, demo: true };
  const file = path.join(dir, 'installed.json');
  const rec = items => MK.write(path.join(installedDir, 'installed.json'), JSON.stringify({ format: 'vcf/market-installed/1', items }));
  const [r1, r2] = slice.relations.filter(r => r.relationType === 'signals').map(r => r.id);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.slice.json'), JSON.stringify(slice));
    fs.writeFileSync(file, JSON.stringify({ format: 'vcf/installed-slices/1', slices: [slice.id] }));
    rec([{ kind: 'relation', id: 'demo.set', version: '0.1.0', slice: slice.id }, { kind: 'pack', id: 'demo', version: '0.1.0', status: 'draft', title: 'Demo', relations: ['demo.set'], skipped: [{ list: 'forms', id: 'f', version: '1', reason: 'x' }] },
      { kind: 'pack', id: 'empty', version: '0.1.0', status: 'draft', title: 'Empty', relations: [], skipped: [] }]);
    const get = (op = o) => Object.fromEntries(listPacks(op).map(p => [p.id, p]));
    assert.deepStrictEqual([get().demo.on, get().demo.relations, get().demo.speaking, get().demo.skipped.length], [false, 2, 0, 1], 'installed, not on');
    // on: both relations are activated together; demo ON they speak
    assert.deepStrictEqual([get(savePack(o, 'demo', true) && o).demo.on, get().demo.speaking, get().demo.hidden], [true, 2, 0]);
    assert.deepStrictEqual(AD.listChoice(o).relations.map(r => r.on), [true, true]);
    // demo OFF: still on, but a draft pack is hidden, same rule as draft-hidden
    const off = { ...o, demo: false };
    assert.deepStrictEqual([get(off).demo.on, get(off).demo.speaking, get(off).demo.hidden], [true, 0, 2], 'draft relations are hidden while demo is OFF');
    // off again: removes only what the pack added
    savePack(o, 'demo', false);
    assert.deepStrictEqual(AD.listChoice(o).relations.map(r => r.on), [false, false]);
    assert.ok(!('packs' in JSON.parse(fs.readFileSync(file, 'utf8'))), 'record cleared');
    // a relation the admin activated by hand stays on after the pack goes off
    AD.saveActivated(o, [r1]);
    savePack(o, 'demo', true); savePack(o, 'demo', true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).packs.demo.added, [r2], 'only what the pack turned on is recorded');
    savePack(o, 'demo', false);
    assert.deepStrictEqual(AD.listChoice(o).relations.filter(r => r.on).map(r => r.id), [r1], 'the hand-activated relation stays');
    savePack(o, 'demo', false);   // off twice is fine
    // refusals change nothing
    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => savePack(o, 'nope', true), { code: 'unknown-pack' });
    for (const bad of ['true', 1, null, undefined]) assert.throws(() => savePack(o, 'demo', bad), { code: 'bad-on' });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    // a pack with no relation set can be switched on and off; it activates nothing
    assert.deepStrictEqual([savePack(o, 'empty', true) && get().empty.on, get().empty.relations], [true, 0]);
    savePack(o, 'empty', false);
    assert.strictEqual(get().empty.on, false);
    // no install list: refused
    fs.rmSync(file);
    assert.throws(() => savePack(o, 'demo', true), { code: 'no-install-list' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log('src/slices/packs.js selftest: ok');
}

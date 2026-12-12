'use strict';
// S12.08b: installs a Marketplace disease pack (install-list kind `pack`, manifest packs/<id>/pack.json, format vibe-disease-pack/1). PROTOTYPE. Synthetic data only.
//   installPack({ marketDir, dir, slicesDir }, { kind: 'pack', id, version }, { at }) -> record (as install.js)
// What VCF takes from a pack: its `relations` parts, each installed through installRelation (add-slice.js) exactly as if the admin had picked it.
// Every other part list is named in the record as `skipped`, with a reason, never dropped silently: VCF has no route for forms, pathways, Case or Cohort parts.
// Installing is NOT activating. Nothing is read by /suggest until an admin activates (S5.11; S12.08c activates a pack in one step).
// Checked before anything is written: the manifest checksum, its format, id and version, and for each relation part that the install list offers it to VCF
// with the same version and checksum as the pack pins. A relation set that then fails its own install (a missing element, say) stops the install with its
// error; sets before it stay installed (each is valid alone and inactive) but the pack is not recorded.
// Self-test:  node src/market/add-pack.js --selftest
const M = require('./install');
const { installRelation } = require('./add-slice');

const FORMAT = 'vibe-disease-pack/1';
const WHY = {
  forms: 'VCF has no install route for a pack form yet; released forms are read from VCF\'s own released folder',
  pathways: 'a pathway reaches VCF through the relation that ends at it, not as a part of its own',
  caseProfiles: 'installed in the Case app, not in VCF',
  caseModules: 'installed in the Case app, not in VCF',
  cohortModules: 'installed in the Cohort app, not in VCF',
  elements: 'pinned with the relation sets that use them',
};

function parseManifest(bytes, item) {
  let p;
  try { p = JSON.parse(bytes.toString('utf8')); } catch (e) { throw new M.MarketError('bad-pack', 'the pack manifest is not JSON; nothing installed'); }
  if (!p || p.format !== FORMAT || p.id !== item.id || p.version !== item.version || !p.parts || typeof p.parts !== 'object' || Array.isArray(p.parts)) {
    throw new M.MarketError('bad-pack', 'the pack manifest has another format, id or version than the install list says; nothing installed');
  }
  return p;
}

function installPack({ marketDir, dir, slicesDir }, pick = {}, { at } = {}) {
  const item = M.offered(marketDir).find(x => x.kind === pick.kind && x.id === pick.id && x.version === pick.version);
  if (!item || item.kind !== 'pack') return M.install({ marketDir, dir }, pick, { at });   // refuses: not-offered or not-installable
  const pack = parseManifest(M.verifiedBytes(marketDir, item), item);
  const offered = M.offered(marketDir);
  const relations = (pack.parts.relations || []);
  for (const r of relations) {
    const e = offered.find(x => x.kind === 'relation' && x.id === r.id && x.version === r.version);
    if (!e) throw new M.MarketError('part-not-offered', `the pack names the relation set "${r.id}" ${r.version}, which the Marketplace does not offer to VCF; nothing installed`);
    if (e.checksum !== r.checksum) throw new M.MarketError('part-mismatch', `the pack pins another checksum for "${r.id}" than the install list has; nothing installed`);
  }
  const skipped = [];
  for (const list of Object.keys(WHY)) for (const p of (pack.parts[list] || [])) skipped.push({ list, id: p.id, version: p.version, reason: WHY[list] });
  for (const r of relations) installRelation({ marketDir, dir, slicesDir }, { kind: 'relation', id: r.id, version: r.version }, { at });
  return M.install({ marketDir, dir }, pick, { at, extra: { relations: relations.map(r => r.id), skipped } });
}

// S12.15a: what a pack holds, read from its checksum-verified manifest, so the admin page can show it before anyone installs. Reads only; installs nothing.
//   describePack(marketDir, item) -> { dependsOn: [text], parts: [{ list, count, here }] }  (`here` = VCF installs this list), or null when the manifest cannot be read (the listing still works)
function describePack(marketDir, item) {
  try {
    const pack = parseManifest(M.verifiedBytes(marketDir, item), item);
    const dep = Array.isArray(pack.dependsOn) ? pack.dependsOn.map(d => (d && typeof d === 'object' ? `${d.id} ${d.version || ''}`.trim() : String(d))) : [];
    const parts = Object.keys(pack.parts).filter(l => Array.isArray(pack.parts[l]) && pack.parts[l].length).map(list => ({ list, count: pack.parts[list].length, here: list === 'relations' }));
    return { dependsOn: dep, parts };
  } catch (e) { return null; }
}

module.exports = { installPack, describePack };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-pack-'));
  const marketDir = path.join(tmp, 'market'), dir = path.join(tmp, 'installed'), slicesDir = path.join(tmp, 'slices');
  const sum = b => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');
  const put = (f, t) => M.write(path.join(marketDir, f), t);
  const el = (id, code) => JSON.stringify({ format: 'vibe-encyclopedia-element/1', id, version: '0.1.0', name: id, anchor: { codes: [{ system: 'http://loinc.org', code, version: 'demo-1' }] } });
  const set = JSON.stringify({ format: 'vibe-encyclopedia-relation-set/1', id: 'a.set', version: '0.1.0', status: 'draft', relations: [{ id: 'a-signals-b', relationType: 'signals',
    from: { kind: 'element', id: 'a.el' }, to: { kind: 'element', id: 'b.el' }, rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' }] }) + '\n';
  const els = [['a.el', '8310-5'], ['b.el', '4548-4']].map(([id, code]) => ({ id, body: el(id, code) }));
  put('a.json', set);
  for (const e of els) put(`encyclopedia/element/${e.id}/0.1.0.json`, e.body);
  put('encyclopedia/index.json', JSON.stringify({ entries: els.map(e => ({ id: e.id, type: 'encyclopedia-element', version: '0.1.0', status: 'draft', path: `encyclopedia/element/${e.id}/0.1.0.json`, checksum: sum(e.body) })) }));
  const manifest = (over = {}) => JSON.stringify({ format: FORMAT, id: 'demo', version: '0.1.0', name: 'Demo', status: 'draft', parts: {
    relations: [{ id: 'a.set', version: '0.1.0', checksum: sum(set) }], forms: [{ id: 'f', version: '1', checksum: sum('x') }], cohortModules: [{ id: 'm', version: '0.1.0', checksum: sum('y') }], elements: [] }, ...over }) + '\n';
  const list = (m, extra = []) => put('install-list.json', JSON.stringify({ format: 'vibe-market-install-list/1', entries: [
    { id: 'a.set', kind: 'relation', version: '0.1.0', status: 'draft', checksum: sum(set), path: 'a.json', fits: ['vcf'], dataNeeds: [] },
    { id: 'demo', kind: 'pack', version: '0.1.0', status: 'draft', checksum: sum(m), path: 'packs/demo/pack.json', fits: ['vcf'], dataNeeds: [] }, ...extra] }));
  const pick = { kind: 'pack', id: 'demo', version: '0.1.0' }, o = { marketDir, dir, slicesDir };
  try {
    let m = manifest(); put('packs/demo/pack.json', m); list(m);
    // 0. S12.15a: describePack shows the parts before any install, reads only, and gives null for a changed manifest
    const item0 = M.offered(marketDir).find(x => x.kind === 'pack');
    assert.deepStrictEqual(describePack(marketDir, item0), { dependsOn: [], parts: [{ list: 'relations', count: 1, here: true }, { list: 'forms', count: 1, here: false }, { list: 'cohortModules', count: 1, here: false }] });
    assert.ok(!fs.existsSync(dir), 'describing installs nothing');
    put('packs/demo/pack.json', manifest({ dependsOn: [{ id: 'base', version: '0.1.0' }] })); list(manifest({ dependsOn: [{ id: 'base', version: '0.1.0' }] }));
    assert.deepStrictEqual(describePack(marketDir, M.offered(marketDir).find(x => x.kind === 'pack')).dependsOn, ['base 0.1.0']);
    put('packs/demo/pack.json', m); list(m);
    put('packs/demo/pack.json', m + ' ');
    assert.strictEqual(describePack(marketDir, item0), null, 'a changed manifest gives no description');
    // 1. a changed manifest is refused and nothing is written
    put('packs/demo/pack.json', m + ' ');
    assert.throws(() => installPack(o, pick), { code: 'checksum-mismatch' });
    assert.ok(!fs.existsSync(dir) && !fs.existsSync(slicesDir), 'a changed manifest leaves nothing behind');
    // 2. a good pack: the relation set is installed (not activated), the other parts are named as skipped
    put('packs/demo/pack.json', m);
    const r = installPack(o, pick, { at: '2026-12-12T00:00:00Z' });
    const it = r.items.find(x => x.kind === 'pack');
    assert.deepStrictEqual(r.items.map(x => x.kind).sort(), ['pack', 'relation']);
    assert.deepStrictEqual(it.relations, ['a.set']);
    assert.deepStrictEqual(it.skipped.map(x => [x.list, x.id]), [['forms', 'f'], ['cohortModules', 'm']]);
    assert.ok(it.skipped.every(x => typeof x.reason === 'string' && x.reason));
    assert.ok(fs.existsSync(path.join(dir, it.copy)), 'the manifest is pinned');
    assert.ok(!(JSON.parse(fs.readFileSync(path.join(slicesDir, 'installed.json'), 'utf8')).activated || []).length, 'installed, not activated');
    assert.deepStrictEqual(installPack(o, pick), r, 'same pin twice records nothing new');
    // 3. a pack that pins another checksum for its relation set, or names one that is not offered, installs nothing
    for (const [bad, code] of [[{ parts: { relations: [{ id: 'a.set', version: '0.1.0', checksum: sum('other') }] } }, 'part-mismatch'], [{ parts: { relations: [{ id: 'no.set', version: '0.1.0', checksum: sum('z') }] } }, 'part-not-offered'], [{ id: 'other' }, 'bad-pack']]) {
      fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(slicesDir, { recursive: true, force: true });
      m = manifest(bad); put('packs/demo/pack.json', m); list(m);
      assert.throws(() => installPack(o, pick), { code }, code);
      assert.ok(!fs.existsSync(dir) && !fs.existsSync(slicesDir), `${code}: nothing written`);
    }
    // 4. not offered, and the old route still refuses a pack
    assert.throws(() => installPack(o, { ...pick, id: 'nope' }), { code: 'not-offered' });
    assert.throws(() => M.install(o, { kind: 'form', id: 'a.set', version: '0.1.0' }), { code: 'not-offered' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log('src/market/add-pack.js selftest: ok');
}

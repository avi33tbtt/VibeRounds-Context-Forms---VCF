'use strict';
// S5.12b3: installs the REAL Marketplace relation set core.fever-relations (not a made-up one) and checks the slice VCF reads. PROTOTYPE. Synthetic data only.
// The Marketplace folder is taken from VCF_MARKET_DIR, else a sibling folder (../Vibe-Rounds---Marketplace or ../market). If none is there the selftest says
// "skipped" and passes, so VCF still tests on its own; CI that has the Marketplace checked out sets VCF_MARKET_DIR and gets the real check.
// Self-test:  node src/market/real-market-check.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');

function marketDir() {
  const root = path.join(__dirname, '..', '..');
  const found = [process.env.VCF_MARKET_DIR, path.join(root, '..', 'Vibe-Rounds---Marketplace'), path.join(root, '..', 'market')]
    .filter(Boolean).find(d => fs.existsSync(path.join(d, 'install-list.json')));
  return found ? path.resolve(found) : null;
}

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const md = marketDir();
  if (!md) { console.log('src/market/real-market-check.js selftest: skipped (no Marketplace folder; set VCF_MARKET_DIR)'); process.exit(0); }
  const { installRelation } = require('./add-slice');
  const { loadSlices } = require('../slices/source');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-realmarket-'));
  const o = { marketDir: md, dir: path.join(tmp, 'installed'), slicesDir: path.join(tmp, 'slices') };
  try {
    const list = JSON.parse(fs.readFileSync(path.join(md, 'install-list.json'), 'utf8'));
    const item = list.entries.find(e => e.kind === 'relation' && e.id === 'core.fever-relations');
    assert.ok(item, 'the Marketplace lists core.fever-relations');
    const record = installRelation(o, { kind: 'relation', id: item.id, version: item.version }, { at: '2026-12-11T00:00:00Z' });
    const got = record.items[0];
    assert.deepStrictEqual(got.pathways.map(p => [p.id, p.version, p.kind]), [['core.fever-trajectory', '0.1.0', 'trajectory-definition']], 'the trajectory is pinned');
    assert.ok(/^sha256:[0-9a-f]{64}$/.test(got.pathways[0].checksum));
    assert.deepStrictEqual(got.elements.map(e => e.id).sort(), ['core.body-temperature', 'core.fever']);
    assert.deepStrictEqual(got.leftOut.map(x => x.id), ['body-temperature-measured-by-form'], 'only the link to a form is left out');
    const slice = JSON.parse(fs.readFileSync(path.join(o.slicesDir, `${got.slice}.json`), 'utf8'));
    const pw = slice.nodes.filter(n => n.kind === 'pathway');
    assert.deepStrictEqual(pw.map(n => [n.id, n.version]), [['core.fever-trajectory', '0.1.0']]);
    assert.ok(pw[0].name && pw[0].name !== pw[0].id, 'the node carries the definition\'s own name');
    const ids = slice.relations.map(r => r.id).sort();
    assert.deepStrictEqual(ids, ['fever-signals-body-temperature', 'fever-signals-fever-trajectory']);
    const rel = slice.relations.find(r => r.id === 'fever-signals-fever-trajectory');
    assert.deepStrictEqual([rel.from, rel.to.kind, rel.to.id], [{ kind: 'element', id: 'core.fever' }, 'pathway', 'core.fever-trajectory']);
    const state = JSON.parse(fs.readFileSync(path.join(o.slicesDir, 'installed.json'), 'utf8'));
    assert.deepStrictEqual([state.slices, state.activated], [[got.slice], []], 'installed, not activated');
    const forms = [{ id: 'body-temperature', contextConcepts: ['http://loinc.org|8310-5'] }];
    const off = loadSlices({ dir: o.slicesDir, forms, demo: true });
    assert.deepStrictEqual([off.relationships.length, (off.pathways || []).length], [0, 0], 'not activated: nothing is suggested');
    fs.writeFileSync(path.join(o.slicesDir, 'installed.json'), JSON.stringify({ ...state, activated: ids }));
    const on = loadSlices({ dir: o.slicesDir, forms, demo: true });
    assert.deepStrictEqual(on.relationships.map(r => r.id), ['fever-signals-body-temperature'], 'the form relation is read as before');
    assert.deepStrictEqual(on.pathways.map(p => [p.id, p.pathwayId, p.pathwayVersion, p.demo]), [['fever-signals-fever-trajectory', 'core.fever-trajectory', '0.1.0', true]], 'the pathway is a recommendation, marked demo (not reviewed)');
    assert.ok(on.pathways[0].pathwayName && on.pathways[0].pathwayName !== 'core.fever-trajectory');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log('src/market/real-market-check.js selftest: ok');
}
module.exports = { marketDir };

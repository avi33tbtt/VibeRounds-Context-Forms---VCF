'use strict';
// S5.09d2: reads connectome slices and says which relations can suggest a VCF form. Read-only, no network, no clock. The server uses it (S5.09d3b).
//   loadSlices({ dir, forms, demo })  -> { merged, relationships, leftOut }
//     dir      folder with *.slice.json and installed.json = { "format": "vcf/installed-slices/1", "slices": ["<slice id>"] }
//              Only the slices named there are used; no installed.json means none.
//              "activated": ["<relation id>"] (S5.11, the admin's choice): ONLY these relations may be suggested. A newly installed
//              relation is not in it, so it is left out and said ("not-activated"). No "activated" list means none is activated.
//              An id that matches no relation is said ("activated-unknown"), so a typing mistake is seen. A bad list uses nothing.
//     forms    the forms that may be suggested: [{ id, contextConcepts: ["system|code"] }] (several versions of one id are one form)
//     demo     false (default): draft relations are left out
//     merged   mergeSlices of the used slices, for the matcher (vendor/vcc/matcher.js)
//     relationships  signals relations to an element that exactly one form is bound to: { id, version, reviewState, demo, slice, triggers, target, formId, when }
//     pathways (S5.13c1) activated `signals` relations from an element or group to a PATHWAY, which need no form: { id, version, reviewState, demo, slice, triggers,
//              pathwayId, pathwayVersion, pathwayName, when, rationale, steps }; steps (S12.09b) are read from <slice id>.pathways.json beside the slice, else null; the pathway must be a node of the slice (else `no-pathway-node`). They are recommendations, never forms.
//     leftOut  [{ id, reason }]: every file, slice or relation not used, never silently
// A slice is checked with its checksum (vendor/vcc/slice.js); an altered file is left out. The form is found by concept code only, never by name.
// Self-test:  node src/slices/source.js --selftest
const fs = require('fs');
const path = require('path');
const { validateSlice, mergeSlices } = require('../../vendor/vcc/slice');
const PS = require('./pathway-steps');

const INSTALLED = 'vcf/installed-slices/1';
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return undefined; } };

function loadSlices({ dir, forms, demo = false }) {
  if (!Array.isArray(forms)) throw new TypeError('forms must be a list');
  const leftOut = [], out = (id, reason) => leftOut.push({ id, reason });
  const listFile = path.join(dir, 'installed.json');
  const list = fs.existsSync(listFile) ? readJson(listFile) : null;
  let wanted = [], activated = new Set();
  if (list === null) out('installed.json', 'no-install-list');
  else if (!list || list.format !== INSTALLED || !Array.isArray(list.slices) || !list.slices.every(x => typeof x === 'string')
    || (list.activated !== undefined && !(Array.isArray(list.activated) && list.activated.every(x => typeof x === 'string')))) out('installed.json', 'bad-install-list');
  else { wanted = [...new Set(list.slices)].sort(); activated = new Set(list.activated || []); }

  const found = new Map();   // slice id -> [{ file, slice, ok }]
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.slice.json')).sort() : []) {
    const slice = readJson(path.join(dir, file));
    if (!slice || typeof slice.id !== 'string') { out(file, 'unreadable'); continue; }
    if (!wanted.includes(slice.id)) { out(slice.id, 'not-installed'); continue; }
    if (!found.has(slice.id)) found.set(slice.id, []);
    found.get(slice.id).push(slice);
  }
  const used = [];
  for (const id of wanted) {
    const files = found.get(id) || [];
    if (!files.length) out(id, 'not-found');
    else if (files.length > 1) out(id, 'two-files');
    else if (!validateSlice(files[0]).ok) out(id, 'invalid-or-altered');
    else used.push(files[0]);
  }

  const merged = mergeSlices(used);
  // S12.09b: the steps of the pathways a slice names, written beside it at install; a damaged file means no steps (reported), never a refusal
  const stepsOf = new Map();
  for (const sl of used) { const r = PS.readSidecar(dir, sl.id); stepsOf.set(sl.id, r.steps); if (r.problem) out(sl.id, `pathway-steps-${r.problem}`); }
  for (const c of merged.conflicts) out(c.id || c.kind, 'conflict');
  const codes = new Map((merged.concepts || []).map(c => [c.element, c.codes.map(x => `${x.system}|${x.code}`)]));
  const relationships = [], pathways = [];
  for (const id of activated) if (!merged.relations.some(r => r.id === id && r.relationType === 'signals')) out(id, 'activated-unknown');
  for (const r of merged.relations) {
    if (r.relationType !== 'signals') continue;
    if (!activated.has(r.id)) { out(r.id, 'not-activated'); continue; }
    if (!demo && r.reviewStatus !== 'reviewed') { out(r.id, 'draft-hidden'); continue; }
    if (r.to.kind === 'pathway') {
      const node = merged.nodes.find(n => n.kind === 'pathway' && n.id === r.to.id);
      if (!node) { out(r.id, 'no-pathway-node'); continue; }
      const own = r.from.kind === 'group'
        ? merged.relations.filter(m => m.relationType === 'memberOf' && m.to.id === r.from.id && (demo || m.reviewStatus === 'reviewed')).map(m => m.from.id)
        : [r.from.id];
      const trig = [...new Set(own.flatMap(el => codes.get(el) || []))].sort();
      if (!trig.length) { out(r.id, 'no-trigger-code'); continue; }
      const sliceId = used.find(s => s.relations.some(x => x.id === r.id)).id;
      pathways.push({ id: r.id, version: r.version, reviewState: r.reviewStatus, demo: r.reviewStatus !== 'reviewed', slice: sliceId,
        triggers: trig, pathwayId: node.id, pathwayVersion: node.version, pathwayName: node.name, when: r.when || null,
        rationale: r.rationale, steps: stepsOf.get(sliceId).get(PS.key(node.id, node.version)) || null });
      continue;
    }
    if (r.to.kind !== 'element') { out(r.id, 'target-not-an-element'); continue; }
    const target = codes.get(r.to.id) || [];
    const ids = [...new Set(forms.filter(f => (f.contextConcepts || []).some(c => target.includes(c))).map(f => f.id))];
    if (ids.length !== 1) { out(r.id, ids.length ? 'several-forms' : 'no-form'); continue; }
    const from = r.from.kind === 'group'
      ? merged.relations.filter(m => m.relationType === 'memberOf' && m.to.id === r.from.id && (demo || m.reviewStatus === 'reviewed')).map(m => m.from.id)
      : [r.from.id];
    const triggers = [...new Set(from.flatMap(el => codes.get(el) || []))].sort();
    if (!triggers.length) { out(r.id, 'no-trigger-code'); continue; }
    relationships.push({ id: r.id, version: r.version, reviewState: r.reviewStatus, demo: r.reviewStatus !== 'reviewed',
      slice: used.find(s => s.relations.some(x => x.id === r.id)).id, triggers, target: r.to.id, formId: ids[0], when: r.when || null });
  }
  relationships.sort((a, b) => (a.id < b.id ? -1 : 1));
  pathways.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { merged, relationships, pathways, leftOut };
}

module.exports = { INSTALLED, loadSlices };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const os = require('os');
  const root = path.join(__dirname, '..', '..');
  const forms = ['body-temperature', 'hba1c', 'blood-pressure'].map(n => readJson(path.join(root, 'forms', 'drafts', `${n}.json`)));
  const slice = readJson(path.join(root, 'fixtures', 'slices', 'fever-dm2.slice.json'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-slices-'));
  const put = (name, x) => fs.writeFileSync(path.join(dir, name), typeof x === 'string' ? x : JSON.stringify(x));
  const install = (...slices) => put('installed.json', { format: INSTALLED, slices, activated: ALL });
  const ALL = ['fever-signals-body-temperature', 'type-2-diabetes-signals-hba1c'];
  const load = o => loadSlices({ dir, forms, demo: true, ...o });
  const why = r => r.leftOut.map(x => `${x.id}:${x.reason}`);
  try {
    put('a.slice.json', slice);
    assert.deepStrictEqual([load().relationships, why(load())], [[], ['installed.json:no-install-list', `${slice.id}:not-installed`]]);
    install(slice.id);
    const r = load();
    assert.deepStrictEqual(r.leftOut, []);
    assert.deepStrictEqual(r.relationships.map(x => [x.id, x.triggers, x.formId, x.demo]), [
      ['fever-signals-body-temperature', ['http://snomed.info/sct|386661006'], 'body-temperature', true],
      ['type-2-diabetes-signals-hba1c', ['http://snomed.info/sct|44054006'], 'hba1c', true]]);
    // the conditions are the ones VCF's own two drafts hold
    for (const [i, n] of [[0, 'fever-temperature'], [1, 'dm2-hba1c']]) assert.deepStrictEqual(r.relationships[i].when, readJson(path.join(root, 'fixtures', 'relationships', `${n}.json`)).trigger.when);
    // outside demo mode drafts are hidden and said
    assert.deepStrictEqual([load({ demo: false }).relationships, load({ demo: false }).leftOut.map(x => x.reason)], [[], ['draft-hidden', 'draft-hidden']]);
    // no form, or two forms, bound to the target: left out
    assert.deepStrictEqual(why(load({ forms: [] })), ['fever-signals-body-temperature:no-form', 'type-2-diabetes-signals-hba1c:no-form']);
    assert.deepStrictEqual(why(load({ forms: [...forms, { ...forms[1], id: 'other' }] })), ['type-2-diabetes-signals-hba1c:several-forms']);
    // altered, missing, doubled, unlisted, unreadable (an activated id whose slice is gone is also said; left out of these checks)
    const whyS = r => why(r).filter(x => !x.endsWith(':activated-unknown'));
    put('a.slice.json', { ...slice, version: '0.2.0' });
    assert.deepStrictEqual([load().relationships, whyS(load())], [[], [`${slice.id}:invalid-or-altered`]]);
    put('a.slice.json', slice); put('b.slice.json', slice);
    assert.deepStrictEqual(whyS(load()), [`${slice.id}:two-files`]);
    fs.rmSync(path.join(dir, 'b.slice.json')); put('c.slice.json', '{'); install(slice.id, 'gone.slice');
    assert.deepStrictEqual(whyS(load()), ['c.slice.json:unreadable', 'gone.slice:not-found']);
    assert.strictEqual(load().relationships.length, 2);
    // S5.11: nothing is suggested until an admin activates it
    const choose = activated => put('installed.json', { format: INSTALLED, slices: [slice.id], ...(activated === undefined ? {} : { activated }) });
    choose();
    assert.deepStrictEqual([load().relationships.length, why(load()).filter(x => x.endsWith('not-activated'))], [0, ['fever-signals-body-temperature:not-activated', 'type-2-diabetes-signals-hba1c:not-activated']]);
    choose([]);
    assert.strictEqual(load().relationships.length, 0);
    choose(['fever-signals-body-temperature']);
    assert.deepStrictEqual([load().relationships.map(x => x.id), why(load()).filter(x => x.includes('activated'))], [['fever-signals-body-temperature'], ['type-2-diabetes-signals-hba1c:not-activated']]);
    choose(['no-such-relation']);
    assert.ok(why(load()).includes('no-such-relation:activated-unknown') && load().relationships.length === 0);
    choose('fever-signals-body-temperature');
    assert.ok(why(load()).includes('installed.json:bad-install-list') && !load().relationships.length);
    put('installed.json', '[');
    assert.ok(why(load()).includes('installed.json:bad-install-list') && !load().relationships.length);
    // S5.13c1: a relation to a pathway is read as a pathway recommendation, not a form one; no pathway node, no recommendation
    const pslice = { ...slice, id: 'p.slice', relations: [{ id: 'dm2-signals-dm-pathway', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'pathway', id: 'dm' },
      rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' }] };
    const dm2 = slice.nodes.find(n => n.id === 'dm.type-2-diabetes');
    pslice.nodes = [dm2, { kind: 'pathway', id: 'dm', version: '0.1.0', name: 'dm' }];
    pslice.concepts = slice.concepts.filter(c => c.element === 'dm.type-2-diabetes'); pslice.requirements = [];
    pslice.checksum = require('../../vendor/vcc/slice').sliceChecksum(pslice);
    fs.rmSync(path.join(dir, 'c.slice.json'), { force: true }); fs.rmSync(path.join(dir, 'a.slice.json'), { force: true }); put('p.slice.json', pslice);
    const choosePath = activated => put('installed.json', { format: INSTALLED, slices: [pslice.id], ...(activated ? { activated } : {}) });
    choosePath();
    assert.deepStrictEqual([load().pathways.length, why(load())], [0, ['dm2-signals-dm-pathway:not-activated']]);
    choosePath(['dm2-signals-dm-pathway']);
    const pr = load();
    assert.deepStrictEqual([pr.relationships, pr.leftOut], [[], []]);
    assert.deepStrictEqual(pr.pathways.map(x => [x.id, x.triggers, x.pathwayId, x.pathwayVersion, x.pathwayName, x.demo, x.when]), [['dm2-signals-dm-pathway', ['http://snomed.info/sct|44054006'], 'dm', '0.1.0', 'dm', true, null]]);
    assert.deepStrictEqual([load({ demo: false }).pathways, why(load({ demo: false }))], [[], ['dm2-signals-dm-pathway:draft-hidden']]);
    assert.strictEqual(load({ forms: [] }).pathways.length, 1, 'a pathway needs no form');
    // S12.09b: steps come from the file beside the slice; none, a good file, an edited file
    assert.deepStrictEqual([pr.pathways[0].steps, pr.pathways[0].rationale], [null, 'Demo only.'], 'no steps file: steps null');
    const sideFile = path.join(dir, PS.sidecarName(pslice.id)), sideText = PS.buildSidecar(pslice.id, [{ id: 'dm', version: '0.1.0', steps: [{ id: 'documentation', label: 'Documentation' }] }]);
    fs.writeFileSync(sideFile, sideText);
    assert.deepStrictEqual([load().pathways[0].steps, load().leftOut], [[{ id: 'documentation', label: 'Documentation' }], []]);
    fs.writeFileSync(sideFile, sideText.replace('Documentation', 'Changed'));
    assert.deepStrictEqual([load().pathways[0].steps, why(load())], [null, ['p.slice:pathway-steps-altered']], 'an edited steps file: no steps, said in leftOut, the recommendation stays');
    fs.rmSync(sideFile, { force: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/source.js selftest: ok');
}

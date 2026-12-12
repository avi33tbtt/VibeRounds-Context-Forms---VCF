'use strict';
// S5.16c1: turns an installed Marketplace relation set (vibe-encyclopedia-relation-set/1) into a connectome slice (connectome-slice/1)
// that src/slices/source.js can read. PROTOTYPE. Synthetic data only. Pure: no files, no network, no clock.
//   relationSetToSlice(set, elements, pathways = {}, specs = {}, modules = {}) -> { slice, leftOut: [{ id, reason }] }
//     set       the relation set, as installed (checksum already verified by src/market/install.js)
//     elements  { "<element id>": <vibe-encyclopedia-element/1 document> } for every element the kept relations name; the codes
//               come ONLY from each element's anchor.codes (a relation set holds no codes, and none are invented here)
//     pathways  (S5.13a) { "<pathway id>": { version, name } } for the pathways a kept relation points at (from the Marketplace index.json entry); a
//               pathway only ever ends a `signals` relation from an element, and a slice node holds no codes for it
//     specs     (S5.12c2c) { "<analytics-spec id>": { version, name } } for the Case analytics a kept `signals` relation points at; like a pathway, a slice node holds no codes for it
//     modules   (S5.12d3) { "<disease-module id>": { version, name } } for the Cohort disease modules a kept `signals` relation points at; like a spec, a slice node holds no codes for it
//     slice     sealed with its checksum, id "<set id>.slice", status draft unless the set says reviewed or published
//     leftOut   relations not kept, never silently: "end-not-element" (an end that is not an element or a given pathway, for example measuredBy a form:
//               the form is found by concept code, and a form has no version to put in a slice node), "pathway-not-given" (a pathway end with no `pathways` entry), "spec-not-given" (an analytics-spec end with no `specs` entry), "module-not-given" (a module end with no `modules` entry)
// Relations are kept exactly as written (nothing reworded, no review state changed). A relation the slice format would refuse
// makes the whole conversion fail with the validator's messages, so nothing half-converted is returned.
// Throws MarketError: bad-set, no-element, bad-element, bad-pathway, bad-spec, bad-module, bad-slice.
// Self-test:  node src/market/to-slice.js --selftest
const { MarketError } = require('./install');
const { validateSlice, sliceChecksum } = require('../../vendor/vcc/slice');

const SET_FORMAT = 'vibe-encyclopedia-relation-set/1';
const ELEMENT_FORMAT = 'vibe-encyclopedia-element/1';
const fail = (code, message) => { throw new MarketError(code, message); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function relationSetToSlice(set, elements, pathways = {}, specs = {}, modules = {}) {
  if (!isObj(set) || set.format !== SET_FORMAT || typeof set.id !== 'string' || !Array.isArray(set.relations) || !set.relations.length) fail('bad-set', 'not a Marketplace relation set');
  if (!isObj(elements)) fail('bad-element', 'elements must be an object keyed by element id');
  if (!isObj(pathways)) fail('bad-pathway', 'pathways must be an object keyed by pathway id');
  if (!isObj(specs)) fail('bad-spec', 'specs must be an object keyed by analytics-spec id');
  if (!isObj(modules)) fail('bad-module', 'modules must be an object keyed by disease-module id');
  const leftOut = [], kept = [];
  for (const r of set.relations) {
    if (!isObj(r) || !isObj(r.from) || !isObj(r.to)) fail('bad-set', 'a relation in the set has no from and to');
    if (r.from.kind === 'element' && r.to.kind === 'element') kept.push(JSON.parse(JSON.stringify(r)));
    else if (r.from.kind === 'element' && r.to.kind === 'pathway' && r.relationType === 'signals') {
      if (isObj(pathways[r.to.id])) kept.push(JSON.parse(JSON.stringify(r))); else leftOut.push({ id: r.id, reason: 'pathway-not-given' });
    } else if (r.from.kind === 'element' && r.to.kind === 'analytics-spec' && r.relationType === 'signals') {
      if (isObj(specs[r.to.id])) kept.push(JSON.parse(JSON.stringify(r))); else leftOut.push({ id: r.id, reason: 'spec-not-given' });
    } else if (r.from.kind === 'element' && r.to.kind === 'module' && r.relationType === 'signals') {
      if (isObj(modules[r.to.id])) kept.push(JSON.parse(JSON.stringify(r))); else leftOut.push({ id: r.id, reason: 'module-not-given' });
    } else leftOut.push({ id: r.id, reason: 'end-not-element' });
  }
  const ends = kept.flatMap(r => [r.from, r.to]);
  const ids = [...new Set(ends.filter(e => e.kind === 'element').map(e => e.id))].sort();
  const nodes = [], concepts = [];
  for (const id of [...new Set(ends.filter(e => e.kind === 'pathway').map(e => e.id))].sort()) {
    const p = pathways[id];
    if (typeof p.version !== 'string' || typeof p.name !== 'string' || !p.name) fail('bad-pathway', `pathway ${id} needs a version and a name`);
    nodes.push({ kind: 'pathway', id, version: p.version, name: p.name });
  }
  for (const id of [...new Set(ends.filter(e => e.kind === 'analytics-spec').map(e => e.id))].sort()) {
    const sp = specs[id];
    if (typeof sp.version !== 'string' || typeof sp.name !== 'string' || !sp.name) fail('bad-spec', `analytics-spec ${id} needs a version and a name`);
    nodes.push({ kind: 'analytics-spec', id, version: sp.version, name: sp.name });
  }
  for (const id of [...new Set(ends.filter(e => e.kind === 'module').map(e => e.id))].sort()) {
    const mo = modules[id];
    if (typeof mo.version !== 'string' || typeof mo.name !== 'string' || !mo.name) fail('bad-module', `module ${id} needs a version and a name`);
    nodes.push({ kind: 'module', id, version: mo.version, name: mo.name });
  }
  for (const id of ids) {
    const el = elements[id];
    if (el === undefined) fail('no-element', `element ${id} is named by the set but was not given`);
    if (!isObj(el) || el.format !== ELEMENT_FORMAT || el.id !== id) fail('bad-element', `${id} is not that encyclopedia element`);
    nodes.push({ kind: 'element', id, version: el.version, name: el.name });
    const codes = isObj(el.anchor) && Array.isArray(el.anchor.codes) ? el.anchor.codes : [];
    if (codes.length) concepts.push({ element: id, codes: codes.map(c => ({ system: c.system, code: c.code, version: c.version })) });
  }
  const slice = {
    format: 'connectome-slice/1', id: `${set.id}.slice`, version: set.version,
    status: set.status === 'reviewed' || set.status === 'published' ? 'released' : 'draft',
    package: { id: set.id, type: 'profile', version: set.version },
    nodes, relations: kept, concepts, requirements: []
  };
  slice.checksum = sliceChecksum(slice);
  const v = validateSlice(slice);
  if (!v.ok) fail('bad-slice', `the converted slice is not valid: ${v.errors.join('; ')}`);
  return { slice, leftOut };
}

module.exports = { relationSetToSlice };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { INSTALLED, loadSlices } = require('../slices/source');
  const root = path.join(__dirname, '..', '..');
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  const fixture = read('fixtures/slices/fever-dm2.slice.json');
  const el = (id, name, system, code) => ({ format: ELEMENT_FORMAT, id, version: '0.1.0', name, anchor: { codes: [{ system, code, version: 'demo-1' }] } });
  const elements = { 'core.fever': el('core.fever', 'Fever', 'http://snomed.info/sct', '386661006'), 'core.body-temperature': el('core.body-temperature', 'Body temperature', 'http://loinc.org', '8310-5') };
  const sig = fixture.relations[0];
  const measured = { id: 'body-temperature-measured-by-form', relationType: 'measuredBy', from: { kind: 'element', id: 'core.body-temperature' }, to: { kind: 'form', id: 'body-temperature' },
    rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' };
  const set = { format: SET_FORMAT, type: 'relation-set', id: 'core.fever-relations', version: '0.1.0', name: 'Fever relations', status: 'draft', relations: [sig, measured] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-toslice-'));
  try {
    const { slice, leftOut } = relationSetToSlice(set, elements);
    assert.deepStrictEqual(leftOut, [{ id: 'body-temperature-measured-by-form', reason: 'end-not-element' }], 'the form relation is said, not dropped silently');
    assert.strictEqual(slice.id, 'core.fever-relations.slice');
    assert.strictEqual(slice.status, 'draft');
    assert.ok(validateSlice(slice).ok);
    // same relation, same condition, same codes as VCF's own fixture slice: nothing reworded
    assert.deepStrictEqual(slice.relations, [sig]);
    assert.deepStrictEqual(slice.concepts, fixture.concepts.filter(c => elements[c.element]).sort((a, b) => (a.element < b.element ? -1 : 1)));
    assert.deepStrictEqual(slice.nodes.map(n => [n.id, n.name]), [['core.body-temperature', 'Body temperature'], ['core.fever', 'Fever']]);
    // the existing reader takes it: nothing until activated, then the fever relation suggests the temperature form
    const forms = ['body-temperature', 'hba1c', 'blood-pressure'].map(n => read(`forms/drafts/${n}.json`));
    fs.writeFileSync(path.join(dir, 'x.slice.json'), JSON.stringify(slice));
    const choose = activated => fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ format: INSTALLED, slices: [slice.id], ...(activated ? { activated } : {}) }));
    choose();
    assert.strictEqual(loadSlices({ dir, forms, demo: true }).relationships.length, 0, 'not activated: nothing suggested');
    choose([sig.id]);
    const got = loadSlices({ dir, forms, demo: true });
    assert.deepStrictEqual(got.leftOut, []);
    assert.deepStrictEqual(got.relationships.map(x => [x.id, x.triggers, x.formId, x.demo]), [[sig.id, ['http://snomed.info/sct|386661006'], 'body-temperature', true]]);
    assert.strictEqual(loadSlices({ dir, forms, demo: false }).relationships.length, 0, 'a draft stays hidden outside demo mode');
    // a reviewed set gives a released slice; its relations keep their own review state
    assert.strictEqual(relationSetToSlice({ ...set, status: 'reviewed' }, elements).slice.status, 'released');
    // refusals
    assert.throws(() => relationSetToSlice({ ...set, format: 'x' }, elements), { code: 'bad-set' });
    assert.throws(() => relationSetToSlice({ ...set, relations: [] }, elements), { code: 'bad-set' });
    assert.throws(() => relationSetToSlice(set, { 'core.fever': elements['core.fever'] }), { code: 'no-element' });
    assert.throws(() => relationSetToSlice(set, { ...elements, 'core.fever': { ...elements['core.fever'], id: 'core.other' } }), { code: 'bad-element' });
    assert.throws(() => relationSetToSlice(set, { ...elements, 'core.fever': el('core.fever', 'Fever', 'http://example.org/x', '1') }), { code: 'bad-slice' });
    assert.throws(() => relationSetToSlice({ ...set, relations: [{ ...sig, extra: 1 }] }, elements), { code: 'bad-slice' }, 'a field the slice format refuses is not dropped');
    // S5.13a: an element to pathway signal is kept when the pathway is given; the pathway is a node with no codes
    const dmRel = { id: 'type-2-diabetes-signals-dm-pathway', relationType: 'signals', from: { kind: 'element', id: 'dm.type-2-diabetes' }, to: { kind: 'pathway', id: 'dm' },
      rationale: 'Demo only.', source: 'authored', reviewStatus: 'draft', version: '0.1.0' };
    const dmSet = { ...set, id: 'dm.pathway-relations', relations: [dmRel] };
    const dmEls = { 'dm.type-2-diabetes': el('dm.type-2-diabetes', 'Type 2 diabetes', 'http://snomed.info/sct', '44054006') };
    const dmp = relationSetToSlice(dmSet, dmEls, { dm: { version: '0.1.0', name: 'Diabetes pathway' } });
    assert.deepStrictEqual(dmp.leftOut, []);
    assert.deepStrictEqual(dmp.slice.nodes.map(n => [n.kind, n.id]), [['pathway', 'dm'], ['element', 'dm.type-2-diabetes']]);
    assert.deepStrictEqual(dmp.slice.relations, [dmRel]); assert.deepStrictEqual(dmp.slice.concepts.map(c => c.element), ['dm.type-2-diabetes']);
    assert.ok(validateSlice(dmp.slice).ok);
    assert.throws(() => relationSetToSlice(dmSet, dmEls), { code: 'bad-slice' }, 'a set whose only relation is left out has nothing to convert');
    assert.deepStrictEqual(relationSetToSlice({ ...dmSet, relations: [dmRel, sig] }, { ...dmEls, ...elements }).leftOut, [{ id: dmRel.id, reason: 'pathway-not-given' }]);
    assert.throws(() => relationSetToSlice(dmSet, dmEls, { dm: { version: '0.1.0' } }), { code: 'bad-pathway' });
    assert.throws(() => relationSetToSlice(dmSet, dmEls, []), { code: 'bad-pathway' });
    assert.throws(() => relationSetToSlice({ ...dmSet, relations: [{ ...dmRel, relationType: 'requires' }] }, dmEls, { dm: { version: '0.1.0', name: 'x' } }), { code: 'bad-slice' }, 'only signals may end at a pathway');
    // S5.12c2c: an element to analytics-spec signal is kept when the spec is given; the spec is a node with no codes
    const spRel = { ...dmRel, id: 'type-2-diabetes-signals-hba1c-recency', to: { kind: 'analytics-spec', id: 'dm.hba1c-recency' } };
    const spSet = { ...dmSet, id: 'dm.spec-relations', relations: [spRel] };
    const spx = relationSetToSlice(spSet, dmEls, {}, { 'dm.hba1c-recency': { version: '0.1.0', name: 'HbA1c recency' } });
    assert.deepStrictEqual(spx.leftOut, []);
    assert.deepStrictEqual(spx.slice.nodes.map(n => [n.kind, n.id]), [['analytics-spec', 'dm.hba1c-recency'], ['element', 'dm.type-2-diabetes']]);
    assert.deepStrictEqual(spx.slice.relations, [spRel]); assert.deepStrictEqual(spx.slice.concepts.map(c => c.element), ['dm.type-2-diabetes']);
    assert.ok(validateSlice(spx.slice).ok);
    assert.throws(() => relationSetToSlice(spSet, dmEls), { code: 'bad-slice' }, 'a set whose only relation is left out has nothing to convert');
    assert.deepStrictEqual(relationSetToSlice({ ...spSet, relations: [spRel, sig] }, { ...dmEls, ...elements }).leftOut, [{ id: spRel.id, reason: 'spec-not-given' }]);
    const mixed = relationSetToSlice({ ...dmSet, relations: [dmRel, spRel] }, dmEls, { dm: { version: '0.1.0', name: 'Diabetes pathway' } }, { 'dm.hba1c-recency': { version: '0.1.0', name: 'HbA1c recency' } });
    assert.deepStrictEqual(mixed.slice.nodes.map(n => n.kind), ['pathway', 'analytics-spec', 'element'], 'a pathway and a spec in one slice');
    assert.throws(() => relationSetToSlice(spSet, dmEls, {}, { 'dm.hba1c-recency': { version: '0.1.0' } }), { code: 'bad-spec' });
    assert.throws(() => relationSetToSlice(spSet, dmEls, {}, []), { code: 'bad-spec' });
    assert.throws(() => relationSetToSlice({ ...spSet, relations: [{ ...spRel, relationType: 'requires' }] }, dmEls, {}, { 'dm.hba1c-recency': { version: '0.1.0', name: 'x' } }), { code: 'bad-slice' }, 'only signals may end at an analytics-spec');
    // S5.12d3: an element to module signal is kept when the module is given; the module is a node with no codes
    const moRel = { ...dmRel, id: 'type-2-diabetes-signals-dm2-module', to: { kind: 'module', id: 'dm2' } };
    const moSet = { ...dmSet, id: 'dm.module-relations', relations: [moRel] };
    const mox = relationSetToSlice(moSet, dmEls, {}, {}, { dm2: { version: '0.1.0', name: 'Type 2 diabetes' } });
    assert.deepStrictEqual(mox.leftOut, []);
    assert.deepStrictEqual(mox.slice.nodes.map(n => [n.kind, n.id, n.name]), [['module', 'dm2', 'Type 2 diabetes'], ['element', 'dm.type-2-diabetes', 'Type 2 diabetes']]);
    assert.deepStrictEqual(mox.slice.relations, [moRel]); assert.deepStrictEqual(mox.slice.concepts.map(c => c.element), ['dm.type-2-diabetes']);
    assert.ok(validateSlice(mox.slice).ok);
    assert.throws(() => relationSetToSlice(moSet, dmEls), { code: 'bad-slice' }, 'a set whose only relation is left out has nothing to convert');
    assert.deepStrictEqual(relationSetToSlice({ ...moSet, relations: [moRel, sig] }, { ...dmEls, ...elements }).leftOut, [{ id: moRel.id, reason: 'module-not-given' }]);
    const three = relationSetToSlice({ ...dmSet, relations: [dmRel, spRel, moRel] }, dmEls, { dm: { version: '0.1.0', name: 'Diabetes pathway' } }, { 'dm.hba1c-recency': { version: '0.1.0', name: 'HbA1c recency' } }, { dm2: { version: '0.1.0', name: 'Type 2 diabetes' } });
    assert.deepStrictEqual(three.slice.nodes.map(n => n.kind), ['pathway', 'analytics-spec', 'module', 'element'], 'a pathway, a spec and a module in one slice');
    assert.throws(() => relationSetToSlice(moSet, dmEls, {}, {}, { dm2: { version: '0.1.0' } }), { code: 'bad-module' });
    assert.throws(() => relationSetToSlice(moSet, dmEls, {}, {}, []), { code: 'bad-module' });
    assert.throws(() => relationSetToSlice({ ...moSet, relations: [{ ...moRel, relationType: 'requires' }] }, dmEls, {}, {}, { dm2: { version: '0.1.0', name: 'x' } }), { code: 'bad-slice' }, 'only signals may end at a module');
    // an element with no code still converts; the reader then says why it cannot trigger
    const bare = { ...elements, 'core.fever': { ...elements['core.fever'], anchor: { codes: [] } } };
    assert.deepStrictEqual(relationSetToSlice(set, bare).slice.concepts.map(c => c.element), ['core.body-temperature']);
    // the input is not changed
    assert.strictEqual(set.relations[0], sig);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/market/to-slice.js selftest: ok');
}

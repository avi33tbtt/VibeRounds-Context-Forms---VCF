'use strict';
// S12.09b: the steps of a pathway, so a pathway suggestion can show them. PROTOTYPE. Synthetic data only.
// The Marketplace pathway file is checksum-verified when a relation set is installed (src/market/add-slice.js). The steps are read from those
// verified bytes then and written beside the slice as <slice id>.pathways.json, so the suggestion never needs the Marketplace folder.
//   stepsOf(doc)                      -> [{ id, label, dueWithinHours?, code? }] or null   (a pathway artefact: `stages`; a trajectory definition: `steps`)
//     S12.10d1: a step may carry `code` { system, code, display? } in SNOMED CT or LOINC. Any other system (ICD, RxNorm, ...) or a malformed code
//     throws: a code is never silently dropped, changed or guessed. The installer refuses such a pathway. The code is not checked against a release.
//   buildSidecar(sliceId, pathways)   -> text of the file; pathways: [{ id, version, steps }]
//   readSidecar(dir, sliceId)         -> { steps: Map("id@version" -> steps), problem: null | 'unreadable' | 'altered' }   (no file: no steps, no problem)
// A damaged or altered file gives no steps (the suggestion still works, without them); the loader reports it.
// Self-test:  node src/slices/pathway-steps.js --selftest
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FORMAT = 'vcf/pathway-steps/1';
const MAX_STEPS = 30, MAX_LABEL = 200;
const STEP_SYSTEMS = ['http://snomed.info/sct', 'http://loinc.org'];
const CODE = /^[A-Za-z0-9.-]{1,64}$/;

function codeOf(c, stepId) {
  const bad = why => { throw new Error(`step ${stepId}: ${why}`); };
  if (!c || typeof c !== 'object' || Array.isArray(c)) bad('code must be { system, code, display? }');
  if (!STEP_SYSTEMS.includes(c.system)) bad(`code system ${String(c.system).slice(0, 100)} is not allowed (SNOMED CT or LOINC only)`);
  if (typeof c.code !== 'string' || !CODE.test(c.code)) bad('code.code is not a usable code');
  const display = typeof c.display === 'string' && c.display.trim() ? { display: c.display.trim().slice(0, MAX_LABEL) } : {};
  return { system: c.system, code: c.code, ...display };
}
const sum = text => 'sha256:' + crypto.createHash('sha256').update(text).digest('hex');
const sidecarName = sliceId => `${sliceId}.pathways.json`;
const key = (id, version) => `${id}@${version}`;

function stepsOf(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const list = Array.isArray(doc.steps) ? doc.steps : Array.isArray(doc.stages) ? doc.stages : null;
  if (!list) return null;
  const out = [];
  for (const s of list.slice(0, MAX_STEPS)) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !s.id || typeof s.label !== 'string' || !s.label.trim()) continue;
    const step = { id: s.id.slice(0, 64), label: s.label.trim().slice(0, MAX_LABEL) };
    if (Number.isInteger(s.dueWithinHours) && s.dueWithinHours > 0) step.dueWithinHours = s.dueWithinHours;
    if (s.code !== undefined) step.code = codeOf(s.code, step.id);
    out.push(step);
  }
  return out;
}

function buildSidecar(sliceId, pathways) {
  const list = pathways.map(p => ({ id: p.id, version: p.version, steps: p.steps || [] })).sort((a, b) => (key(a.id, a.version) < key(b.id, b.version) ? -1 : 1));
  return JSON.stringify({ format: FORMAT, slice: sliceId, pathways: list, checksum: sum(JSON.stringify(list)) }, null, 2) + '\n';
}

function readSidecar(dir, sliceId) {
  const file = path.join(dir, sidecarName(sliceId));
  if (!fs.existsSync(file)) return { steps: new Map(), problem: null };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { steps: new Map(), problem: 'unreadable' }; }
  if (!doc || doc.format !== FORMAT || doc.slice !== sliceId || !Array.isArray(doc.pathways)) return { steps: new Map(), problem: 'unreadable' };
  if (doc.checksum !== sum(JSON.stringify(doc.pathways))) return { steps: new Map(), problem: 'altered' };
  const steps = new Map();
  for (const p of doc.pathways) if (p && typeof p.id === 'string' && typeof p.version === 'string' && Array.isArray(p.steps)) steps.set(key(p.id, p.version), p.steps);
  return { steps, problem: null };
}

module.exports = { FORMAT, sidecarName, stepsOf, buildSidecar, readSidecar, key };

function selftest() {
  const assert = require('assert');
  const os = require('os');
  assert.deepStrictEqual(stepsOf({ stages: [{ id: 'documentation', label: 'Documentation', kind: 'report', entry: ['x'] }] }), [{ id: 'documentation', label: 'Documentation' }], 'a pathway file: stages');
  assert.deepStrictEqual(stepsOf({ steps: [{ id: 'measure', label: 'Measure', forms: ['f'] }, { id: 'recheck', label: ' Recheck ', dueWithinHours: 6 }, { id: 'bad', label: '' }, null, { label: 'no id' }, { id: 'h', label: 'x', dueWithinHours: -1 }] }),
    [{ id: 'measure', label: 'Measure' }, { id: 'recheck', label: 'Recheck', dueWithinHours: 6 }, { id: 'h', label: 'x' }], 'a trajectory: steps; entries without id or label dropped; only a positive whole number of hours kept');
  assert.deepStrictEqual([stepsOf(null), stepsOf({}), stepsOf({ stages: 'x' }), stepsOf({ stages: [] })], [null, null, null, []], 'no list: null; an empty list: empty');
  assert.strictEqual(stepsOf({ steps: Array.from({ length: 40 }, (_, i) => ({ id: 's' + i, label: 'L' })) }).length, MAX_STEPS);
  const withCode = code => stepsOf({ steps: [{ id: 'a', label: 'A', code }] });
  assert.deepStrictEqual(withCode({ system: 'http://loinc.org', code: '8310-5', display: ' Body temperature ', extra: 1 })[0].code, { system: 'http://loinc.org', code: '8310-5', display: 'Body temperature' }, 'S12.10d1: a LOINC code is kept');
  assert.deepStrictEqual(withCode({ system: 'http://snomed.info/sct', code: '386725007' })[0].code, { system: 'http://snomed.info/sct', code: '386725007' }, 'a SNOMED CT code without display is kept');
  for (const c of [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'R50.9' }, { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '161' }, { code: '1' }]) assert.throws(() => withCode(c), /step a: code system .* is not allowed/);
  for (const c of [null, 'x', [], { system: 'http://loinc.org' }, { system: 'http://loinc.org', code: 'a b' }]) assert.throws(() => withCode(c), /step a: code/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-pws-'));
  try {
    assert.deepStrictEqual([readSidecar(dir, 'a.slice').problem, readSidecar(dir, 'a.slice').steps.size], [null, 0], 'no file: no steps, no problem');
    const text = buildSidecar('a.slice', [{ id: 'dm', version: '0.1.0', steps: [{ id: 'documentation', label: 'Documentation' }] }, { id: 'ckd', version: '0.1.0', steps: [] }]);
    fs.writeFileSync(path.join(dir, sidecarName('a.slice')), text);
    const got = readSidecar(dir, 'a.slice');
    assert.deepStrictEqual([got.problem, [...got.steps.keys()], got.steps.get('dm@0.1.0')], [null, ['ckd@0.1.0', 'dm@0.1.0'], [{ id: 'documentation', label: 'Documentation' }]]);
    fs.writeFileSync(path.join(dir, sidecarName('a.slice')), text.replace('Documentation', 'Changed'));
    assert.deepStrictEqual([readSidecar(dir, 'a.slice').problem, readSidecar(dir, 'a.slice').steps.size], ['altered', 0], 'an edited file gives no steps');
    fs.writeFileSync(path.join(dir, sidecarName('a.slice')), '{not json');
    assert.strictEqual(readSidecar(dir, 'a.slice').problem, 'unreadable');
    fs.writeFileSync(path.join(dir, sidecarName('a.slice')), text);
    assert.strictEqual(readSidecar(dir, 'b.slice').problem, null, 'the file of another slice is not read');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('src/slices/pathway-steps.js selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

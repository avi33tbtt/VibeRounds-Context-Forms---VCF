'use strict';
// VCF form store (T-040): versioned JSON files. Drafts are mutable; released forms are immutable.
//   saveDraft(form, { root })                 -> writes forms/drafts/<id>.json (status must be "draft")
//   publishForm(id, { reviewedBy, root })     -> draft -> released/forms/<id>/<version>.json   (never overwrites)
//   readReleased(id, version, { root })       -> the released form, checksum and contract re-verified on read
//   listVersions(id, { root }) / latestVersion(id, { root })
//   verifyReleased({ root })                  -> [{ file, code, message }] problems found in released/forms (empty = clean)
// Rules: a released file never changes (a change is a new, higher version: F-012); the same id+version is refused ("already-released");
// a version not higher than the latest released one is refused ("version-not-newer"); a released form needs a named reviewer (F-013);
// an llm-origin form cannot be released by its own author (F-020 applied to forms); the file is written exclusively, so a race cannot overwrite either.
// Release sets status "released" and questionnaire.status "active", re-seals the checksum, and re-validates with validateFormDeep.
// Status changes are NOT audited yet: the append-only audit log is T-041. Package-level release rules are T-053.
// Self-test:  node src/forms/store.js --selftest   (uses a temp folder, never the real forms/ or released/)
const fs = require('fs');
const path = require('path');
const S = require('./schema');
const Q = require('./questionnaire');

const REPO_ROOT = path.join(__dirname, '..', '..');
const AUDIT = require('../audit');

class StoreError extends Error {
  constructor(code, message, errors) { super(`${code}: ${message}`); this.name = 'StoreError'; this.code = code; if (errors) this.errors = errors; }
}

const okId = id => typeof id === 'string' && S.RE.slug.test(id);
const okVersion = v => Number.isInteger(v) && v >= 1;
const draftsDir = root => path.join(root, 'forms', 'drafts');
const draftFile = (root, id) => path.join(draftsDir(root), `${id}.json`);
const releasedDir = (root, id) => path.join(root, 'released', 'forms', id);
const releasedFile = (root, id, version) => path.join(releasedDir(root, id), `${version}.json`);
const text = form => JSON.stringify(form, null, 2) + '\n';
const clone = x => JSON.parse(JSON.stringify(x));
const needId = id => { if (!okId(id)) throw new StoreError('bad-id', `form id must be a slug (lowercase letters, digits, hyphen): ${JSON.stringify(id)}`); };

function readJson(file, code) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new StoreError(code, `cannot read ${path.basename(file)}: ${e.message}`); }
}

function saveDraft(form, { root = REPO_ROOT } = {}) {
  const v = Q.validateFormDeep(form);
  if (!v.ok) throw new StoreError('invalid-form', 'the form does not pass the contract and Questionnaire checks', v.errors);
  if (form.status !== 'draft') throw new StoreError('not-a-draft', `only a draft can be saved here (status is "${form.status}"); release goes through publishForm`);
  needId(form.id);
  if (fs.existsSync(releasedFile(root, form.id, form.version))) throw new StoreError('version-released', `${form.id} version ${form.version} is already released; make a new version`);
  let before = null;
  try { before = JSON.parse(fs.readFileSync(draftFile(root, form.id), 'utf8')).version; } catch (e) { /* no readable draft yet */ }
  fs.mkdirSync(draftsDir(root), { recursive: true });
  fs.writeFileSync(draftFile(root, form.id), text(form));
  if (before !== form.version) AUDIT.append(root, { kind: 'form', id: form.id, version: form.version, from: null, to: 'draft', by: form.createdBy });   // a new draft version (T-041)
  return form;
}

function listVersions(id, { root = REPO_ROOT } = {}) {
  needId(id);
  const dir = releasedDir(root, id);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^[1-9][0-9]*\.json$/.test(n)).map(n => parseInt(n, 10)).sort((a, b) => a - b);
}
const latestVersion = (id, opts) => { const l = listVersions(id, opts); return l.length ? l[l.length - 1] : null; };

function publishForm(id, { reviewedBy, root = REPO_ROOT } = {}) {
  needId(id);
  const file = draftFile(root, id);
  if (!fs.existsSync(file)) throw new StoreError('draft-not-found', `no draft for "${id}" in forms/drafts/`);
  const draft = readJson(file, 'invalid-draft');
  const dv = Q.validateFormDeep(draft);
  if (!dv.ok || draft.status !== 'draft' || draft.id !== id) throw new StoreError('invalid-draft', `forms/drafts/${id}.json is not a valid draft of "${id}"`, dv.errors);
  if (typeof reviewedBy !== 'string' || reviewedBy.trim() === '' || reviewedBy.length > 120) throw new StoreError('reviewer-required', 'a released form needs a named human reviewer (reviewedBy)');
  if (draft.origin === 'llm' && reviewedBy.trim().toLowerCase() === String(draft.createdBy).trim().toLowerCase()) throw new StoreError('llm-self-review', 'an llm-origin form must be reviewed by a named person other than its author');

  const target = releasedFile(root, id, draft.version);
  if (fs.existsSync(target)) throw new StoreError('already-released', `${id} version ${draft.version} is already released and cannot change; create version ${draft.version + 1}`);
  const latest = latestVersion(id, { root });
  if (latest !== null && draft.version <= latest) throw new StoreError('version-not-newer', `${id} version ${draft.version} is not higher than the latest released version ${latest}`);

  const rel = clone(draft);
  rel.status = 'released';
  rel.reviewedBy = reviewedBy.trim();
  rel.questionnaire.status = 'active';
  const released = S.seal(rel);
  const rv = Q.validateFormDeep(released);
  if (!rv.ok) throw new StoreError('invalid-form', 'the released form does not validate', rv.errors);

  fs.mkdirSync(releasedDir(root, id), { recursive: true });
  try { fs.writeFileSync(target, text(released), { flag: 'wx', mode: 0o444 }); }     // exclusive create: never overwrites
  catch (e) { if (e.code === 'EEXIST') throw new StoreError('already-released', `${id} version ${draft.version} is already released`); throw e; }
  AUDIT.append(root, { kind: 'form', id, version: released.version, from: 'draft', to: 'released', by: released.reviewedBy });
  return released;
}

function checkReleasedObject(form, id, version) {
  const v = Q.validateFormDeep(form);
  if (!v.ok) return { code: v.errors.some(e => e.code === 'checksum-mismatch') ? 'checksum-mismatch' : 'invalid-form', message: v.errors.map(e => `${e.path} ${e.code}`).join('; ') };
  if (form.status !== 'released') return { code: 'not-released', message: `status is "${form.status}"` };
  if (form.id !== id || form.version !== version) return { code: 'name-mismatch', message: `file holds ${form.id} v${form.version}` };
  return null;
}

function readReleased(id, version, { root = REPO_ROOT } = {}) {
  needId(id);
  if (!okVersion(version)) throw new StoreError('bad-version', 'version must be a whole number from 1');
  const file = releasedFile(root, id, version);
  if (!fs.existsSync(file)) throw new StoreError('not-found', `${id} version ${version} is not released`);
  const form = readJson(file, 'corrupt');
  const bad = checkReleasedObject(form, id, version);
  if (bad) throw new StoreError('corrupt', `released/forms/${id}/${version}.json failed verification (${bad.code}): ${bad.message}`);
  return form;
}

function verifyReleased({ root = REPO_ROOT } = {}) {
  const problems = [];
  const base = path.join(root, 'released', 'forms');
  if (!fs.existsSync(base)) return problems;
  for (const id of fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    for (const n of fs.readdirSync(path.join(base, id)).sort()) {
      const rel = `released/forms/${id}/${n}`;
      const m = /^([1-9][0-9]*)\.json$/.exec(n);
      if (!okId(id) || !m) { problems.push({ file: rel, code: 'stray-file', message: 'not <id>/<version>.json' }); continue; }
      let form; try { form = JSON.parse(fs.readFileSync(path.join(base, id, n), 'utf8')); } catch (e) { problems.push({ file: rel, code: 'unreadable', message: e.message }); continue; }
      const bad = checkReleasedObject(form, id, parseInt(m[1], 10));
      if (bad) problems.push({ file: rel, ...bad });
    }
  }
  return problems;
}

module.exports = { saveDraft, publishForm, readReleased, listVersions, latestVersion, verifyReleased, StoreError };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const os = require('os');
  const B = require('./builder');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-store-'));
  const LN = S.SYSTEMS.loinc;
  const spec = (id, version, extra = {}) => ({ id, title: id, version, createdBy: 'author-a', items: [{ linkId: 'v', text: 'Value', type: 'decimal', kind: 'lab', concept: `${LN}|4548-4`, unit: '%' }], ...extra });
  const throwsCode = (fn, code) => assert.throws(fn, e => e instanceof StoreError && e.code === code, `expected ${code}`);
  const sha = f => require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const rel = (id, v) => releasedFile(root, id, v);
  const opts = { root };
  try {
    // 1. publish a draft: file written, released, reviewed, active, sealed, read-only, draft untouched
    const d1 = B.buildForm(spec('hba1c', 1));
    saveDraft(d1, opts);
    const draftBefore = fs.readFileSync(draftFile(root, 'hba1c'), 'utf8');
    const r1 = publishForm('hba1c', { reviewedBy: 'Dr Reviewer', root });
    assert.ok(fs.existsSync(rel('hba1c', 1)));
    assert.strictEqual(r1.status, 'released'); assert.strictEqual(r1.reviewedBy, 'Dr Reviewer'); assert.strictEqual(r1.questionnaire.status, 'active'); assert.strictEqual(r1.questionnaire.version, '1');
    assert.deepStrictEqual(Q.validateFormDeep(r1).errors, []);
    assert.strictEqual(r1.checksum, S.computeChecksum(r1)); assert.notStrictEqual(r1.checksum, d1.checksum, 'release re-seals');
    assert.strictEqual(fs.statSync(rel('hba1c', 1)).mode & 0o222, 0, 'released file is read-only');
    assert.strictEqual(fs.readFileSync(draftFile(root, 'hba1c'), 'utf8'), draftBefore, 'publishing does not touch the draft');
    assert.deepStrictEqual(readReleased('hba1c', 1, opts), r1);
    assert.deepStrictEqual(listVersions('hba1c', opts), [1]); assert.strictEqual(latestVersion('hba1c', opts), 1); assert.strictEqual(latestVersion('nothing', opts), null);

    // 2. second publish of the same version fails, and the file is byte-identical afterwards
    const hash1 = sha(rel('hba1c', 1));
    throwsCode(() => publishForm('hba1c', { reviewedBy: 'Someone Else', root }), 'already-released');
    assert.strictEqual(sha(rel('hba1c', 1)), hash1);
    // the draft of a released version cannot be re-saved either
    throwsCode(() => saveDraft(d1, opts), 'version-released');

    // 3. a new version succeeds
    const d2 = B.buildForm(spec('hba1c', 2, { title: 'hba1c changed' }));
    saveDraft(d2, opts);
    const r2 = publishForm('hba1c', { reviewedBy: 'Dr Reviewer', root });
    assert.strictEqual(r2.version, 2); assert.strictEqual(r2.questionnaire.version, '2');
    assert.deepStrictEqual(listVersions('hba1c', opts), [1, 2]); assert.strictEqual(latestVersion('hba1c', opts), 2);
    assert.strictEqual(sha(rel('hba1c', 1)), hash1, 'v1 unchanged by v2');
    assert.strictEqual(readReleased('hba1c', 1, opts).title, 'hba1c');

    // 4. a version that is not higher than the latest is refused (and writes nothing)
    saveDraft(B.buildForm(spec('bp', 3)), opts); publishForm('bp', { reviewedBy: 'Dr Reviewer', root });
    saveDraft(B.buildForm(spec('bp', 2)), opts);
    throwsCode(() => publishForm('bp', { reviewedBy: 'Dr Reviewer', root }), 'version-not-newer');
    assert.ok(!fs.existsSync(rel('bp', 2))); assert.deepStrictEqual(listVersions('bp', opts), [3]);

    // 5. reviewer rules
    saveDraft(B.buildForm(spec('rv', 1)), opts);
    for (const r of [undefined, null, '', '   ', 5, 'x'.repeat(121)]) throwsCode(() => publishForm('rv', { reviewedBy: r, root }), 'reviewer-required');
    assert.deepStrictEqual(listVersions('rv', opts), []);
    saveDraft(B.buildForm(spec('llm-form', 1, { origin: 'llm' })), opts);
    throwsCode(() => publishForm('llm-form', { reviewedBy: ' Author-A ', root }), 'llm-self-review');
    assert.strictEqual(publishForm('llm-form', { reviewedBy: 'Dr Human', root }).origin, 'llm');

    // 6. missing or bad drafts, bad ids
    throwsCode(() => publishForm('no-such-form', { reviewedBy: 'Dr Reviewer', root }), 'draft-not-found');
    for (const id of ['../x', 'a/b', 'A', '', null, undefined, 5, '.hidden']) throwsCode(() => publishForm(id, { reviewedBy: 'Dr Reviewer', root }), 'bad-id');
    for (const id of ['../x', 'A']) { throwsCode(() => listVersions(id, opts), 'bad-id'); throwsCode(() => readReleased(id, 1, opts), 'bad-id'); }
    for (const v of [0, 1.5, '1', -1, null]) throwsCode(() => readReleased('hba1c', v, opts), 'bad-version');
    throwsCode(() => readReleased('hba1c', 9, opts), 'not-found');
    const hand = clone(d1); hand.id = 'tampered'; fs.writeFileSync(draftFile(root, 'tampered'), text(hand));         // checksum no longer matches
    throwsCode(() => publishForm('tampered', { reviewedBy: 'Dr Reviewer', root }), 'invalid-draft');
    fs.writeFileSync(draftFile(root, 'garbage'), '{ not json');
    throwsCode(() => publishForm('garbage', { reviewedBy: 'Dr Reviewer', root }), 'invalid-draft');
    const wrongName = S.seal({ ...clone(B.buildForm(spec('other', 1))) }); fs.writeFileSync(draftFile(root, 'misnamed'), text(wrongName));
    throwsCode(() => publishForm('misnamed', { reviewedBy: 'Dr Reviewer', root }), 'invalid-draft');
    assert.deepStrictEqual(listVersions('tampered', opts).concat(listVersions('garbage', opts), listVersions('misnamed', opts)), []);

    // 7. saveDraft refuses non-drafts and invalid forms, and never mutates its input
    throwsCode(() => saveDraft(r1, opts), 'not-a-draft');
    throwsCode(() => saveDraft({ ...clone(d1), title: 'edited without resealing' }, opts), 'invalid-form');
    throwsCode(() => saveDraft(null, opts), 'invalid-form');
    const input = B.buildForm(spec('keep', 1)), snap = JSON.stringify(input); saveDraft(input, opts); assert.strictEqual(JSON.stringify(input), snap);
    saveDraft(B.buildForm(spec('keep', 1, { title: 'edited draft' })), opts);            // drafts may be overwritten
    assert.strictEqual(JSON.parse(fs.readFileSync(draftFile(root, 'keep'), 'utf8')).title, 'edited draft');

    // 8. a clean store verifies; tampering with a released file is detected on read and by verifyReleased
    assert.deepStrictEqual(verifyReleased(opts), []);
    const f = rel('hba1c', 1); fs.chmodSync(f, 0o644);
    const tampered = JSON.parse(fs.readFileSync(f, 'utf8')); tampered.title = 'changed after release'; fs.writeFileSync(f, text(tampered));
    throwsCode(() => readReleased('hba1c', 1, opts), 'corrupt');
    assert.ok(verifyReleased(opts).some(p => p.file === 'released/forms/hba1c/1.json' && p.code === 'checksum-mismatch'));
    fs.writeFileSync(rel('hba1c', 1), text(r1));                                           // restore
    fs.writeFileSync(path.join(releasedDir(root, 'hba1c'), 'notes.txt'), 'x');
    assert.ok(verifyReleased(opts).some(p => p.code === 'stray-file'));
    fs.rmSync(path.join(releasedDir(root, 'hba1c'), 'notes.txt'));
    fs.copyFileSync(rel('hba1c', 2), rel('hba1c', 3));                                     // right content under the wrong version
    assert.ok(verifyReleased(opts).some(p => p.file.endsWith('/3.json') && p.code === 'name-mismatch'));
    fs.rmSync(rel('hba1c', 3));
    assert.deepStrictEqual(verifyReleased(opts), []);
    assert.deepStrictEqual(verifyReleased({ root: path.join(root, 'empty') }), []);

    // 9. no temp or stray files are left behind
    for (const id of fs.readdirSync(path.join(root, 'released', 'forms'))) assert.ok(fs.readdirSync(releasedDir(root, id)).every(n => /^[1-9][0-9]*\.json$/.test(n)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }

  // 10. the real repo store is clean (nothing released yet is fine; anything released must verify)
  assert.deepStrictEqual(verifyReleased(), []);
  console.log('store selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();
